//! 正式答题历史。作答、重放、今日计划和曲线使用同一套有效事件口径。
use crate::model::{
    GlobalCalibrationStats, LearningEvent, LearningEventType, PracticeResult, QuestionStateView,
};
use crate::srs::{apply_review, independent_recall, shanghai_offset, RecallModel};
use chrono::{DateTime, FixedOffset, NaiveDate};
use std::collections::{HashMap, HashSet};

pub type Time = DateTime<FixedOffset>;

pub fn timestamp(raw: &str) -> Option<Time> {
    DateTime::parse_from_rfc3339(raw)
        .ok()
        .map(|ts| ts.with_timezone(&shanghai_offset()))
}

/// 预习、复测和缺失有效判分的记录不能产生记忆证据。
pub(crate) fn formal_answer(ev: &LearningEvent) -> Option<PracticeResult> {
    if ev.event_type != LearningEventType::Attempt
        || ev.is_in_session_retry
        || ev.source_mode.as_deref() == Some("memorize")
        || ev.question_id.is_none()
    {
        return None;
    }
    match ev.result {
        Some(PracticeResult::Partial) => None,
        Some(result) => Some(result),
        None => ev.is_correct.map(|ok| {
            if ok {
                PracticeResult::Correct
            } else {
                PracticeResult::Wrong
            }
        }),
    }
}

pub fn ordered_events(events: &[LearningEvent]) -> Vec<&LearningEvent> {
    let mut ordered: Vec<_> = events
        .iter()
        .filter(|ev| {
            !ev.is_in_session_retry
                && (ev.event_type != LearningEventType::Attempt || formal_answer(ev).is_some())
        })
        .collect();
    ordered.sort_by_cached_key(|ev| {
        (
            timestamp(&ev.client_ts)
                .map(|t| t.timestamp_millis())
                .unwrap_or(i64::MAX),
            ev.server_seq.unwrap_or(i64::MAX),
            &ev.event_id,
        )
    });
    let mut seen = HashSet::new();
    ordered.retain(|ev| seen.insert(&ev.event_id));
    let revoked: HashSet<_> = ordered
        .iter()
        .filter(|ev| ev.event_type == LearningEventType::Revoke)
        .filter_map(|ev| ev.target_event_id.as_deref())
        .collect();
    ordered.retain(|ev| {
        ev.event_type != LearningEventType::Revoke && !revoked.contains(ev.event_id.as_str())
    });

    // 全量重置切断此前的正式回忆。收藏继续按事件重放，清空错题不清空学习历史。
    let mut reset = HashSet::new();
    ordered.reverse();
    ordered.retain(|ev| match ev.event_type {
        LearningEventType::BankProgressReset if ev.reset_scope.as_deref() != Some("wrong_only") => {
            reset.insert(ev.bank_id.as_str());
            true
        }
        LearningEventType::Attempt => {
            !reset.contains(ev.bank_id.as_str())
                && ev.question_id.is_some()
                && timestamp(&ev.client_ts).is_some()
        }
        _ => true,
    });
    ordered.reverse();
    ordered
}

pub struct Review<'a> {
    pub event: &'a LearningEvent,
    pub at: Time,
    pub result: PracticeResult,
    pub scale: f64,
    pub previous: Option<Time>,
}

pub fn recall_fraction(result: PracticeResult) -> f64 {
    if result == PracticeResult::Correct {
        1.0
    } else {
        0.0
    }
}

pub struct StudyHistory<'a> {
    pub events: Vec<&'a LearningEvent>,
    pub reviews: Vec<Review<'a>>,
    pub calibration: GlobalCalibrationStats,
}

