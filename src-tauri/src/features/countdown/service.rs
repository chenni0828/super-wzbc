use crate::features::countdown::models::{
    CountdownExamCandidate, CountdownItem, CountdownOverviewSummary, CountdownRepeatRule,
    CountdownUpsertInput,
};
use crate::features::countdown::repository;
use crate::shared::logger::log_info;
use crate::shared::storage::AppState;
use crate::shared::time::{now_iso_shanghai, now_shanghai_ms, today_shanghai};
use crate::shared::ApiResponse;
use chrono::{Datelike, Duration, NaiveDate};
use std::sync::atomic::{AtomicU64, Ordering};

const MAX_TITLE_CHARS: usize = 60;
const MAX_NOTE_CHARS: usize = 300;
const MAX_REF_CHARS: usize = 200;

static COUNTDOWN_ID_SEQ: AtomicU64 = AtomicU64::new(1);

fn generate_countdown_id() -> String {
    let ts = now_shanghai_ms().max(0) as u64;
    let seq = COUNTDOWN_ID_SEQ.fetch_add(1, Ordering::Relaxed);
    format!("cd_{:x}_{:04x}", ts, seq & 0xffff)
}

pub fn parse_iso_date(raw: &str) -> Option<NaiveDate> {
    let trimmed = raw.trim();
    if trimmed.len() != 10 {
        return None;
    }
    NaiveDate::parse_from_str(trimmed, "%Y-%m-%d").ok()
}

pub fn days_in_month(year: i32, month: u32) -> u32 {
    match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 => {
            if (year % 4 == 0 && year % 100 != 0) || year % 400 == 0 {
                29
            } else {
                28
            }
        }
        _ => 30,
    }
}

fn clamp_ymd(year: i32, month: u32, day: u32) -> NaiveDate {
    let clamped_day = day.min(days_in_month(year, month)).max(1);
    NaiveDate::from_ymd_opt(year, month, clamped_day)
        .expect("clamped calendar date must be valid")
}

fn add_months_clamped(origin: NaiveDate, delta_months: i32) -> NaiveDate {
    let total_months = origin.year() * 12 + (origin.month() as i32 - 1) + delta_months;
    let year = total_months.div_euclid(12);
    let month = (total_months.rem_euclid(12) + 1) as u32;
    clamp_ymd(year, month, origin.day())
}

/// 根据重复规则将原始目标日解析为相对 `today`（东八区自然日）的有效展示日：
/// - `none`: 始终保持原目标日（过去即正数/已过去）；
/// - `weekly`: 若已过，自动推进至 `>= today` 的最近同星期几；
/// - `monthly`: 若已过，自动推进至 `>= today` 的最近同日，小月自动钳制到月末并在大月恢复原日号；
/// - `yearly`: 若已过，自动推进至 `>= today` 的最近同月同日，2 月 29 日平年回落至 2 月 28 日、闰年恢复 29 日。
pub fn resolve_effective_date(
    target: NaiveDate,
    repeat: CountdownRepeatRule,
    today: NaiveDate,
) -> NaiveDate {
    if target >= today {
        return target;
    }

    match repeat {
        CountdownRepeatRule::None => target,
        CountdownRepeatRule::Weekly => {
            let elapsed = (today - target).num_days();
            let weeks = (elapsed + 6) / 7;
            target + Duration::days(weeks * 7)
        }
        CountdownRepeatRule::Monthly => {
            let mut delta =
                (today.year() - target.year()) * 12 + (today.month() as i32 - target.month() as i32);
            let mut candidate = add_months_clamped(target, delta);
            if candidate < today {
                delta += 1;
                candidate = add_months_clamped(target, delta);
            }
            candidate
        }
        CountdownRepeatRule::Yearly => {
            let mut year = today.year();
            let mut candidate = clamp_ymd(year, target.month(), target.day());
            if candidate < today {
                year += 1;
                candidate = clamp_ymd(year, target.month(), target.day());
            }
            candidate
        }
    }
}

pub fn build_overview_summary(
    items: &[CountdownItem],
    today: NaiveDate,
) -> CountdownOverviewSummary {
    if items.is_empty() {
        return CountdownOverviewSummary::default();
    }

    let mut evaluated: Vec<(&CountdownItem, NaiveDate, i64)> = Vec::with_capacity(items.len());
    let mut upcoming_count = 0u32;

    for item in items {
        let Some(parsed) = parse_iso_date(&item.target_date) else {
            continue;
        };
        let effective = resolve_effective_date(parsed, item.repeat_rule, today);
        let diff = (effective - today).num_days();
        if diff >= 0 {
            upcoming_count = upcoming_count.saturating_add(1);
        }
        evaluated.push((item, effective, diff));
    }

    let featured = evaluated
        .iter()
        .find(|(item, _, _)| item.is_pinned)
        .copied()
        .or_else(|| {
            evaluated
                .iter()
                .filter(|(_, _, diff)| *diff >= 0)
                .min_by(|(a, _, da), (b, _, db)| {
                    da.cmp(db)
                        .then_with(|| b.updated_at.cmp(&a.updated_at))
                        .then_with(|| a.id.cmp(&b.id))
                })
                .copied()
        })
        .or_else(|| {
            evaluated
                .iter()
                .max_by(|(a, _, da), (b, _, db)| {
                    da.cmp(db)
                        .then_with(|| a.updated_at.cmp(&b.updated_at))
                        .then_with(|| b.id.cmp(&a.id))
                })
                .copied()
        });

    match featured {
        Some((item, effective, diff)) => CountdownOverviewSummary {
            total_count: items.len() as u32,
            upcoming_count,
            featured_item: Some(item.clone()),
            featured_effective_date: Some(effective.format("%Y-%m-%d").to_string()),
            featured_days_diff: Some(diff),
        },
        None => CountdownOverviewSummary {
            total_count: items.len() as u32,
            upcoming_count: 0,
            featured_item: None,
            featured_effective_date: None,
            featured_days_diff: None,
        },
    }
}

