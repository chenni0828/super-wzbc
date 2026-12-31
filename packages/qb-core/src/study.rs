//! 题库每日计划、记忆分析和预测。三端只负责读取当前空间内的有效数据。
use crate::history::{recall_fraction, timestamp, StudyHistory, Time};
use crate::model::{
    ForgettingCurvePoint, GlobalCalibrationStats, PracticeResult, QuestionStateView,
};
use crate::srs::{
    build_forgetting_curve, estimate_item_retention, independent_recall, review_date,
    shanghai_offset,
};
use chrono::{Duration, NaiveDate};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BankDailyStudyPlan {
    pub review_due: u32,
    pub overdue: u32,
    pub new_remaining: u32,
    pub new_target: u32,
    pub new_completed: u32,
    pub unseen: u32,
    pub tomorrow_review_due: u32,
    pub tomorrow_new_target: u32,
    pub daily_new_limit: u32,
    pub daily_plan_mode: String,
    pub exam_finish_buffer_days: u32,
    pub recommended_daily_new: Option<u32>,
    pub extra_batch_size: u32,
}

#[allow(clippy::too_many_arguments)]
pub fn daily_plan(
    review_due: u32,
    overdue: u32,
    tomorrow_review_due: u32,
    unseen: u32,
    new_completed: u32,
    daily_new_limit: u32,
    raw_plan_mode: &str,
    raw_buffer_days: u32,
    days_until_exam: Option<i64>,
) -> BankDailyStudyPlan {
    let daily_new_limit = daily_new_limit.min(500);
    let daily_plan_mode = if raw_plan_mode == "custom" {
        "custom".to_string()
    } else {
        "auto".to_string()
    };
    let exam_finish_buffer_days = raw_buffer_days.clamp(1, 30);
    let unlearned_today = unseen.saturating_add(new_completed);
    let recommended_daily_new = match days_until_exam {
        Some(n) if n > 0 => {
            let study_days =
                (n - i64::from(exam_finish_buffer_days.saturating_sub(1))).max(1) as u32;
            Some(unlearned_today.div_ceil(study_days))
        }
        _ => None,
    };
    // 今天已经学过的新题也计入分母，避免中途退出、再进入时反复追加。
    let target = |unlearned: u32, days: Option<i64>| -> u32 {
        if daily_plan_mode == "custom" {
            match days {
                Some(0) => 0,
                _ => unlearned.min(daily_new_limit),
            }
        } else {
            match days {
                Some(0) => 0,
                Some(n) if n > 0 => {
                    let study_days =
                        (n - i64::from(exam_finish_buffer_days.saturating_sub(1))).max(1) as u32;
                    unlearned.div_ceil(study_days)
                }
                _ => unlearned.min(daily_new_limit),
            }
        }
    };
    let new_target = target(unlearned_today, days_until_exam);
    let new_remaining = new_target.saturating_sub(new_completed).min(unseen);
    let tomorrow_new_target = target(
        unseen.saturating_sub(new_remaining),
        days_until_exam.map(|d| d - 1),
    );
    let preferred_batch = if daily_new_limit > 0 {
        daily_new_limit.min(50)
    } else {
        20
    };
    let extra_batch_size = unseen.min(preferred_batch);
    BankDailyStudyPlan {
        review_due,
        overdue,
        new_remaining,
        tomorrow_new_target,
        daily_new_limit,
        daily_plan_mode,
        exam_finish_buffer_days,
        recommended_daily_new,
        extra_batch_size,
        new_target,
        new_completed,
        unseen,
        tomorrow_review_due,
    }
}

/// 未来单日待复习规划点（用于「复习规划」折线图）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReviewForecastPoint {
    pub date: String,
    pub label: String,
    /// 该日计划到期题量（首日包含历史已逾期堆积题量）
    pub due_count: u32,
    /// 仅首日可能 > 0：其中属于今日之前已逾期的堆积题量
    pub overdue_count: u32,
    /// 仅首日有意义：当前时刻已到期、立即可复习的题量
    pub due_now_count: u32,
    pub is_exam_day: bool,
}

/// 历史单日学习与复习趋势点（用于「学习趋势」折线图）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DailyReviewTrendPoint {
    pub date: String,
    pub label: String,
    pub total_count: u32,
    pub new_count: u32,
    pub review_count: u32,
    pub pass_count: u32,
    pub accuracy_pct: Option<u32>,
}

