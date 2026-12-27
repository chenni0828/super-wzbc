use crate::model::{
    ForgettingCurvePoint, GlobalCalibrationStats, PracticeResult, QuestionStateView, WrongReason,
};
use chrono::{DateTime, Duration, FixedOffset, NaiveDate};

/// 北京时间固定偏移（UTC+08:00，避免浏览器/WASM/不同系统时区漂移）。
pub fn shanghai_offset() -> FixedOffset {
    FixedOffset::east_opt(8 * 3600).expect("valid UTC+8 offset")
}

/// 独立答对后的基础间隔。弱回忆另设次日巩固，首轮正确从 2 天起步。
const EBBINGHAUS_DAYS: &[i64] = &[2, 4, 7, 15, 30];
const MIN_EASE: f64 = 1.3;
const MAX_EASE: f64 = 3.0;
const MAX_INTERVAL_DAYS: i64 = 180;
const MINUTES_PER_DAY: i64 = 1440;
const MIN_CALIBRATION_SCALE: f64 = 0.70;
const MAX_CALIBRATION_SCALE: f64 = 1.35;
const MIN_CALIBRATION_SAMPLES: usize = 5;
const CALIBRATION_PRIOR_SIGMA: f64 = 0.18;
const CALIBRATION_HALF_LIFE_DAYS: f64 = 45.0;
const CALIBRATION_FULL_CONFIDENCE_WEIGHT: f64 = 35.0;

/// 以 1% 为格点累积后验，峰值邻域插值到千分位。按事件时间推进，重放时
/// 后来的学习记录不能倒过来影响更早的排期。每条样本只加入、过期各一次。
const SCALE_STEPS: usize = 66;
const WINDOW_SECONDS: i64 = 90 * 86_400;

pub(crate) struct RecallModel {
    scores: [f64; SCALE_STEPS],
    weight: f64,
    correct: f64,
    last_time: i64,
    samples: std::collections::VecDeque<(i64, f64, f64)>,
}

impl Default for RecallModel {
    fn default() -> Self {
        Self {
            scores: [0.0; SCALE_STEPS],
            weight: 0.0,
            correct: 0.0,
            last_time: 0,
            samples: Default::default(),
        }
    }
}

fn time_weight(seconds: i64) -> f64 {
    0.5_f64.powf(seconds.max(0) as f64 / (86_400.0 * CALIBRATION_HALF_LIFE_DAYS))
}

fn scale_at(i: usize) -> f64 {
    MIN_CALIBRATION_SCALE + (i as f64) / 100.0
}

impl RecallModel {
    fn contribute(&mut self, relative_delay: f64, outcome: f64, weight: f64) {
        self.weight += weight;
        self.correct += weight * outcome;
        for (i, ll) in self.scores.iter_mut().enumerate() {
            let pred = 0.8_f64
                .powf(relative_delay / scale_at(i))
                .clamp(1e-4, 1.0 - 1e-4);
            *ll += weight * (outcome * pred.ln() + (1.0 - outcome) * (1.0 - pred).ln());
        }
    }

    pub fn advance(&mut self, time: i64) {
        if !self.samples.is_empty() && time > self.last_time {
            let decay = time_weight(time - self.last_time);
            self.weight *= decay;
            self.correct *= decay;
            for score in &mut self.scores {
                *score *= decay;
            }
            while self
                .samples
                .front()
                .is_some_and(|(at, _, _)| time - at > WINDOW_SECONDS)
            {
                let (at, relative_delay, outcome) = self.samples.pop_front().unwrap();
                self.contribute(relative_delay, outcome, -time_weight(time - at));
            }
        }
        self.last_time = time;
    }

    pub fn observe(&mut self, relative_delay: f64, outcome: f64) {
        self.samples
            .push_back((self.last_time, relative_delay, outcome));
        self.contribute(relative_delay, outcome, 1.0);
    }

