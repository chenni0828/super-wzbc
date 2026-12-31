//! 只读的单库复习计划。考期变化无需改写答题事件、稳定度或日常复习日期。
use crate::history::{timestamp, Time};
use crate::model::QuestionStateView;
use crate::srs::{estimate_item_retention, review_date, shanghai_offset};
use chrono::{Duration, NaiveDate};
use std::collections::HashMap;

#[derive(Default)]
pub struct ReviewPlan {
    pub due_ids: Vec<String>,
    pub overdue: u32,
    pub tomorrow: u32,
    pub adjusted: HashMap<String, NaiveDate>,
}

impl ReviewPlan {
    pub fn project(&self, id: &str, state: &mut QuestionStateView, today: NaiveDate) {
        if let Some(day) = self.adjusted.get(id) {
            state.srs_due_at = Some(format!("{day}T00:00:00+08:00"));
            state.is_due = *day <= today;
        }
    }
}

/// 预计考试当天仍有九成把握时不额外安排。日常日期早于考试的题先按原计划复习，
/// 作答后再评估。只在回忆率相差不超过两个百分点的日期中平摊负担。
pub fn review_plan<'a>(
    items: impl Iterator<Item = (&'a str, &'a QuestionStateView)>,
    exam: Option<&str>,
    now: Time,
) -> ReviewPlan {
    let today = now.with_timezone(&shanghai_offset()).date_naive();
    let exam = exam.and_then(review_date).filter(|d| *d >= today);
    let mut plan = ReviewPlan::default();
    let mut loads = HashMap::<NaiveDate, u32>::new();
    let mut dates = Vec::new();
    let mut candidates = Vec::new();
    for (id, state) in items {
        if state.attempts_count == 0 {
            continue;
        }
        let Some(due) = state.srs_due_at.as_deref().and_then(review_date) else {
            continue;
        };
        let Some(last) = state.last_answered_at.as_deref().and_then(timestamp) else {
            dates.push((id, due, 0));
            *loads.entry(due).or_default() += 1;
            continue;
        };
        // 同一批题已完成的复习也占用当天负荷。避免每答完一道题就从明天补进一道。
        if exam.is_some() && state.attempts_count > 1 && last.date_naive() <= today {
            *loads.entry(last.date_naive()).or_default() += 1;
        }
        let stability = state.srs_interval_minutes;
        let retention = |day: NaiveDate| {
            let minutes = (day - last.date_naive()).num_days() as f64 * 1440.0;
            (estimate_item_retention(stability, minutes) * 100.0).round() as u32
        };
        let confidence = retention(exam.unwrap_or(today));
        if let Some(end) = exam.filter(|day| {
            due > today
                && due >= *day
                && confidence < 9000
                && state.last_result.as_deref() == Some("correct")
                && stability > 0
        }) {
            let first = last.date_naive() + Duration::days(1);
            let latest = end - Duration::days(1);
            if first <= latest {
                // 越薄弱的题越早达到巩固阈值。考前调整不会提前到刚作答的当天。
                let days = (stability as f64 / 1440.0 * 0.88_f64.ln() / 0.8_f64.ln())
                    .round()
                    .clamp(1.0, 180.0) as i64;
                let target = (last.date_naive() + Duration::days(days)).min(latest);
                let mut until = target;
                for offset in 1..=2 {
                    let d = target + Duration::days(offset);
                    if d > latest || retention(target).saturating_sub(retention(d)) > 200 {
                        break;
                    }
                    until = d;
                }
                candidates.push((target, until, confidence, id));
                continue;
            }
        }
        dates.push((id, due, confidence));
        // 今天新生成的明日任务参与预测，不反过来挤占今天已经分好的题位。
        if last.date_naive() < today {
            *loads.entry(due).or_default() += 1;
        }
    }
    candidates.sort_unstable();
    // 同一时间窗先按天分配数量，再按风险和题号依次填入。逐题轮流分配会在
    // 乱序作答或撤销时把本应留在今天的题排到明天，另一题则意外提前。
    for group in candidates.chunk_by(|a, b| a.0 == b.0 && a.1 == b.1) {
        let (target, until, ..) = group[0];
        let window = (until - target).num_days() as usize;
        let mut counts = [0usize; 3];
        for _ in group {
            let offset = (0..=window)
                .min_by_key(|&i| {
                    loads
                        .get(&(target + Duration::days(i as i64)))
                        .copied()
                        .unwrap_or(0)
                })
                .unwrap_or(0);
            counts[offset] += 1;
            *loads
                .entry(target + Duration::days(offset as i64))
                .or_default() += 1;
        }
        let mut pending = group.iter();
        for (offset, count) in counts.into_iter().enumerate() {
            // 新设置的考期不能制造历史逾期。
            let effective = (target + Duration::days(offset as i64)).max(today);
            for &(_, _, confidence, id) in pending.by_ref().take(count) {
                plan.adjusted.insert(id.to_owned(), effective);
                dates.push((id, effective, confidence));
            }
        }
    }
    let mut due = Vec::new();
    for (id, day, confidence) in dates {
        if day <= today {
            plan.overdue += u32::from(day < today);
            due.push((confidence, day, id));
        } else if day == today + Duration::days(1) {
            plan.tomorrow += 1;
        }
    }
    due.sort_unstable();
    plan.due_ids = due.into_iter().map(|(_, _, id)| id.to_owned()).collect();
    plan
}
