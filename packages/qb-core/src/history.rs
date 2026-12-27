//! 正式答题历史。作答、重放、今日计划和曲线使用同一套有效事件口径。
use crate::model::{
    GlobalCalibrationStats, LearningEvent, LearningEventType, PracticeResult, QuestionStateView,
};
use crate::srs::{
    apply_review, baseline_stage_minutes, effective_rating, shanghai_offset, RecallModel,
};
use chrono::{DateTime, FixedOffset, NaiveDate};
use std::collections::{HashMap, HashSet};

pub type Time = DateTime<FixedOffset>;

pub fn timestamp(raw: &str) -> Option<Time> {
    DateTime::parse_from_rfc3339(raw)
        .ok()
        .map(|ts| ts.with_timezone(&shanghai_offset()))
}

pub fn ordered_events(events: &[LearningEvent]) -> Vec<&LearningEvent> {
    let mut ordered: Vec<_> = events.iter().filter(|ev| !ev.is_in_session_retry).collect();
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
    pub rating: u8,
    pub scale: f64,
    pub previous: Option<Time>,
}

pub fn recall_fraction(rating: u8) -> f64 {
    match rating {
        3 => 1.0,
        2 => 0.5,
        _ => 0.0,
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
                let (result, rating) = answer(event);
                Some(Review {
                    event,
                    at,
                    result,
                    rating,
                    scale: 1.0,
                    previous: None,
                })
            })
            .collect::<Vec<_>>();
        let mut previous: HashMap<&str, (Time, u32)> = HashMap::new();
        // 同一毫秒的交卷视为一批，避免随机事件编号决定哪道题刚好越过校准阈值。
        for batch in reviews.chunk_by_mut(|a, b| a.at.timestamp_millis() == b.at.timestamp_millis())
        {
            model.advance(batch[0].at.timestamp());
            for review in batch.iter_mut() {
                let Some(id) = review.event.question_id.as_deref() else {
                    continue;
                };
                let at = review.at;
                let prior = previous.get(id).copied();
                let stage = prior.map_or(0, |(_, stage)| stage);
                review.previous = prior.map(|(last, _)| last);
                if let Some(last) = review.previous {
                    let elapsed = (at - last).num_seconds() as f64 / 60.0;
                    if elapsed >= 720.0 {
                        model.observe(
                            elapsed / baseline_stage_minutes(stage),
                            recall_fraction(review.rating),
                        );
                    }
                }
                let short_repeat = review.previous.is_some_and(|last| {
                    last.date_naive() == at.date_naive() && (at - last).num_hours() < 12
                });
                let next_stage = match review.rating {
                    3 if short_repeat => stage,
                    3 => stage.saturating_add(1),
                    _ => 0,
                };
                previous.insert(id, (at, next_stage));
            }
            let scale = model.stats().interval_scale;
            for review in batch {
                review.scale = scale;
            }
        }
        model.advance(now.timestamp());
        Self {
            events,
            reviews,
            calibration: model.stats(),
        }
    }

    pub fn first_reviews(&self) -> HashMap<&'a str, &Review<'a>> {
        self.reviews
            .iter()
            .filter(|r| r.previous.is_none())
            .filter_map(|r| r.event.question_id.as_deref().map(|id| (id, r)))
            .collect()
    }
}

/// 一次练习或交卷只读一次历史。以事件编号取回该题作答当时的倍率，避免使用后续样本。
pub fn apply_recorded_answers(
    events: &[LearningEvent],
    now: Time,
    bank_id: &str,
    exam: Option<&str>,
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
            review.rating,
            review.event.source_mode.as_deref(),
            threshold,
            exam,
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

pub fn answer(ev: &LearningEvent) -> (PracticeResult, u8) {
    let result = ev
        .result
        .unwrap_or_else(|| match (ev.is_correct, ev.rating) {
            (Some(false), _) => PracticeResult::Wrong,
            (Some(true), _) | (_, Some(3)) => PracticeResult::Correct,
            (_, Some(2)) => PracticeResult::Partial,
            _ => PracticeResult::Wrong,
        });
    let rating = ev.rating.unwrap_or(match result {
        PracticeResult::Correct => 3,
        PracticeResult::Partial => 2,
        _ => 1,
    });
    (result, effective_rating(result, rating))
}

/// 只有一次正式作答时才允许迁移排期。保留用户记录、计数和错题标记。
pub fn reschedule_first(
    state: &mut QuestionStateView,
    first: Option<&Review<'_>>,
    exam: Option<&str>,
) -> bool {
    if state.attempts_count != 1 {
        return false;
    }
    let Some(at) = state.last_answered_at.as_deref().and_then(timestamp) else {
        return false;
    };
    let (result, rating, scale) = if let Some(first) = first {
        (first.result, first.rating, first.scale)
    } else {
        match state.last_result.as_deref() {
            Some("correct" | "memorized") if state.srs_ease >= 2.5 => {
                (PracticeResult::Correct, 3, 1.0)
            }
            Some("correct" | "partial") => (PracticeResult::Partial, 2, 1.0),
            Some("wrong" | "unknown") => (PracticeResult::Wrong, 1, 1.0),
            _ => return false,
        }
    };
    let mut projected = QuestionStateView::default();
    apply_review(&mut projected, result, rating, None, 2, exam, at, scale);
    let changed = state.srs_interval_minutes != projected.srs_interval_minutes
        || state.srs_due_at != projected.srs_due_at
        || state.srs_stage != projected.srs_stage;
    state.srs_stage = projected.srs_stage;
    state.srs_interval_minutes = projected.srs_interval_minutes;
    state.srs_due_at = projected.srs_due_at;
    changed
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
                // 旧版只保存了状态。今天第一条可见的事件可能已经是复习。
                new.remove(id);
            }
        }
    }
    (new.len() as u32, answered.len() as u32)
}