    pub fn stats(&self) -> GlobalCalibrationStats {
        let active = self.samples.len() >= MIN_CALIBRATION_SAMPLES;
        let mut scale = 1.0;
        if active {
            let posterior = |i| {
                self.scores[i] - scale_at(i).ln().powi(2) / (2.0 * CALIBRATION_PRIOR_SIGMA.powi(2))
            };
            let mut best = 0;
            let mut maximum = posterior(0);
            for i in 1..SCALE_STEPS {
                let score = posterior(i);
                if score > maximum {
                    best = i;
                    maximum = score;
                }
            }
            scale = scale_at(best);
            if best > 0 && best + 1 < SCALE_STEPS {
                let (left, center, right) =
                    (posterior(best - 1), posterior(best), posterior(best + 1));
                let curvature = left - 2.0 * center + right;
                if curvature < 0.0 {
                    scale += 0.005 * (left - right) / curvature;
                }
            }
        }
        GlobalCalibrationStats {
            interval_scale: (scale.clamp(MIN_CALIBRATION_SCALE, MAX_CALIBRATION_SCALE) * 1000.0)
                .round()
                / 1000.0,
            sample_count: self.samples.len() as u32,
            observed_recall_pct: (!self.samples.is_empty() && self.weight > 0.0).then(|| {
                (100.0 * self.correct / self.weight)
                    .round()
                    .clamp(0.0, 100.0) as u32
            }),
            confidence_pct: (100.0 * self.weight / CALIBRATION_FULL_CONFIDENCE_WEIGHT)
                .round()
                .clamp(0.0, 100.0) as u32,
            active,
        }
    }
}

/// 推演给定 SRS 阶段对应的标准基线稳定度（分钟）。
pub fn baseline_stage_minutes(stage: u32) -> f64 {
    let days = if stage == 0 {
        1.0
    } else if (stage as usize) <= EBBINGHAUS_DAYS.len() {
        EBBINGHAUS_DAYS[(stage as usize) - 1] as f64
    } else {
        let extra = (stage - EBBINGHAUS_DAYS.len() as u32).min(6) as i32;
        (30.0 * 2.5_f64.powi(extra)).min(MAX_INTERVAL_DAYS as f64)
    };
    days * MINUTES_PER_DAY as f64
}

/// 统一本地作答、模拟考和跨端重放的题目状态变化。判分统计与记忆把握度分开。
pub fn apply_review(
    state: &mut QuestionStateView,
    result: PracticeResult,
    rating: u8,
    mode: Option<&str>,
    streak_threshold: u32,
    exam: Option<&str>,
    now: DateTime<FixedOffset>,
    scale: f64,
) {
    let rating = effective_rating(result, rating);
    let minutes_since = state
        .last_answered_at
        .as_deref()
        .and_then(|s| DateTime::parse_from_rfc3339(s).ok())
        .map(|prev| (now - prev).num_minutes());
    let mut next = schedule_review_with_recall(
        SrsSnapshot {
            stage: state.srs_stage,
            ease: state.srs_ease,
            interval_minutes: state.srs_interval_minutes,
            consecutive_correct: state.consecutive_correct,
            is_wrong: state.is_wrong,
        },
        rating,
        streak_threshold,
        exam,
        now,
        scale,
    );
    // 短时间内刷过同一题不能跳过一个长期阶段，也不推迟已安排的巩固。
    if rating == 3
        && minutes_since.is_some_and(|mins| (0..720).contains(&mins))
        && state.attempts_count > 0
        && state
            .srs_due_at
            .as_deref()
            .and_then(review_date)
            .is_some_and(|date| date > now.with_timezone(&shanghai_offset()).date_naive())
    {
        next.next_stage = state.srs_stage;
        next.interval_minutes = state.srs_interval_minutes;
        next.due_at_iso = state.srs_due_at.clone().unwrap_or(next.due_at_iso);
    }
    state.attempts_count = state.attempts_count.saturating_add(1);
    state.correct_count = state
        .correct_count
        .saturating_add((result == PracticeResult::Correct) as u32);
    state.wrong_count = state
        .wrong_count
        .saturating_add((result == PracticeResult::Wrong) as u32);
    state.last_result = Some(
        if result == PracticeResult::Correct && mode == Some("memorize") {
            "memorized".into()
        } else {
            result.as_db_str().into()
        },
    );
    state.last_answered_at = Some(
        now.with_timezone(&shanghai_offset())
            .to_rfc3339_opts(chrono::SecondsFormat::Millis, false),
    );
    state.srs_stage = next.next_stage;
    state.srs_ease = next.next_ease;
    state.srs_interval_minutes = next.interval_minutes;
    state.srs_due_at = Some(next.due_at_iso);
    state.is_due = false;
    state.consecutive_correct = next.consecutive_correct;
    state.is_wrong = next.is_wrong;
    state.wrong_reason = match result {
        PracticeResult::Unknown => Some(WrongReason::Unknown),
        PracticeResult::Wrong => Some(WrongReason::Wrong),
        _ if next.is_wrong => state.wrong_reason.or(Some(WrongReason::Wrong)),
        _ => None,
    };
}

