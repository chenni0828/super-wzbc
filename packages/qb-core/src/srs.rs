use crate::model::{ForgettingCurvePoint, GlobalCalibrationStats};
use chrono::{DateTime, Duration, FixedOffset, NaiveDate};

/// 北京时间固定偏移（UTC+08:00，避免浏览器/WASM/不同系统时区漂移）。
pub fn shanghai_offset() -> FixedOffset {
    FixedOffset::east_opt(8 * 3600).expect("valid UTC+8 offset")
}

/// 经典艾宾浩斯复习阶梯（天）：第 1~5 阶为 1d -> 2d -> 4d -> 7d -> 15d。
const EBBINGHAUS_DAYS: &[i64] = &[1, 2, 4, 7, 15];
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

#[derive(Debug, Clone, Copy)]
pub struct CalibrationSample {
    pub elapsed_minutes: f64,
    pub expected_stability_minutes: f64,
    /// 回忆得分：记住/答对 = 1.0，模糊 = 0.5，忘了/答错/不会 = 0.0。
    pub outcome: f64,
    pub age_days: f64,
}

/// 推演给定 SRS 阶段对应的标准基线稳定度（分钟）。
pub fn baseline_stage_minutes(stage: u32) -> f64 {
    let days = if stage == 0 {
        1.0
    } else if (stage as usize) <= EBBINGHAUS_DAYS.len() {
        EBBINGHAUS_DAYS[(stage as usize) - 1] as f64
    } else {
        let extra = (stage - EBBINGHAUS_DAYS.len() as u32).min(6) as i32;
        (15.0 * 2.5_f64.powi(extra)).min(MAX_INTERVAL_DAYS as f64)
    };
    days * MINUTES_PER_DAY as f64
}