/// 记忆阶段分布汇总（用于曲线页底部 4 阶段掌握度进度条）。
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MemoryStageDistribution {
    pub unseen: u32,
    pub short_term: u32,
    pub medium_term: u32,
    pub long_term: u32,
}

/// 艾宾浩斯记忆分析响应（`bank_id = None` 时为全部题库全局汇总，否则为指定单题库）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BankMemoryAnalytics {
    pub bank_id: Option<String>,
    pub total_questions: u32,
    pub learned_count: u32,
    pub mastered_count: u32,
    pub due_now_count: u32,
    pub due_today_count: u32,
    pub overdue_count: u32,
    pub current_retention_pct: Option<u32>,
    pub target_exam_date: Option<String>,
    pub days_until_exam: Option<i64>,
    pub forecast_14d: Vec<ReviewForecastPoint>,
    pub daily_trend_30d: Vec<DailyReviewTrendPoint>,
    pub forgetting_curve: Vec<ForgettingCurvePoint>,
    pub stage_distribution: MemoryStageDistribution,
    pub total_review_pairs: u32,
    pub interval_scale: f64,
    pub calibration: GlobalCalibrationStats,
}

pub fn memory_analytics<'a>(
    history: &StudyHistory<'_>,
    states: impl Iterator<Item = (&'a str, &'a QuestionStateView)>,
    total_questions: u32,
    scoped_bank_id: Option<String>,
    target_exam_date: Option<String>,
    days_until_exam: Option<i64>,
    now: Time,
) -> BankMemoryAnalytics {
    let today = now.with_timezone(&shanghai_offset()).date_naive();
    let mut forecast_14d: Vec<ReviewForecastPoint> = (0..14i64)
        .map(|offset| {
            let d = today + Duration::days(offset);
            let date_str = d.format("%Y-%m-%d").to_string();
            let is_exam_day = target_exam_date
                .as_deref()
                .map(str::trim)
                .map(|ex| ex == date_str)
                .unwrap_or(false);
            ReviewForecastPoint {
                date: date_str,
                label: d.format("%m-%d").to_string(),
                due_count: 0,
                overdue_count: 0,
                due_now_count: 0,
                is_exam_day,
            }
        })
        .collect();
    let mut stage_dist = MemoryStageDistribution::default();
    let mut state_rows_count = 0u32;
    let mut learned_count = 0u32;
    let mut due_now_count = 0u32;
    let mut due_today_count = 0u32;
    let mut overdue_count = 0u32;
    let mut learned_items: Vec<i64> = Vec::new();
    let mut current_retention_sum = 0.0_f64;
    let start_date = today - Duration::days(29);
    let mut trend_map: HashMap<NaiveDate, (u32, u32, u32, u32)> = HashMap::new();
    let mut event_counts = HashMap::<&str, u32>::new();
    for review in &history.reviews {
        if let Some(id) = review.event.question_id.as_deref() {
            *event_counts.entry(id).or_default() += 1;
        }
    }
    let mut partial_history = std::collections::HashSet::new();
    for (id, state) in states {
        let known = event_counts.get(id).copied().unwrap_or(0);
        if state.attempts_count > known {
            partial_history.insert(id);
            // 缺日志的旧备份只展示有日期依据的最后一次作答，不推测之前的学习日或校准样本。
            if known == 0 {
                if let Some(day) = state
                    .last_answered_at
                    .as_deref()
                    .and_then(timestamp)
                    .map(|t| t.date_naive())
                {
                    if (start_date..=today).contains(&day) {
                        let entry = trend_map.entry(day).or_default();
                        entry.0 += 1;
                        if state.attempts_count == 1 {
                            entry.1 += 1;
                        } else {
                            entry.2 += 1;
                        }
                        if matches!(state.last_result.as_deref(), Some("correct" | "memorized")) {
                            entry.3 += 1;
                        }
                    }
                }
            }
        }
        let attempts = state.attempts_count;
        let stage = state.srs_stage;
        let is_wrong = state.is_wrong;
        let last_answered_at = &state.last_answered_at;
        let interval_minutes = state.srs_interval_minutes;
        let due_at = &state.srs_due_at;
        state_rows_count = state_rows_count.saturating_add(1);

        if attempts == 0 {
            stage_dist.unseen = stage_dist.unseen.saturating_add(1);
        } else {
            learned_count = learned_count.saturating_add(1);
            learned_items.push(interval_minutes);

            let elapsed_now = last_answered_at
                .as_deref()
                .and_then(timestamp)
                .map(|ts| ((now - ts).num_seconds() as f64 / 60.0).max(0.0))
                .unwrap_or(0.0);
            current_retention_sum += estimate_item_retention(interval_minutes, elapsed_now);

            if stage >= 4 && !is_wrong {
                stage_dist.long_term = stage_dist.long_term.saturating_add(1);
            } else if (2..=3).contains(&stage) && !is_wrong {
                stage_dist.medium_term = stage_dist.medium_term.saturating_add(1);
            } else {
                stage_dist.short_term = stage_dist.short_term.saturating_add(1);
            }
        }

        let Some(due_date) = due_at.as_deref().and_then(review_date) else {
            continue;
        };
        let day_diff = (due_date - today).num_days();
        if day_diff <= 0 {
            due_today_count = due_today_count.saturating_add(1);
            due_now_count = due_now_count.saturating_add(1);
            forecast_14d[0].due_count = forecast_14d[0].due_count.saturating_add(1);
            forecast_14d[0].due_now_count = forecast_14d[0].due_now_count.saturating_add(1);
            if day_diff < 0 {
                overdue_count = overdue_count.saturating_add(1);
                forecast_14d[0].overdue_count = forecast_14d[0].overdue_count.saturating_add(1);
            }
        } else if let Some(point) = forecast_14d.get_mut(day_diff as usize) {
            point.due_count = point.due_count.saturating_add(1);
        }
    }
    // 尚未创建 qb_question_states 记录的题均计入「未学习」，保证 4 阶段总和等于 total_questions
    if total_questions > state_rows_count {
        stage_dist.unseen = stage_dist
            .unseen
            .saturating_add(total_questions - state_rows_count);
    }

    let mastered_count = stage_dist.medium_term.saturating_add(stage_dist.long_term);

    let current_retention_pct = if learned_count > 0 {
        Some(
            (current_retention_sum / learned_count as f64)
                .round()
                .clamp(0.0, 100.0) as u32,
        )
    } else {
        None
    };
    let mut review_pairs = Vec::new();
    for review in &history.reviews {
        if scoped_bank_id
            .as_ref()
            .is_some_and(|b| *b != review.event.bank_id)
        {
            continue;
        }
        let day = review.at.date_naive();
        let passed = review.result == PracticeResult::Correct;
        if let Some(last) = review.previous {
            let elapsed = (review.at - last).num_seconds() as f64 / 60.0;
            if independent_recall(last, review.at) {
                review_pairs.push((elapsed, recall_fraction(review.result)));
            }
            if last.date_naive() == day {
                continue;
            }
        }
        if (start_date..=today).contains(&day) {
            let entry = trend_map.entry(day).or_default();
            entry.0 += 1;
            if review.previous.is_none()
                && !review
                    .event
                    .question_id
                    .as_deref()
                    .is_some_and(|id| partial_history.contains(id))
            {
                entry.1 += 1;
            } else {
                entry.2 += 1;
            }
            if passed {
                entry.3 += 1;
            }
        }
    }
    let daily_trend_30d: Vec<DailyReviewTrendPoint> = (0..30i64)
        .map(|offset| {
            let d = start_date + Duration::days(offset);
            let (total_count, new_count, review_count, pass_count) =
                trend_map.get(&d).copied().unwrap_or((0, 0, 0, 0));
            let accuracy_pct = if total_count > 0 {
                Some(((pass_count as f64 / total_count as f64) * 100.0).round() as u32)
            } else {
                None
            };
            DailyReviewTrendPoint {
                date: d.format("%Y-%m-%d").to_string(),
                label: d.format("%m-%d").to_string(),
                total_count,
                new_count,
                review_count,
                pass_count,
                accuracy_pct,
            }
        })
        .collect();

    let (forgetting_curve, total_review_pairs) =
        build_forgetting_curve(&learned_items, &review_pairs);

    BankMemoryAnalytics {
        bank_id: scoped_bank_id,
        total_questions,
        learned_count,
        mastered_count,
        due_now_count,
        due_today_count,
        overdue_count,
        current_retention_pct,
        target_exam_date,
        days_until_exam,
        forecast_14d,
        daily_trend_30d,
        forgetting_curve,
        stage_distribution: stage_dist,
        total_review_pairs,
        interval_scale: history.calibration.interval_scale,
        calibration: history.calibration.clone(),
    }
}