pub fn effective_rating(result: PracticeResult, rating: u8) -> u8 {
    match result {
        PracticeResult::Wrong | PracticeResult::Unknown => 1,
        PracticeResult::Partial => 2,
        PracticeResult::Correct => rating.clamp(1, 3),
    }
}

#[derive(Debug, Clone, Copy)]
pub struct SrsSnapshot {
    pub stage: u32,
    pub ease: f64,
    pub interval_minutes: i64,
    pub consecutive_correct: u32,
    pub is_wrong: bool,
}

#[derive(Debug, Clone)]
pub struct SrsOutcome {
    pub next_stage: u32,
    pub next_ease: f64,
    pub interval_minutes: i64,
    pub due_at_iso: String,
    pub consecutive_correct: u32,
    pub is_wrong: bool,
}

pub fn days_until_exam_date(
    target_exam_date: Option<&str>,
    now: DateTime<FixedOffset>,
) -> Option<i64> {
    let raw = target_exam_date?.trim();
    if raw.is_empty() {
        return None;
    }
    let date = NaiveDate::parse_from_str(raw, "%Y-%m-%d").ok()?;
    let today = now.with_timezone(&shanghai_offset()).date_naive();
    Some((date - today).num_days())
}

pub fn review_day_cutoff(now: DateTime<FixedOffset>) -> String {
    let tomorrow = now.with_timezone(&shanghai_offset()).date_naive() + Duration::days(1);
    format!("{}T00:00:00+08:00", tomorrow.format("%Y-%m-%d"))
}

pub fn review_date(raw: &str) -> Option<NaiveDate> {
    let value = raw.trim();
    DateTime::parse_from_rfc3339(value)
        .ok()
        .map(|time| time.with_timezone(&shanghai_offset()).date_naive())
        .or_else(|| NaiveDate::parse_from_str(value.get(..10)?, "%Y-%m-%d").ok())
}

pub fn schedule_review(
    current: SrsSnapshot,
    rating: u8,
    wrong_auto_resolve_streak: u32,
    target_exam_date: Option<&str>,
    now: DateTime<FixedOffset>,
) -> SrsOutcome {
    schedule_review_with_recall(
        current,
        rating,
        wrong_auto_resolve_streak,
        target_exam_date,
        now,
        1.0,
    )
}

pub fn schedule_review_with_recall(
    current: SrsSnapshot,
    rating: u8,
    wrong_auto_resolve_streak: u32,
    target_exam_date: Option<&str>,
    now: DateTime<FixedOffset>,
    recall_scale: f64,
) -> SrsOutcome {
    let streak_threshold = wrong_auto_resolve_streak.max(1);
    let safe_ease = if current.ease.is_finite() {
        current.ease.clamp(MIN_EASE, MAX_EASE)
    } else {
        2.5
    };
    let (next_stage, next_ease, consecutive_correct, is_wrong) = match rating {
        1 => (0, (safe_ease - 0.20).max(MIN_EASE), 0, true),
        2 => (
            0,
            (safe_ease - 0.12).max(MIN_EASE),
            current.consecutive_correct,
            current.is_wrong,
        ),
        _ => {
            let streak = current.consecutive_correct.saturating_add(1);
            (
                current.stage.saturating_add(1),
                safe_ease,
                streak,
                current.is_wrong && streak < streak_threshold,
            )
        }
    };

    // 直接从未缩放的单题基准计算，避免把上次已个性化的间隔反复乘以个人倍率。
    let scale = if recall_scale.is_finite() {
        recall_scale.clamp(MIN_CALIBRATION_SCALE, MAX_CALIBRATION_SCALE)
    } else {
        1.0
    };
    let mut interval_minutes = if rating < 3 {
        MINUTES_PER_DAY
    } else {
        (baseline_stage_minutes(next_stage) * (safe_ease / 2.5) * scale)
            .round()
            .clamp(
                MINUTES_PER_DAY as f64,
                (MAX_INTERVAL_DAYS * MINUTES_PER_DAY) as f64,
            ) as i64
    };
    let mut days = ((interval_minutes as f64 / MINUTES_PER_DAY as f64).round() as i64).max(1);
    if rating == 3 && current.interval_minutes == 0 && !current.is_wrong {
        days = days.max(2);
    }
    if let Some(left @ 1..=30) = days_until_exam_date(target_exam_date, now) {
        let cap = (left / 2).max(1);
        days = days.min(cap);
        interval_minutes = interval_minutes.min(cap * MINUTES_PER_DAY);
    }
    let today = now.with_timezone(&shanghai_offset()).date_naive();
    let due_date = today + Duration::days(days);
    let due_at_iso = format!("{}T00:00:00+08:00", due_date.format("%Y-%m-%d"));

    SrsOutcome {
        next_stage,
        next_ease: (next_ease * 100.0).round() / 100.0,
        interval_minutes,
        due_at_iso,
        consecutive_correct,
        is_wrong,
    }
}

