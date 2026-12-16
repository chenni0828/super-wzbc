use crate::features::question_bank::models::RatingIntervalPreview;
use chrono::{DateTime, Duration, FixedOffset, NaiveDate};

/// 经典艾宾浩斯复习阶梯（天）：第 1~5 阶为 1d -> 2d -> 4d -> 7d -> 15d。
const EBBINGHAUS_DAYS: &[i64] = &[1, 2, 4, 7, 15];
const MIN_EASE: f64 = 1.3;
const MAX_EASE: f64 = 3.0;
const MAX_INTERVAL_DAYS: i64 = 180;
const MINUTES_PER_DAY: i64 = 1440;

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
    pub exam_capped: bool,
    pub interval_text: String,
}

/// 解析 `YYYY-MM-DD` 考试日期并计算距离 `now` 剩余天数（可为负，表示已过期）。
pub fn days_until_exam_date(target_exam_date: Option<&str>, now: DateTime<FixedOffset>) -> Option<i64> {
    let raw = target_exam_date?.trim();
    if raw.is_empty() {
        return None;
    }
    let date = NaiveDate::parse_from_str(raw, "%Y-%m-%d").ok()?;
    let today = now.date_naive();
    Some((date - today).num_days())
}

/// 根据记忆反馈（1=忘了、2=模糊、3=记住、4=简单）执行艾宾浩斯 × 改良 SM-2（带考前截断）调度。
pub fn schedule_review(
    current: SrsSnapshot,
    rating: u8,
    wrong_auto_resolve_streak: u32,
    target_exam_date: Option<&str>,
    now: DateTime<FixedOffset>,
) -> SrsOutcome {
    let streak_threshold = wrong_auto_resolve_streak.max(1);
    let safe_ease = if current.ease.is_finite() {
        current.ease.clamp(MIN_EASE, MAX_EASE)
    } else {
        2.5
    };
    let prev_days = (current.interval_minutes as f64 / MINUTES_PER_DAY as f64).max(1.0);

    let (next_stage, next_ease, mut interval_minutes, consecutive_correct, is_wrong) = match rating {
        // 1 · 忘了 / 答错：重置阶梯，10 分钟后短时巩固，自动加入错题本
        1 => (
            0,
            (safe_ease - 0.20).clamp(MIN_EASE, MAX_EASE),
            10i64,
            0u32,
            true,
        ),
        // 2 · 模糊：首次 12 小时，否则轻微拉长，保持错题标记不变且不累加消错连对
        2 => {
            let mins = if current.stage == 0 || current.interval_minutes < MINUTES_PER_DAY {
                12 * 60
            } else {
                let days = (prev_days * 1.2).round().max(1.0) as i64;
                days.min(MAX_INTERVAL_DAYS) * MINUTES_PER_DAY
            };
            (
                current.stage.max(1),
                (safe_ease - 0.12).clamp(MIN_EASE, MAX_EASE),
                mins,
                current.consecutive_correct,
                current.is_wrong,
            )
        }
        // 4 · 简单：跳过首阶直接 3 天起步，提升简易度，加速消错（连对 +2）
        4 => {
            let next_stage = current.stage.saturating_add(1).max(2);
            let next_ease = (safe_ease + 0.15).clamp(MIN_EASE, MAX_EASE);
            let days = if current.stage == 0 {
                3
            } else {
                let base_idx = (next_stage as usize).saturating_sub(1);
                let step_days = if base_idx < EBBINGHAUS_DAYS.len() {
                    EBBINGHAUS_DAYS[base_idx]
                } else {
                    (prev_days * next_ease).round() as i64
                };
                ((step_days as f64 * 1.3).round() as i64).clamp(3, MAX_INTERVAL_DAYS)
            };
            let next_streak = current.consecutive_correct.saturating_add(2);
            let next_wrong = if current.is_wrong && next_streak >= streak_threshold {
                false
            } else {
                current.is_wrong
            };
            (
                next_stage,
                next_ease,
                days * MINUTES_PER_DAY,
                next_streak,
                next_wrong,
            )
        }
        // 3 · 记住 / 客观题答对默认：前 5 阶遵循经典艾宾浩斯 1/2/4/7/15 天，后续按 ease 递推
        _ => {
            let next_stage = current.stage.saturating_add(1);
            let days = if (next_stage as usize) <= EBBINGHAUS_DAYS.len() {
                EBBINGHAUS_DAYS[(next_stage as usize) - 1]
            } else {
                (prev_days * safe_ease).round().clamp(15.0, MAX_INTERVAL_DAYS as f64) as i64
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

    // 考前自适应截断：若距关联考试 1..=30 天且计划间隔 > max(1, days_left / 2) 天，强制压缩
    let mut exam_capped = false;
    if rating >= 2 && interval_minutes > MINUTES_PER_DAY {
        if let Some(days_left) = days_until_exam_date(target_exam_date, now) {
            if (1..=30).contains(&days_left) {
                let cap_days = (days_left / 2).max(1);
                let cap_minutes = cap_days * MINUTES_PER_DAY;
                if interval_minutes > cap_minutes {
                    interval_minutes = cap_minutes;
                    exam_capped = true;
                }
            }
        }
    }

    let due_dt = now + Duration::minutes(interval_minutes);
    let due_at_iso = due_dt.format("%Y-%m-%dT%H:%M:%S+08:00").to_string();
    let interval_text = format_interval_minutes(interval_minutes, exam_capped);

    SrsOutcome {
        next_stage,
        next_ease: (next_ease * 100.0).round() / 100.0,
        interval_minutes,
        due_at_iso,
        consecutive_correct,
        is_wrong,
        exam_capped,
        interval_text,
    }
}

/// 为当前题目生成 4 档反馈的下次间隔预览文案，便于前端按钮直接标注时间。
pub fn preview_rating_intervals(
    current: SrsSnapshot,
    wrong_auto_resolve_streak: u32,
    target_exam_date: Option<&str>,
    now: DateTime<FixedOffset>,
) -> Vec<RatingIntervalPreview> {
    let specs: &[(u8, &str)] = &[(1, "忘了"), (2, "模糊"), (3, "记住"), (4, "简单")];
    specs
        .iter()
        .map(|&(rating, label)| {
            let outcome = schedule_review(
                current,
                rating,
                wrong_auto_resolve_streak,
                target_exam_date,
                now,
            );
            RatingIntervalPreview {
                rating,
                label: label.to_string(),
                interval_text: outcome.interval_text,
            }
        })
        .collect()
}

pub fn format_interval_minutes(minutes: i64, exam_capped: bool) -> String {
    let base = if minutes < 60 {
        format!("{} 分钟后", minutes.max(1))
    } else if minutes < MINUTES_PER_DAY {
        let hours = (minutes as f64 / 60.0).round() as i64;
        format!("{} 小时后", hours.max(1))
    } else {
        let days = (minutes as f64 / MINUTES_PER_DAY as f64).round() as i64;
        format!("{} 天后", days.max(1))
    };
    if exam_capped {
        format!("{}（考前冲刺压缩）", base)
    } else {
        base
    }
}