impl<'a> StudyHistory<'a> {
    pub fn new(events: &'a [LearningEvent], now: Time) -> Self {
        let events = ordered_events(events);
        let mut model = RecallModel::default();
        let mut reviews = events
            .iter()
            .copied()
            .filter(|e| e.event_type == LearningEventType::Attempt)
            .filter_map(|event| {
                let at = timestamp(&event.client_ts)?;
                let result = formal_answer(event)?;
                Some(Review {
                    event,
                    at,
                    result,
                    scale: 1.0,
                    previous: None,
                })
            })
            .collect::<Vec<_>>();
        // 以单题的上一轮稳定度估计个人倍率，剔除当时已应用的倍率，避免重复放大。
        let mut previous = HashMap::<&str, (Time, QuestionStateView, f64)>::new();
        // 同一毫秒的交卷视为一批，避免随机事件编号决定哪道题刚好越过校准阈值。
        for batch in reviews.chunk_by_mut(|a, b| a.at.timestamp_millis() == b.at.timestamp_millis())
        {
            model.advance(batch[0].at.timestamp());
            for review in batch.iter_mut() {
                let Some(id) = review.event.question_id.as_deref() else {
                    continue;
                };
                if let Some((last, state, prior_scale)) = previous.get(id) {
                    review.previous = Some(*last);
                    if independent_recall(*last, review.at) {
                        let elapsed = (review.at - *last).num_seconds() as f64 / 60.0;
                        let stability = state.srs_interval_minutes.max(1) as f64 / prior_scale;
                        model.observe(elapsed / stability, recall_fraction(review.result));
                    }
                }
            }
            let scale = model.stats().interval_scale;
            for review in batch {
                review.scale = scale;
                let Some(id) = review.event.question_id.as_deref() else {
                    continue;
                };
                let (last, state, applied_scale) = previous
                    .entry(id)
                    .or_insert_with(|| (review.at, QuestionStateView::default(), 1.0));
                if review.result == PracticeResult::Correct {
                    if state.attempts_count == 0 || independent_recall(*last, review.at) {
                        *applied_scale = scale;
                    }
                } else {
                    *applied_scale = 1.0;
                }
                apply_review(state, review.result, 2, review.at, scale);
                *last = review.at;
            }
        }
        model.advance(now.timestamp());
        Self {
            events,
            reviews,
            calibration: model.stats(),
        }
    }
}

/// 一次练习或交卷只读一次历史。以事件编号取回该题作答当时的倍率，避免使用后续样本。
pub fn apply_recorded_answers(
    events: &[LearningEvent],
    now: Time,
    bank_id: &str,
    threshold: u32,
    mut pending: HashMap<String, (String, QuestionStateView)>,
) -> Result<HashMap<String, QuestionStateView>, String> {
    let history = StudyHistory::new(events, now);
    let mut states = HashMap::with_capacity(pending.len());
    for review in history.reviews.iter().rev() {
        let Some((id, mut state)) = pending.remove(&review.event.event_id) else {
            continue;
        };
        if review.event.bank_id != bank_id
            || review.event.question_id.as_deref() != Some(id.as_str())
            || states.contains_key(&id)
        {
            return Err("作答与题目不匹配或重复".into());
        }
        apply_review(
            &mut state,
            review.result,
            threshold,
            review.at,
            review.scale,
        );
        states.insert(id, state);
        if pending.is_empty() {
            break;
        }
    }
    if !pending.is_empty() {
        return Err("找不到有效的正式作答".into());
    }
    Ok(states)
}

/// 不以每日目标倒推完成量，只有首次有效作答才占用新题名额。
pub fn today_counts<'a>(
    events: &'a [LearningEvent],
    states: impl Iterator<Item = (&'a str, u32, Option<&'a str>)>,
    today: NaiveDate,
) -> (u32, u32) {
    let mut counts = HashMap::<&str, u32>::new();
    let mut answered = HashSet::new();
    let mut new = HashSet::new();
    for ev in ordered_events(events) {
        if ev.event_type != LearningEventType::Attempt {
            continue;
        }
        let (Some(id), Some(at)) = (ev.question_id.as_deref(), timestamp(&ev.client_ts)) else {
            continue;
        };
        let count = counts.entry(id).or_default();
        *count += 1;
        if at.date_naive() == today {
            answered.insert(id);
            if *count == 1 {
                new.insert(id);
            }
        }
    }
    for (id, count, last) in states {
        if count > 0
            && last
                .and_then(timestamp)
                .is_some_and(|ts| ts.date_naive() == today)
        {
            answered.insert(id);
            if count == 1 {
                new.insert(id);
            } else if count > counts.get(id).copied().unwrap_or(0) {
                // 部分同步只带累计状态，今天第一条可见事件也可能是复习。
                new.remove(id);
            }
        }
    }
    (new.len() as u32, answered.len() as u32)
}