const FORGETTING_CURVE_NODES: &[(&str, &str, i64, f64)] = &[
    ("10m", "10分", 10, 65.0),
    ("12h", "12时", 12 * 60, 36.0),
    ("1d", "1天", MINUTES_PER_DAY, 33.7),
    ("2d", "2天", 2 * MINUTES_PER_DAY, 27.8),
    ("4d", "4天", 4 * MINUTES_PER_DAY, 25.4),
    ("7d", "7天", 7 * MINUTES_PER_DAY, 23.0),
    ("15d", "15天", 15 * MINUTES_PER_DAY, 21.1),
    ("30d", "30天", 30 * MINUTES_PER_DAY, 18.5),
];

pub fn forgetting_bucket_index(elapsed_minutes: f64) -> Option<usize> {
    if !elapsed_minutes.is_finite() || elapsed_minutes < 1.0 {
        return None;
    }
    if elapsed_minutes < 120.0 {
        Some(0)
    } else if elapsed_minutes < 18.0 * 60.0 {
        Some(1)
    } else if elapsed_minutes < 36.0 * 60.0 {
        Some(2)
    } else if elapsed_minutes < 3.0 * MINUTES_PER_DAY as f64 {
        Some(3)
    } else if elapsed_minutes < 5.5 * MINUTES_PER_DAY as f64 {
        Some(4)
    } else if elapsed_minutes < 11.0 * MINUTES_PER_DAY as f64 {
        Some(5)
    } else if elapsed_minutes < 22.0 * MINUTES_PER_DAY as f64 {
        Some(6)
    } else {
        Some(7)
    }
}

/// 间隔已经包含难度、个人倍率和考期约束，图表直接使用最终稳定度。
pub fn estimate_item_retention(interval_minutes: i64, elapsed_minutes: f64) -> f64 {
    if !elapsed_minutes.is_finite() || elapsed_minutes <= 0.0 {
        return 100.0;
    }
    let stability = interval_minutes.max(10) as f64;
    let retention = 100.0 * 0.8_f64.powf(elapsed_minutes / stability);
    retention.clamp(0.0, 100.0)
}

pub fn build_forgetting_curve(
    learned_items: &[i64],
    review_pairs: &[(f64, f64)],
) -> (Vec<ForgettingCurvePoint>, u32) {
    let mut bucket_total = [0u32; 8];
    let mut bucket_pass = [0.0; 8];
    let mut total_pairs = 0u32;

    for &(elapsed_minutes, recall) in review_pairs {
        if let Some(idx) = forgetting_bucket_index(elapsed_minutes) {
            bucket_total[idx] = bucket_total[idx].saturating_add(1);
            bucket_pass[idx] += recall;
            total_pairs = total_pairs.saturating_add(1);
        }
    }

    let points = FORGETTING_CURVE_NODES
        .iter()
        .enumerate()
        .map(
            |(idx, &(key, label, interval_minutes, standard_retention))| {
                let estimated_retention = if learned_items.is_empty() {
                    None
                } else {
                    let sum: f64 = learned_items
                        .iter()
                        .map(|&itv| estimate_item_retention(itv, interval_minutes as f64))
                        .sum();
                    let avg = sum / learned_items.len() as f64;
                    Some((avg * 10.0).round() / 10.0)
                };

                let sample_count = bucket_total[idx];
                let observed_recall = if sample_count > 0 {
                    let pct = (bucket_pass[idx] / sample_count as f64) * 100.0;
                    Some((pct * 10.0).round() / 10.0)
                } else {
                    None
                };

                ForgettingCurvePoint {
                    key: key.to_string(),
                    label: label.to_string(),
                    interval_minutes,
                    standard_retention,
                    estimated_retention,
                    observed_recall,
                    sample_count,
                }
            },
        )
        .collect();

    (points, total_pairs)
}