pub async fn list_countdowns(state: &AppState) -> ApiResponse<Vec<CountdownItem>> {
    match repository::list_items(&state.db).await {
        Ok(items) => {
            if items.is_empty() {
                ApiResponse::empty(items, "尚未添加关键日子")
            } else {
                ApiResponse::ok(items, "已读取本地倒计时列表")
            }
        }
        Err(err) => ApiResponse::internal_error(err),
    }
}

pub async fn get_overview(state: &AppState) -> ApiResponse<CountdownOverviewSummary> {
    match repository::list_items(&state.db).await {
        Ok(items) => {
            let summary = build_overview_summary(&items, today_shanghai());
            if summary.total_count == 0 {
                ApiResponse::empty(summary, "尚未添加关键日子")
            } else {
                ApiResponse::ok(summary, "已读取倒计时概览")
            }
        }
        Err(err) => ApiResponse::internal_error(err),
    }
}

pub async fn list_exam_candidates(state: &AppState) -> ApiResponse<Vec<CountdownExamCandidate>> {
    match repository::list_upcoming_exam_candidates(&state.db).await {
        Ok(items) => ApiResponse::ok(items, "已读取可导入的教务考试列表"),
        Err(err) => ApiResponse::internal_error(err),
    }
}

pub async fn upsert_countdown(
    state: &AppState,
    input: CountdownUpsertInput,
) -> ApiResponse<CountdownItem> {
    let title = input.title.trim().to_string();
    if title.is_empty() {
        return ApiResponse::validation_error("请输入关键日子名称");
    }
    if title.chars().count() > MAX_TITLE_CHARS {
        return ApiResponse::validation_error(format!("名称不能超过 {} 个字", MAX_TITLE_CHARS));
    }

    let target_date = input.target_date.trim().to_string();
    let Some(parsed_target) = parse_iso_date(&target_date) else {
        return ApiResponse::validation_error("请选择有效的目标日期（YYYY-MM-DD）");
    };

    let start_date = input
        .start_date
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned);

    if let Some(ref raw_start) = start_date {
        let Some(parsed_start) = parse_iso_date(raw_start) else {
            return ApiResponse::validation_error("起始日期格式无效（应为 YYYY-MM-DD）");
        };
        if input.repeat_rule == CountdownRepeatRule::None && parsed_start > parsed_target {
            return ApiResponse::validation_error("起始日期不能晚于目标日期");
        }
    }

    let note = input
        .note
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned);
    if let Some(ref n) = note {
        if n.chars().count() > MAX_NOTE_CHARS {
            return ApiResponse::validation_error(format!(
                "备注不能超过 {} 个字",
                MAX_NOTE_CHARS
            ));
        }
    }

    let source_exam_ref = input
        .source_exam_ref
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| s.chars().take(MAX_REF_CHARS).collect::<String>());

    let is_update = input
        .id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .is_some();

    let id = input
        .id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
        .unwrap_or_else(generate_countdown_id);

    let now_iso = now_iso_shanghai();
    let item = CountdownItem {
        id,
        title,
        target_date: parsed_target.format("%Y-%m-%d").to_string(),
        category: input.category,
        repeat_rule: input.repeat_rule,
        start_date,
        include_start_day: input.include_start_day,
        is_pinned: input.is_pinned,
        note,
        source_exam_ref,
        created_at: now_iso.clone(),
        updated_at: now_iso,
    };

    match repository::upsert_item(&state.db, item).await {
        Ok(saved) => {
            log_info(
                "countdown",
                format!(
                    "{}倒计时 id={} category={} repeat={} pinned={}",
                    if is_update { "更新" } else { "新增" },
                    saved.id,
                    saved.category.as_str(),
                    saved.repeat_rule.as_str(),
                    saved.is_pinned
                ),
            );
            ApiResponse::ok(
                saved,
                if is_update {
                    "已更新关键日子"
                } else {
                    "已添加关键日子"
                },
            )
        }
        Err(err) => ApiResponse::internal_error(err),
    }
}

pub async fn toggle_pin(
    state: &AppState,
    id: String,
    is_pinned: bool,
) -> ApiResponse<CountdownItem> {
    let clean_id = id.trim().to_string();
    if clean_id.is_empty() {
        return ApiResponse::validation_error("倒计时标识不能为空");
    }

    match repository::toggle_pin(&state.db, clean_id, is_pinned, now_iso_shanghai()).await {
        Ok(Some(saved)) => ApiResponse::ok(
            saved,
            if is_pinned {
                "已置顶为焦点倒计时"
            } else {
                "已取消置顶"
            },
        ),
        Ok(None) => ApiResponse::validation_error("未找到对应的倒计时记录"),
        Err(err) => ApiResponse::internal_error(err),
    }
}

pub async fn delete_countdown(state: &AppState, id: String) -> ApiResponse<bool> {
    let clean_id = id.trim().to_string();
    if clean_id.is_empty() {
        return ApiResponse::validation_error("倒计时标识不能为空");
    }

    match repository::delete_item(&state.db, clean_id.clone()).await {
        Ok(true) => {
            log_info("countdown", format!("已删除倒计时 id={}", clean_id));
            ApiResponse::ok(true, "已删除关键日子")
        }
        Ok(false) => ApiResponse::validation_error("未找到对应的倒计时记录"),
        Err(err) => ApiResponse::internal_error(err),
    }
}
