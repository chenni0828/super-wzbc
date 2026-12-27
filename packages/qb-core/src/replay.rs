use crate::history::{timestamp, StudyHistory};
use crate::model::{
    BankReplayConfig, LearningEvent, LearningEventType, McpReviewBankItem, McpStudySnapshot,
    McpWeakTopicItem, McpWrongQuestionItem, QuestionMetaLite, QuestionStateView,
};
use crate::srs::{apply_review, review_date, shanghai_offset};
use chrono::DateTime;
use std::collections::{BTreeMap, HashMap, HashSet};

/// 按有效事件顺序重放。每次排期使用当时已经产生的样本，后来的样本不改写旧日期。
pub fn replay_learning_events(
    events: &[LearningEvent],
    banks: &HashMap<String, BankReplayConfig>,
    now_iso: &str,
) -> HashMap<String, QuestionStateView> {
    replay_with_snapshots(events, banks, now_iso, HashMap::new())
}

/// 无事件的老备份仍保留学习状态。相同历史下，迁移只重排首轮，后续轮次沿用有效日期。
pub fn replay_with_snapshots(
    events: &[LearningEvent],
    banks: &HashMap<String, BankReplayConfig>,
    now_iso: &str,
    snapshots: HashMap<String, (String, QuestionStateView)>,
) -> HashMap<String, QuestionStateView> {
    let now = DateTime::parse_from_rfc3339(now_iso)
        .unwrap_or_else(|_| {
            DateTime::from_timestamp(0, 0)
                .unwrap()
                .with_timezone(&shanghai_offset())
        })
        .with_timezone(&shanghai_offset());
    let history = StudyHistory::new(events, now);
    let mut reviews = history.reviews.iter();
    let mut states = HashMap::<String, QuestionStateView>::new();
    let mut question_bank_map = HashMap::<String, String>::new();
    // 包括已撤销和重置前的原作答，避免最后一笔撤销后又从备份取回旧进度。
    let mut attempted = HashSet::new();
    for ev in events.iter().filter(|e| {
        e.event_type == LearningEventType::Attempt
            && !e.is_in_session_retry
            && timestamp(&e.client_ts).is_some()
    }) {
        if let Some(id) = &ev.question_id {
            attempted.insert(id.as_str());
            states.entry(id.clone()).or_default();
            question_bank_map
                .entry(id.clone())
                .or_insert_with(|| ev.bank_id.clone());
        }
    }
    let mut before_snapshot = HashMap::<&str, u32>::new();
    for review in &history.reviews {
        let Some(qid) = review.event.question_id.as_deref() else {
            continue;
        };
        if snapshots
            .get(qid)
            .and_then(|(_, s)| s.last_answered_at.as_deref())
            .and_then(timestamp)
            .is_some_and(|saved| review.at <= saved)
        {
            *before_snapshot.entry(qid).or_default() += 1;
        }
    }
    let revoked_questions: HashSet<_> = events
        .iter()
        .filter(|e| e.event_type == LearningEventType::Revoke)
        .filter_map(|e| e.question_id.as_deref())
        .collect();
    let mut legacy_end = HashMap::new();
    for (qid, (bank, snapshot)) in &snapshots {
        question_bank_map
            .entry(qid.clone())
            .or_insert_with(|| bank.clone());
        let state = states.entry(qid.clone()).or_default();
        state.is_favorite = snapshot.is_favorite;
        if !attempted.contains(qid.as_str()) {
            *state = snapshot.clone();
        } else if !revoked_questions.contains(qid.as_str())
            && snapshot.attempts_count > before_snapshot.get(qid.as_str()).copied().unwrap_or(0)
        {
            // 旧备份只含部分答题事件，以保存时点为起点，之后新增的正式作答仍需应用。
            if let Some(last) = snapshot.last_answered_at.as_deref().and_then(timestamp) {
                *state = snapshot.clone();
                legacy_end.insert(qid.as_str(), last);
            }
        }
    }

    for ev in history.events {
        match ev.event_type {
            LearningEventType::Revoke => {}
            LearningEventType::BankProgressReset => {
                let wrong_only = ev
                    .reset_scope
                    .as_deref()
                    .map(|s| s.eq_ignore_ascii_case("wrong_only"))
                    .unwrap_or(false);
                for (qid, st) in states.iter_mut() {
                    if question_bank_map.get(qid).map(String::as_str) != Some(ev.bank_id.as_str()) {
                        continue;
                    }
                    if wrong_only {
                        if st.is_wrong {
                            st.is_wrong = false;
                            st.wrong_reason = None;
                            st.consecutive_correct = 0;
                        }
                    } else {
                        legacy_end.remove(qid.as_str());
                        let fav = st.is_favorite;
                        *st = QuestionStateView::default();
                        st.is_favorite = fav;
                    }
                }
            }
            LearningEventType::FavoriteSet => {
                if let Some(qid) = ev.question_id.as_deref() {
                    question_bank_map
                        .entry(qid.to_string())
                        .or_insert_with(|| ev.bank_id.clone());
                    let st = states.entry(qid.to_string()).or_default();
                    st.is_favorite = ev.favorite_value.unwrap_or(false);
                }
            }
            LearningEventType::WrongDismiss => {
                if let Some(qid) = ev.question_id.as_deref() {
                    question_bank_map
                        .entry(qid.to_string())
                        .or_insert_with(|| ev.bank_id.clone());
                    let st = states.entry(qid.to_string()).or_default();
                    st.is_wrong = false;
                    st.wrong_reason = None;
                }
            }
            LearningEventType::Attempt => {
                let Some(review) = reviews.next() else {
                    continue;
                };
                let Some(qid) = ev.question_id.as_deref() else {
                    continue;
                };
                if legacy_end.get(qid).is_some_and(|last| review.at <= *last) {
                    continue;
                }
                question_bank_map
                    .entry(qid.to_owned())
                    .or_insert_with(|| ev.bank_id.clone());
                let st = states.entry(qid.to_owned()).or_default();
                let bank = banks.get(&ev.bank_id);
                apply_review(
                    st,
                    review.result,
                    review.rating,
                    ev.source_mode.as_deref(),
                    bank.map_or(2, |b| b.wrong_auto_resolve_streak),
                    bank.and_then(|b| b.target_exam_date.as_deref()),
                    review.at,
                    review.scale,
                );
                // 新作答、撤销或纠偏需要重新计算。仅在已复习题确为同一笔历史时承接原排期。
                if let Some((_, saved)) = snapshots.get(qid) {
                    let same_answer = saved.attempts_count == st.attempts_count
                        && saved.correct_count == st.correct_count
                        && saved.wrong_count == st.wrong_count
                        && saved.last_result == st.last_result
                        && saved.last_answered_at.as_deref().and_then(timestamp) == Some(review.at);
                    if same_answer {
                        // 保留旧版原始时间字符串，避免秒与毫秒格式差异导致已答槽位无法撤销。
                        st.last_answered_at.clone_from(&saved.last_answered_at);
                    }
                    if same_answer
                        && saved.attempts_count >= 2
                        && saved.srs_interval_minutes > 0
                        && saved.srs_due_at.as_deref().and_then(review_date).is_some()
                        && (!revoked_questions.contains(qid) || saved.srs_stage == st.srs_stage)
                    {
                        st.srs_stage = saved.srs_stage;
                        st.srs_ease = saved.srs_ease;
                        st.srs_interval_minutes = saved.srs_interval_minutes;
                        st.srs_due_at.clone_from(&saved.srs_due_at);
                    }
                }
            }
        }
    }

    for st in states.values_mut() {
        st.is_due = st
            .srs_due_at
            .as_deref()
            .and_then(review_date)
            .is_some_and(|d| d <= now.date_naive());
    }

    states
}