/// 基于全部题库的延迟回忆样本执行贝叶斯 MAP 个性化校准，估算全局记忆稳定度倍率。
pub fn calibrate_global_recall_scale(samples: &[CalibrationSample]) -> GlobalCalibrationStats {
    let mut valid_count = 0u32;
    let mut total_weight = 0.0_f64;
    let mut weighted_recall = 0.0_f64;
    let mut weighted_samples: Vec<(f64, f64, f64, f64)> = Vec::with_capacity(samples.len());

    for s in samples {
        if !s.elapsed_minutes.is_finite()
            || !s.expected_stability_minutes.is_finite()
            || !s.outcome.is_finite()
            || s.elapsed_minutes <= 0.0
            || s.expected_stability_minutes <= 0.0
        {
            continue;
        }
        let age = if s.age_days.is_finite() {
            s.age_days.max(0.0)
        } else {
            0.0
        };
        let weight = 0.5_f64.powf(age / CALIBRATION_HALF_LIFE_DAYS);
        let outcome = s.outcome.clamp(0.0, 1.0);
        valid_count = valid_count.saturating_add(1);
        total_weight += weight;
        weighted_recall += weight * outcome;
        weighted_samples.push((
            s.elapsed_minutes,
            s.expected_stability_minutes,
            outcome,
            weight,
        ));
    }

    let observed_recall_pct = if total_weight > 0.0 {
        Some(((weighted_recall / total_weight) * 100.0).round().clamp(0.0, 100.0) as u32)
    } else {
        None
    };
    let confidence_pct = ((total_weight / CALIBRATION_FULL_CONFIDENCE_WEIGHT).min(1.0) * 100.0)
        .round()
        .clamp(0.0, 100.0) as u32;

    if (valid_count as usize) < MIN_CALIBRATION_SAMPLES {
        return GlobalCalibrationStats {
            interval_scale: 1.0,
            sample_count: valid_count,
            observed_recall_pct,
            confidence_pct,
            active: false,
        };
    }

    let prior_coeff = 1.0 / (2.0 * CALIBRATION_PRIOR_SIGMA * CALIBRATION_PRIOR_SIGMA);
    let objective = |alpha: f64| -> f64 {
        let mut ll = -alpha.ln().powi(2) * prior_coeff;
        for &(elapsed, stability, outcome, weight) in &weighted_samples {
            let pred = 0.8_f64
                .powf(elapsed / (stability * alpha))
                .clamp(1e-4, 1.0 - 1e-4);
            ll += weight * (outcome * pred.ln() + (1.0 - outcome) * (1.0 - pred).ln());
        }
        ll
    };

    let steps = 65usize;
    let step_size = (MAX_CALIBRATION_SCALE - MIN_CALIBRATION_SCALE) / steps as f64;
    let mut best_alpha = 1.0;
    let mut best_val = objective(1.0);
    for idx in 0..=steps {
        let cand = MIN_CALIBRATION_SCALE + idx as f64 * step_size;
        let val = objective(cand);
        if val > best_val {
            best_val = val;
            best_alpha = cand;
        }
    }

    let mut left = (best_alpha - step_size).max(MIN_CALIBRATION_SCALE);
    let mut right = (best_alpha + step_size).min(MAX_CALIBRATION_SCALE);
    let phi = 0.618_033_988_749_894_9_f64;
    let mut c = right - phi * (right - left);
    let mut d = left + phi * (right - left);
    let mut fc = objective(c);
    let mut fd = objective(d);
    for _ in 0..24 {
        if fc >= fd {
            right = d;
            d = c;
            fd = fc;
            c = right - phi * (right - left);
            fc = objective(c);
        } else {
            left = c;
            c = d;
            fc = fd;
            d = left + phi * (right - left);
            fd = objective(d);
        }
    }

    let optimal = ((left + right) * 0.5).clamp(MIN_CALIBRATION_SCALE, MAX_CALIBRATION_SCALE);
    let rounded = (optimal * 1000.0).round() / 1000.0;
    GlobalCalibrationStats {
        interval_scale: rounded,
        sample_count: valid_count,
        observed_recall_pct,
        confidence_pct,
        active: true,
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
    let prev_days = (current.interval_minutes as f64 / MINUTES_PER_DAY as f64).max(1.0);

    let (next_stage, next_ease, mut interval_minutes, consecutive_correct, is_wrong) = match rating
    {
        1 => (
            0,
            (safe_ease - 0.20).clamp(MIN_EASE, MAX_EASE),
            MINUTES_PER_DAY,
            0u32,
            true,
        ),
        2 => (
            current.stage.max(1),
            (safe_ease - 0.12).clamp(MIN_EASE, MAX_EASE),
            MINUTES_PER_DAY,
            current.consecutive_correct,
            current.is_wrong,
        ),
        _ => {
            let next_stage = current.stage.saturating_add(1);
            let days = if (next_stage as usize) <= EBBINGHAUS_DAYS.len() {
                EBBINGHAUS_DAYS[(next_stage as usize) - 1]
            } else {
                (prev_days * safe_ease)
                    .round()
                    .clamp(15.0, MAX_INTERVAL_DAYS as f64) as i64
            };
            let next_streak = current.consecutive_correct.saturating_add(1);
            let next_wrong = if current.is_wrong && next_streak >= streak_threshold {
                false
            } else {
                current.is_wrong
            };
            (
                next_stage,
                safe_ease,
                days * MINUTES_PER_DAY,
                next_streak,
                next_wrong,
            )
        }
    };

    if interval_minutes > MINUTES_PER_DAY && recall_scale != 1.0 {
        let days = (interval_minutes as f64 / MINUTES_PER_DAY as f64 * recall_scale).round() as i64;
        interval_minutes = days.clamp(1, MAX_INTERVAL_DAYS) * MINUTES_PER_DAY;
    }

    if rating >= 2 && interval_minutes > MINUTES_PER_DAY {
        if let Some(days_left) = days_until_exam_date(target_exam_date, now) {
            if (1..=30).contains(&days_left) {
                let cap_days = (days_left / 2).max(1);
                let cap_minutes = cap_days * MINUTES_PER_DAY;
                if interval_minutes > cap_minutes {
                    interval_minutes = cap_minutes;
                }
            }
        }
    }

    let today = now.with_timezone(&shanghai_offset()).date_naive();
    let due_date = today + Duration::days(interval_minutes / MINUTES_PER_DAY);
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

pub fn estimate_item_retention(
    interval_minutes: i64,
    ease: f64,
    elapsed_minutes: f64,
    recall_scale: f64,
) -> f64 {
    if !elapsed_minutes.is_finite() || elapsed_minutes <= 0.0 {
        return 100.0;
    }
    let safe_ease = if ease.is_finite() {
        ease.clamp(MIN_EASE, MAX_EASE)
    } else {
        2.5
    };
    let base_interval = interval_minutes.max(10) as f64;
    let stability = (base_interval * (safe_ease / 2.5_f64).powf(0.35) * recall_scale).max(1.0);
    let retention = 100.0 * 0.8_f64.powf(elapsed_minutes / stability);
    retention.clamp(0.0, 100.0)
}

pub fn build_forgetting_curve(
    learned_items: &[(i64, f64)],
    review_pairs: &[(f64, bool)],
    recall_scale: f64,
) -> (Vec<ForgettingCurvePoint>, u32) {
    let mut bucket_total = [0u32; 8];
    let mut bucket_pass = [0u32; 8];
    let mut total_pairs = 0u32;

    for &(elapsed_minutes, passed) in review_pairs {
        if let Some(idx) = forgetting_bucket_index(elapsed_minutes) {
            bucket_total[idx] = bucket_total[idx].saturating_add(1);
            if passed {
                bucket_pass[idx] = bucket_pass[idx].saturating_add(1);
            }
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
                        .map(|&(itv, ease)| {
                            estimate_item_retention(
                                itv,
                                ease,
                                interval_minutes as f64,
                                recall_scale,
                            )
                        })
                        .sum();
                    let avg = sum / learned_items.len() as f64;
                    Some((avg * 10.0).round() / 10.0)
                };

                let sample_count = bucket_total[idx];
                let observed_recall = if sample_count > 0 {
                    let pct = (bucket_pass[idx] as f64 / sample_count as f64) * 100.0;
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
