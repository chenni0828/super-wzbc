use crate::model::{
    BankReplayConfig, LearningEvent, LearningEventType, McpReviewBankItem, McpStudySnapshot,
    McpWeakTopicItem, McpWrongQuestionItem, PracticeResult, QuestionMetaLite, QuestionStateView,
    WrongReason,
};
use crate::srs::{
    baseline_stage_minutes, calibrate_global_recall_scale, review_day_cutoff,
    schedule_review_with_recall, shanghai_offset, CalibrationSample, SrsSnapshot,
};
use chrono::DateTime;
use std::collections::{BTreeMap, HashMap, HashSet};

/// 确定性重放不可变学习事件流，返回 `question_id -> QuestionStateView`。
/// - 先按 `(server_seq, client_ts, event_id)` 规范排序，确保三端结果字节级一致；
/// - 收集全部 `Revoke` 目标 ID 并在投影前剔除被撤销事件；
/// - 使用一次全局 MAP 校准估算倍率（O(N) 线性重放，避免历史逐点 O(N^2) 算力爆炸）。
pub fn replay_learning_events(
    events: &[LearningEvent],
    banks: &HashMap<String, BankReplayConfig>,
    now_iso: &str,
) -> HashMap<String, QuestionStateView> {
    let now = DateTime::parse_from_rfc3339(now_iso)
        .unwrap_or_else(|_| DateTime::from_timestamp(0, 0).unwrap().with_timezone(&shanghai_offset()))
        .with_timezone(&shanghai_offset());
    let cutoff = review_day_cutoff(now);

    let mut ordered: Vec<&LearningEvent> = events.iter().collect();
    ordered.sort_by(|a, b| {
        let sa = a.server_seq.unwrap_or(i64::MAX);
        let sb = b.server_seq.unwrap_or(i64::MAX);
        let ta = DateTime::parse_from_rfc3339(&a.client_ts)
            .map(|value| value.timestamp_millis())
            .ok();
        let tb = DateTime::parse_from_rfc3339(&b.client_ts)
            .map(|value| value.timestamp_millis())
            .ok();
        sa.cmp(&sb)
            .then_with(|| match (ta, tb) {
                (Some(left), Some(right)) => left.cmp(&right),
                (Some(_), None) => std::cmp::Ordering::Less,
                (None, Some(_)) => std::cmp::Ordering::Greater,
                (None, None) => std::cmp::Ordering::Equal,
            })
            .then_with(|| a.client_ts.cmp(&b.client_ts))
            .then_with(|| a.event_id.cmp(&b.event_id))
    });

    // 1. 去重（同 event_id 只留首次）并收集所有被撤销的事件 ID
    let mut seen_ids: HashSet<&str> = HashSet::with_capacity(ordered.len());
    let mut deduped: Vec<&LearningEvent> = Vec::with_capacity(ordered.len());
    let mut revoked_ids: HashSet<&str> = HashSet::new();

    for ev in ordered {
        if !seen_ids.insert(ev.event_id.as_str()) {
            continue;
        }
        if ev.event_type == LearningEventType::Revoke {
            if let Some(target) = ev.target_event_id.as_deref() {
                revoked_ids.insert(target);
            }
        }
        deduped.push(ev);
    }

    // 2. 一趟扫描构建延迟回忆样本，估算全局个性化倍率
    let mut last_attempt_ts: HashMap<&str, (DateTime<chrono::FixedOffset>, u32)> = HashMap::new();
    let mut cal_samples: Vec<CalibrationSample> = Vec::new();
    for ev in &deduped {
        if ev.event_type != LearningEventType::Attempt
            || ev.is_in_session_retry
            || revoked_ids.contains(ev.event_id.as_str())
        {
            continue;
        }
        let Some(qid) = ev.question_id.as_deref() else {
            continue;
        };
        let Ok(ts) = DateTime::parse_from_rfc3339(&ev.client_ts) else {
            continue;
        };
        let ts_sh = ts.with_timezone(&shanghai_offset());
        let rating = ev
            .rating
            .unwrap_or(if ev.is_correct.unwrap_or(false) { 3 } else { 1 })
            .clamp(1, 3);
        let outcome = match ev.result {
            Some(PracticeResult::Correct) => 1.0,
            Some(PracticeResult::Partial) => 0.5,
            Some(PracticeResult::Wrong | PracticeResult::Unknown) => 0.0,
            None => match rating {
                3 => 1.0,
                2 => 0.5,
                _ => 0.0,
            },
        };
        if let Some((prev_ts, prev_stage)) = last_attempt_ts.get(qid) {
            let elapsed_minutes = (ts_sh - *prev_ts).num_seconds() as f64 / 60.0;
            let age_days = ((now - ts_sh).num_seconds() as f64 / 86400.0).max(0.0);
            if elapsed_minutes >= 720.0 && age_days <= 90.0 {
                cal_samples.push(CalibrationSample {
                    elapsed_minutes,
                    expected_stability_minutes: baseline_stage_minutes(*prev_stage),
                    outcome,
                    age_days,
                });
            }
            let next_stage = if outcome >= 0.99 {
                prev_stage.saturating_add(1)
            } else if outcome >= 0.49 {
                (*prev_stage).max(1)
            } else {
                0
            };
            last_attempt_ts.insert(qid, (ts_sh, next_stage));
        } else {
            last_attempt_ts.insert(qid, (ts_sh, if outcome >= 0.99 { 1 } else { 0 }));
        }
    }
    let calibration = calibrate_global_recall_scale(&cal_samples);
    let recall_scale = if calibration.active {
        calibration.interval_scale
    } else {
        1.0
    };

    // 3. 确定性投影到每道题的 QuestionStateView
    let mut states: HashMap<String, QuestionStateView> = HashMap::new();
    let mut question_bank_map: HashMap<String, String> = HashMap::new();

    for ev in deduped {
        if revoked_ids.contains(ev.event_id.as_str()) {
            continue;
        }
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
                if ev.is_in_session_retry {
                    continue;
                }
                let Some(qid) = ev.question_id.as_deref() else {
                    continue;
                };
                question_bank_map
                    .entry(qid.to_string())
                    .or_insert_with(|| ev.bank_id.clone());
                let st = states.entry(qid.to_string()).or_default();
                let bank_cfg = banks.get(&ev.bank_id);
                let streak_threshold = bank_cfg.map(|b| b.wrong_auto_resolve_streak).unwrap_or(2);
                let target_exam_date = bank_cfg.and_then(|b| b.target_exam_date.as_deref());
                let event_time = DateTime::parse_from_rfc3339(&ev.client_ts)
                    .map(|t| t.with_timezone(&shanghai_offset()))
                    .unwrap_or(now);

                let requested_rating = ev
                    .rating
                    .unwrap_or_else(|| if ev.is_correct.unwrap_or(false) { 3 } else { 1 })
                    .clamp(1, 3);
                let result = ev.result.unwrap_or_else(|| match requested_rating {
                    3 => PracticeResult::Correct,
                    2 => PracticeResult::Partial,
                    _ => PracticeResult::Wrong,
                });
                let rating = match result {
                    PracticeResult::Wrong | PracticeResult::Unknown => 1,
                    _ => requested_rating,
                };
                let passed = result == PracticeResult::Correct;

                let srs = schedule_review_with_recall(
                    SrsSnapshot {
                        stage: st.srs_stage,
                        ease: st.srs_ease,
                        interval_minutes: st.srs_interval_minutes,
                        consecutive_correct: st.consecutive_correct,
                        is_wrong: st.is_wrong,
                    },
                    rating,
                    streak_threshold,
                    target_exam_date,
                    event_time,
                    recall_scale,
                );

                st.attempts_count = st.attempts_count.saturating_add(1);
                if passed {
                    st.correct_count = st.correct_count.saturating_add(1);
                } else if result == PracticeResult::Wrong {
                    st.wrong_count = st.wrong_count.saturating_add(1);
                }
                match result {
                    PracticeResult::Wrong => {
                        st.is_wrong = true;
                        st.wrong_reason = Some(WrongReason::Wrong);
                        st.consecutive_correct = 0;
                    }
                    PracticeResult::Unknown => {
                        st.is_wrong = true;
                        st.wrong_reason = Some(WrongReason::Unknown);
                        st.consecutive_correct = 0;
                    }
                    _ if srs.is_wrong => {
                        st.is_wrong = true;
                        st.wrong_reason = st.wrong_reason.or(Some(WrongReason::Wrong));
                        st.consecutive_correct = srs.consecutive_correct;
                    }
                    _ => {
                        st.is_wrong = false;
                        st.wrong_reason = None;
                        st.consecutive_correct = srs.consecutive_correct;
                    }
                }
                st.last_result = Some(
                    if ev.source_mode.as_deref() == Some("memorize")
                        && result == PracticeResult::Correct
                    {
                        "memorized".to_string()
                    } else {
                        result.as_db_str().to_string()
                    },
                );
                st.last_answered_at = Some(ev.client_ts.clone());
                st.srs_stage = srs.next_stage;
                st.srs_ease = srs.next_ease;
                st.srs_interval_minutes = srs.interval_minutes;
                st.srs_due_at = Some(srs.due_at_iso);
            }
        }
    }

    for st in states.values_mut() {
        st.is_due = st
            .srs_due_at
            .as_deref()
            .map(|due| due < cutoff.as_str())
            .unwrap_or(false);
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
                    user_note: q.user_note.as_deref().map(|n| n.chars().take(160).collect()),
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
            let (total, due, wrong) = bank_totals.get(b.bank_id.as_str()).copied().unwrap_or((0, 0, 0));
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
    review_plan.sort_by(|a, b| b.due_count.cmp(&a.due_count).then_with(|| a.bank_name.cmp(&b.bank_name)));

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
    use crate::model::QuestionType;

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