/// 生成面向 MCP 只读服务的紧凑学习摘要（默认 Top 50 错题 + Top 20 薄弱章节，体积 < 20 KB）。
pub fn build_mcp_study_snapshot(
    banks: &HashMap<String, BankReplayConfig>,
    questions: &[QuestionMetaLite],
    states: &HashMap<String, QuestionStateView>,
    now_iso: &str,
) -> McpStudySnapshot {
    let mut bank_totals: HashMap<&str, (u32, u32, u32)> = HashMap::new(); // (total, due, wrong)
    let mut topic_stats: BTreeMap<(&str, &str), (u32, u32)> = BTreeMap::new(); // (attempts, wrong)
    let mut wrong_items: Vec<McpWrongQuestionItem> = Vec::new();

    let mut due_today_count = 0u32;
    let mut wrong_total_count = 0u32;
    let mut favorite_total_count = 0u32;

    for q in questions {
        let entry = bank_totals.entry(q.bank_id.as_str()).or_default();
        entry.0 += 1;

        if let Some(st) = states.get(&q.question_id) {
            if st.is_due {
                entry.1 += 1;
                due_today_count += 1;
            }
            if st.is_wrong {
                entry.2 += 1;
                wrong_total_count += 1;
                let bank_name = banks
                    .get(&q.bank_id)
                    .map(|b| b.bank_name.clone())
                    .unwrap_or_default();
                wrong_items.push(McpWrongQuestionItem {
                    question_id: q.question_id.clone(),
                    bank_id: q.bank_id.clone(),
                    bank_name,
                    chapter: q.chapter.clone(),
                    type_label: q.type_label.clone(),
                    stem_preview: q.stem_preview.chars().take(120).collect(),
                    wrong_count: st.wrong_count,
                    wrong_reason: st.wrong_reason,
                    user_note: q
                        .user_note
                        .as_deref()
                        .map(|n| n.chars().take(160).collect()),
                    last_answered_at: st.last_answered_at.clone(),
                });
            }
            if st.is_favorite {
                favorite_total_count += 1;
            }
            if st.attempts_count > 0 {
                let ch = if q.chapter.trim().is_empty() {
                    "未分章"
                } else {
                    q.chapter.as_str()
                };
                let t = topic_stats.entry((q.bank_id.as_str(), ch)).or_default();
                t.0 = t.0.saturating_add(st.attempts_count);
                t.1 = t.1.saturating_add(st.wrong_count);
            }
        }
    }

    let mut review_plan: Vec<McpReviewBankItem> = banks
        .values()
        .map(|b| {
            let (total, due, wrong) = bank_totals
                .get(b.bank_id.as_str())
                .copied()
                .unwrap_or((0, 0, 0));
            McpReviewBankItem {
                bank_id: b.bank_id.clone(),
                bank_name: b.bank_name.clone(),
                target_exam_date: b.target_exam_date.clone(),
                due_count: due,
                wrong_count: wrong,
                total_questions: total,
            }
        })
        .collect();
    review_plan.sort_by(|a, b| {
        b.due_count
            .cmp(&a.due_count)
            .then_with(|| a.bank_name.cmp(&b.bank_name))
    });

    let mut weak_topics: Vec<McpWeakTopicItem> = topic_stats
        .into_iter()
        .filter(|(_, (attempts, wrong))| *attempts >= 2 && *wrong > 0)
        .map(|((bank_id, chapter), (attempts, wrong))| {
            let correct = attempts.saturating_sub(wrong);
            let accuracy_pct = ((correct as f64 / attempts as f64) * 100.0).round() as u32;
            McpWeakTopicItem {
                bank_id: bank_id.to_string(),
                bank_name: banks
                    .get(bank_id)
                    .map(|b| b.bank_name.clone())
                    .unwrap_or_default(),
                chapter: chapter.to_string(),
                total_attempts: attempts,
                wrong_count: wrong,
                accuracy_pct,
            }
        })
        .collect();
    weak_topics.sort_by(|a, b| {
        a.accuracy_pct
            .cmp(&b.accuracy_pct)
            .then_with(|| b.wrong_count.cmp(&a.wrong_count))
    });
    weak_topics.truncate(20);

    wrong_items.sort_by(|a, b| {
        b.wrong_count
            .cmp(&a.wrong_count)
            .then_with(|| b.last_answered_at.cmp(&a.last_answered_at))
    });
    wrong_items.truncate(50);

    McpStudySnapshot {
        generated_at: now_iso.to_string(),
        total_banks: banks.len() as u32,
        total_questions: questions.len() as u32,
        due_today_count,
        wrong_total_count,
        favorite_total_count,
        review_plan,
        weak_topics,
        wrong_questions: wrong_items,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::{PracticeResult, QuestionType};

    fn sample_bank() -> HashMap<String, BankReplayConfig> {
        let mut map = HashMap::new();
        map.insert(
            "b1".to_string(),
            BankReplayConfig {
                bank_id: "b1".to_string(),
                bank_name: "计算机组成原理".to_string(),
                wrong_auto_resolve_streak: 2,
                target_exam_date: None,
            },
        );
        map
    }

    #[test]
    fn replay_handles_dedup_revoke_and_cross_device_order() {
        let events = vec![
            LearningEvent {
                event_id: "ev-1".into(),
                bank_id: "b1".into(),
                question_id: Some("q1".into()),
                event_type: LearningEventType::Attempt,
                target_event_id: None,
                source_mode: Some("sequential".into()),
                rating: Some(1),
                result: Some(PracticeResult::Wrong),
                is_correct: Some(false),
                is_in_session_retry: false,
                favorite_value: None,
                reset_scope: None,
                device_id: "dev-phone".into(),
                client_ts: "2026-12-20T10:00:00+08:00".into(),
                server_seq: Some(1),
            },
            // Duplicate event from retry should be ignored
            LearningEvent {
                event_id: "ev-1".into(),
                bank_id: "b1".into(),
                question_id: Some("q1".into()),
                event_type: LearningEventType::Attempt,
                target_event_id: None,
                source_mode: Some("sequential".into()),
                rating: Some(1),
                result: Some(PracticeResult::Wrong),
                is_correct: Some(false),
                is_in_session_retry: false,
                favorite_value: None,
                reset_scope: None,
                device_id: "dev-phone".into(),
                client_ts: "2026-12-20T10:00:00+08:00".into(),
                server_seq: Some(1),
            },
            LearningEvent {
                event_id: "ev-2".into(),
                bank_id: "b1".into(),
                question_id: Some("q1".into()),
                event_type: LearningEventType::Attempt,
                target_event_id: None,
                source_mode: Some("wrong".into()),
                rating: Some(3),
                result: Some(PracticeResult::Correct),
                is_correct: Some(true),
                is_in_session_retry: false,
                favorite_value: None,
                reset_scope: None,
                device_id: "dev-pc".into(),
                client_ts: "2026-12-21T10:00:00+08:00".into(),
                server_seq: Some(2),
            },
            LearningEvent {
                event_id: "ev-3".into(),
                bank_id: "b1".into(),
                question_id: Some("q1".into()),
                event_type: LearningEventType::Revoke,
                target_event_id: Some("ev-2".into()),
                source_mode: None,
                rating: None,
                result: None,
                is_correct: None,
                is_in_session_retry: false,
                favorite_value: None,
                reset_scope: None,
                device_id: "dev-pc".into(),
                client_ts: "2026-12-21T10:05:00+08:00".into(),
                server_seq: Some(3),
            },
            LearningEvent {
                event_id: "ev-4".into(),
                bank_id: "b1".into(),
                question_id: Some("q1".into()),
                event_type: LearningEventType::FavoriteSet,
                target_event_id: None,
                source_mode: None,
                rating: None,
                result: None,
                is_correct: None,
                is_in_session_retry: false,
                favorite_value: Some(true),
                reset_scope: None,
                device_id: "dev-web".into(),
                client_ts: "2026-12-21T11:00:00+08:00".into(),
                server_seq: Some(4),
            },
        ];

        let banks = sample_bank();
        let states = replay_learning_events(&events, &banks, "2026-12-22T09:00:00+08:00");
        let st = states.get("q1").expect("q1 state");
        assert_eq!(st.attempts_count, 1);
        assert_eq!(st.wrong_count, 1);
        assert_eq!(st.correct_count, 0);
        assert!(st.is_wrong);
        assert!(st.is_favorite);
        assert!(st.is_due);

        let snap = build_mcp_study_snapshot(
            &banks,
            &[QuestionMetaLite {
                question_id: "q1".into(),
                bank_id: "b1".into(),
                chapter: "第1章 概论".into(),
                section: "指令系统".into(),
                question_type: QuestionType::SingleChoice,
                type_label: "单选题".into(),
                stem_preview: "CPU 直接执行的语言是？".into(),
                user_note: Some("注意区分汇编与机器语言".into()),
            }],
            &states,
            "2026-12-22T09:00:00+08:00",
        );
        assert_eq!(snap.due_today_count, 1);
        assert_eq!(snap.wrong_total_count, 1);
        assert_eq!(snap.favorite_total_count, 1);
        assert_eq!(snap.wrong_questions.len(), 1);
    }
}
