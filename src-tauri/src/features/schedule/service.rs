use crate::features::account::models::AccountConnectionStatus;
use crate::features::account::service as account_service;
use crate::features::schedule::models::{
    CourseItem, CourseMutationInput, ScheduleSettings, ScheduleSnapshot, ScheduleSyncInput,
    UnscheduledCourseItem,
};
use crate::features::schedule::parser::{
    compute_current_week, infer_term_by_date, parse_default_term_from_html,
    parse_jwxt_schedule_json, ParsedJwxtSchedule,
};
use crate::features::schedule::repository as repo;
use crate::shared::storage::AppState;
use crate::shared::time::today_shanghai;
use crate::shared::ApiResponse;
use serde::{Deserialize, Serialize};
use std::collections::HashSet;

pub fn jwxt_schedule_index_url() -> String {
    crate::shared::school::active_school_manifest().jwxt_schedule_index_url()
}

pub fn jwxt_schedule_data_url() -> String {
    crate::shared::school::active_school_manifest().jwxt_schedule_query_url()
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ScheduleJwxtCache {
    pub status: Option<String>,
    pub academic_year: Option<String>,
    pub term_code: Option<String>,
    pub semester_label: Option<String>,
    pub courses: Vec<CourseItem>,
    pub unscheduled_courses: Vec<UnscheduledCourseItem>,
    pub last_synced_at: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ScheduleLocalEdits {
    pub custom_courses: Vec<CourseItem>,
    pub hidden_course_ids: Vec<String>,
}

pub fn default_settings() -> ScheduleSettings {
    ScheduleSettings {
        academic_year: None,
        term_code: None,
        semester_label: None,
        semester_start_date: None,
        total_weeks: 18,
        current_week_override: None,
        show_weekend: true,
        show_non_current_week: false,
        morning_sections: 4,
        afternoon_sections: 4,
        evening_sections: 4,
        week_start_day: 1,
        uniform_period_duration: false,
        period_duration_minutes: 45,
        period_times: Vec::new(),
    }
}

fn parse_hhmm_minutes(raw: &str) -> Option<u16> {
    let trimmed = raw.trim();
    let (h_str, m_str) = trimmed.split_once(':')?;
    if h_str.len() != 2 || m_str.len() != 2 {
        return None;
    }
    let h: u16 = h_str.parse().ok()?;
    let m: u16 = m_str.parse().ok()?;
    if h <= 23 && m <= 59 {
        Some(h * 60 + m)
    } else {
        None
    }
}

pub async fn get_settings(state: &AppState) -> ApiResponse<ScheduleSettings> {
    match repo::load_settings(&state.db).await {
        Ok(Some(settings)) => ApiResponse::ok(settings, "已加载学期时间轴配置"),
        Ok(None) => ApiResponse::empty(default_settings(), "尚未初始化当前学期时间轴参数"),
        Err(err) => ApiResponse::internal_error(err),
    }
}

pub async fn save_settings(
    state: &AppState,
    mut settings: ScheduleSettings,
) -> ApiResponse<ScheduleSettings> {
    settings.academic_year = settings.academic_year.and_then(trim_non_empty);
    settings.term_code = settings.term_code.and_then(trim_non_empty);
    if !valid_term(
        settings.academic_year.as_deref().unwrap_or("2000"),
        settings.term_code.as_deref().unwrap_or("3"),
    ) {
        return ApiResponse::validation_error("学年需为四位起始年，学期需为 3、12 或 16");
    }
    if !(1..=30).contains(&settings.total_weeks) {
        return ApiResponse::validation_error("学期总周数需在 1 到 30 之间");
    }
    if settings.morning_sections > 8
        || settings.afternoon_sections > 8
        || settings.evening_sections > 8
    {
        return ApiResponse::validation_error("上午、下午、晚上各时段节数不能超过 8 节");
    }
    let section_sum = settings
        .morning_sections
        .saturating_add(settings.afternoon_sections)
        .saturating_add(settings.evening_sections);
    if !(1..=20).contains(&section_sum) {
        return ApiResponse::validation_error("上午、下午、晚上总节次需在 1 到 20 之间");
    }

    if settings.week_start_day != 1 && settings.week_start_day != 7 {
        return ApiResponse::validation_error("每周起始日仅支持周一（1）或周日（7）");
    }
    if !(10..=180).contains(&settings.period_duration_minutes) {
        return ApiResponse::validation_error("单节课程时长需在 10 到 180 分钟之间");
    }
    if let Some(ref start_date) = settings.semester_start_date {
        let trimmed = start_date.trim();
        if trimmed.is_empty() {
            settings.semester_start_date = None;
        } else if chrono::NaiveDate::parse_from_str(trimmed, "%Y-%m-%d").is_err() {
            return ApiResponse::validation_error("开始上课时间格式需为 YYYY-MM-DD");
        }
    }
    if let Some(week) = settings.current_week_override {
        if week == 0 || week > settings.total_weeks {
            return ApiResponse::validation_error("当前周数超出本学期总周数范围");
        }
    }
    if let Some(ref code) = settings.term_code {
        if !matches!(code.as_str(), "3" | "12" | "16") {
            return ApiResponse::validation_error(
                "学期代码仅支持 3（第1学期）、12（第2学期）或 16（第3学期）",
            );
        }
    }

    let mut normalized_times = Vec::with_capacity(settings.period_times.len());
    let mut seen_sections = HashSet::new();
    for mut slot in settings.period_times.drain(..) {
        if !(1..=20).contains(&slot.section) {
            return ApiResponse::validation_error("课程时间节次需在 1 到 20 之间");
        }
        slot.start_time = slot.start_time.trim().to_string();
        slot.end_time = slot.end_time.trim().to_string();
        if slot.start_time.is_empty() && slot.end_time.is_empty() {
            continue;
        }
        let Some(start_min) = parse_hhmm_minutes(&slot.start_time) else {
            return ApiResponse::validation_error(format!(
                "第 {} 节上课时间格式无效（需为 HH:MM）",
                slot.section
            ));
        };
        let Some(end_min) = parse_hhmm_minutes(&slot.end_time) else {
            return ApiResponse::validation_error(format!(
                "第 {} 节下课时间格式无效（需为 HH:MM）",
                slot.section
            ));
        };
        if end_min <= start_min {
            return ApiResponse::validation_error(format!(
                "第 {} 节下课时间必须晚于上课时间",
                slot.section
            ));
        }
        if seen_sections.insert(slot.section) {
            normalized_times.push(slot);
        }
    }
    normalized_times.sort_by_key(|s| s.section);
    settings.period_times = normalized_times;

    if let Err(err) = repo::save_settings(&state.db, settings.clone()).await {
        return ApiResponse::internal_error(err);
    }
    match repo::load_settings(&state.db).await {
        Ok(s) => ApiResponse::ok(s.unwrap_or(settings), "课程表设置已保存"),
        Err(e) => ApiResponse::internal_error(e),
    }
}

pub async fn build_merged_snapshot(state: &AppState) -> Result<(ScheduleSnapshot, bool), String> {
    let (settings, cache, edits) = repo::load_snapshot_bundle(&state.db, None).await?;
    Ok(merge_snapshot(settings, cache, edits, today_shanghai()))
}

fn merge_snapshot(
    settings: ScheduleSettings,
    cache: ScheduleJwxtCache,
    edits: ScheduleLocalEdits,
    today: chrono::NaiveDate,
) -> (ScheduleSnapshot, bool) {
    let hidden_set: HashSet<String> = edits.hidden_course_ids.iter().cloned().collect();
    let override_ids: HashSet<String> = edits.custom_courses.iter().map(|c| c.id.clone()).collect();

    let mut merged: Vec<CourseItem> = cache
        .courses
        .into_iter()
        .filter(|c| !hidden_set.contains(c.id.as_str()) && !override_ids.contains(c.id.as_str()))
        .collect();
    merged.extend(edits.custom_courses);
    let unscheduled_courses = cache
        .unscheduled_courses
        .into_iter()
        .filter(|c| !hidden_set.contains(c.id.as_str()) && !override_ids.contains(c.id.as_str()))
        .collect::<Vec<_>>();

    let data_max_section = merged.iter().map(|c| c.end_section).max().unwrap_or(0);
    let grouped_sections = settings
        .morning_sections
        .saturating_add(settings.afternoon_sections)
        .saturating_add(settings.evening_sections);
    let max_sections = grouped_sections.max(data_max_section).clamp(1, 20);
    let current_week = compute_current_week(&settings, today);
    let has_data = !merged.is_empty()
        || !unscheduled_courses.is_empty()
        || cache.last_synced_at.is_some();

    let snapshot = ScheduleSnapshot {
        status: cache.status,
        academic_year: settings.academic_year.or(cache.academic_year),
        term_code: settings.term_code.or(cache.term_code),
        semester_label: settings.semester_label.or(cache.semester_label),
        // 手动模式只向视图提供周次锚点，设置页仍保留原开学日期。
        semester_start_date: if settings.current_week_override.is_some() {
            None
        } else {
            settings.semester_start_date
        },
        current_week,
        total_weeks: Some(settings.total_weeks),
        max_sections,
        show_weekend: settings.show_weekend,
        show_non_current_week: settings.show_non_current_week,
        morning_sections: settings.morning_sections,
        afternoon_sections: settings.afternoon_sections,
        evening_sections: settings.evening_sections,
        week_start_day: settings.week_start_day,
        courses: merged,
        unscheduled_courses,
        period_times: settings.period_times,
        last_synced_at: cache.last_synced_at,
    };

    (snapshot, has_data)
}

pub async fn get_snapshot(
    state: &AppState,
    target: Option<(String, String)>,
) -> ApiResponse<ScheduleSnapshot> {
    if target.as_ref().is_some_and(|(y, t)| !valid_term(y, t)) {
        return ApiResponse::validation_error("无效学期");
    }
    match repo::load_snapshot_bundle(&state.db, target).await {
        Ok((s, c, e)) => {
            let (snap, has) = merge_snapshot(s, c, e, today_shanghai());
            let msg = format!(
                "{} · {}",
                snap.semester_label.as_deref().unwrap_or("课表"),
                match snap.status.as_deref() {
                    Some("kept") => "本次未查到部分课程，已保留上次记录",
                    Some("expired") => "教务会话已过期，请重新登录",
                    Some("unavailable") => "教务暂未开放该学期课表查询",
                    Some("failed") => "同步失败",
                    Some("empty") => "暂无排课",
                    _ if has => "已加载课表",
                    _ => "尚未同步",
                }
            );
            if has {
                ApiResponse::ok(snap, msg)
            } else {
                ApiResponse::empty(snap, msg)
            }
        }
        Err(e) => ApiResponse::internal_error(e),
    }
}

pub async fn upsert_local_course(
    state: &AppState,
    input: CourseMutationInput,
) -> ApiResponse<bool> {
    if input.name.trim().is_empty() {
        return ApiResponse::validation_error("课程名称不能为空");
    }
    if !(1..=7).contains(&input.weekday) {
        return ApiResponse::validation_error("星期必须在 1 到 7 之间");
    }
    if input.start_section == 0 || input.end_section < input.start_section || input.end_section > 20
    {
        return ApiResponse::validation_error("节次范围无效（需在 1 到 20 节之间）");
    }

    let course_id = input
        .id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
        .unwrap_or_else(|| format!("local-{}", crate::shared::time::now_shanghai_ms()));

    let mut normalized_weeks = input.weeks;
    normalized_weeks.sort_unstable();
    normalized_weeks.dedup();
    let weeks_text = format_weeks_compact(&normalized_weeks);

    let course_mark_label = input.course_mark.as_deref().and_then(|mark| match mark {
        "★" => Some("讲课".to_string()),
        "☆" => Some("实验".to_string()),
        "〇" => Some("课外".to_string()),
        "■" => Some("实践".to_string()),
        "◆" => Some("上机".to_string()),
        _ => None,
    });

    let item = CourseItem {
        id: course_id,
        name: input.name.trim().to_string(),
        teacher: input.teacher.and_then(trim_non_empty),
        location: input.location.and_then(trim_non_empty),
        campus: input.campus.and_then(trim_non_empty),
        course_code: None,
        course_mark: input.course_mark.and_then(trim_non_empty),
        course_mark_label,
        credits: None,
        course_nature: None,
        teaching_class: None,
        weekday: input.weekday,
        start_section: input.start_section,
        end_section: input.end_section,
        weeks: normalized_weeks,
        weeks_text,
        note: input.note.and_then(trim_non_empty),
    };

    if let Err(err) = repo::upsert_local_course_atomic(&state.db, item).await {
        return ApiResponse::internal_error(err);
    }

    ApiResponse::ok(true, "课程已保存到本地课表")
}

pub async fn delete_local_course(state: &AppState, course_id: String) -> ApiResponse<bool> {
    let trimmed = course_id.trim();
    if trimmed.is_empty() {
        return ApiResponse::validation_error("课程 ID 不能为空");
    }

    if let Err(err) = repo::delete_local_course_atomic(&state.db, trimmed.to_string()).await {
        return ApiResponse::internal_error(err);
    }

    ApiResponse::ok(true, "已从本地课表移除该课程（不修改教务原始记录）")
}

/// 将 `(xnm, xqm)` 格式化为人类可读的学年学期标签（优先使用教务返回的 `semester_label`）。
pub fn format_term_display(xnm: &str, xqm: &str, semester_label: Option<&str>) -> String {
    if let Some(label) = semester_label.map(str::trim).filter(|s| !s.is_empty()) {
        return label.to_string();
    }
    let year_label = xnm
        .trim()
        .parse::<i32>()
        .map(|y| format!("{}-{}", y, y + 1))
        .unwrap_or_else(|_| xnm.trim().to_string());
    let term_num = match xqm.trim() {
        "3" => "1",
        "12" => "2",
        "16" => "3",
        other => other,
    };
    format!("{}学年第{}学期", year_label, term_num)
}

async fn post_jwxt_schedule_query(
    state: &AppState,
    cookies: &[crate::shared::vault::StoredCookie],
    xnm: &str,
    xqm: &str,
) -> Result<JwxtFetchOutcome, String> {
    let form = [
        ("xnm", xnm),
        ("xqm", xqm),
        ("kzlx", "ck"),
        ("xsdm", ""),
        ("kclbdm", ""),
        ("kclxdm", ""),
    ];

    let data_url = jwxt_schedule_data_url();
    let index_url = jwxt_schedule_index_url();
    let resp = state
        .http
        .post_form(
            &data_url,
            cookies,
            &form,
            Some(&index_url),
        )
        .await?;

    if expired(resp.status, &resp.final_url) {
        return Ok(JwxtFetchOutcome::Expired);
    }
    if resp.status != 200 {
        return Err(format!("教务课表接口返回异常状态码 HTTP {}", resp.status));
    }

    if resp.body.trim_start().starts_with('<') {
        return Err("教务返回意外网页".into());
    }
    let parsed = parse_jwxt_schedule_json(&resp.body)?;
    if parsed.profile.student_id.is_none()
        || parsed.profile.academic_year.as_deref() != Some(xnm)
        || parsed.profile.term_code.as_deref() != Some(xqm)
    {
        return Err("教务身份或学期信息不匹配".into());
    }
    Ok(JwxtFetchOutcome::Ok {
        xnm: xnm.to_string(),
        xqm: xqm.to_string(),
        parsed,
    })
}

/// 供教务课表同步、账号会话校验与 WebView 登录实时校验共用的底层抓取函数。
pub async fn fetch_jwxt_schedule_with_cookies(
    state: &AppState,
    cookies: &[crate::shared::vault::StoredCookie],
    academic_year: Option<&str>,
    term_code: Option<&str>,
) -> Result<JwxtFetchOutcome, String> {
    if cookies.is_empty() {
        return Ok(JwxtFetchOutcome::Unauthenticated);
    }

    let (y, t) = infer_term_by_date(today_shanghai());
    let y = academic_year.unwrap_or(&y).trim();
    let t = term_code.unwrap_or(&t).trim();
    if !valid_term(y, t) {
        return Err("无效学年学期".into());
    }
    let primary = post_jwxt_schedule_query(state, cookies, y, t).await;
    if academic_year.is_none()
        && term_code.is_none()
        && primary.as_ref().is_err_and(|e| !e.contains("429"))
    {
        let index_url = jwxt_schedule_index_url();
        if let Ok(resp) = state
            .http
            .get_text(&index_url, cookies, None)
            .await
        {
            if expired(resp.status, &resp.final_url) {
                return Ok(JwxtFetchOutcome::Expired);
            }
            if let Some((a, b)) = parse_default_term_from_html(&resp.body) {
                if valid_term(&a, &b) && (a.as_str(), b.as_str()) != (y, t) {
                    return post_jwxt_schedule_query(state, cookies, &a, &b).await;
                }
            }
        }
    }
    primary
}

/// 从本地加密保险库加载教务 Cookie 并抓取课表。
pub async fn fetch_jwxt_schedule_raw(
    state: &AppState,
    academic_year: Option<&str>,
    term_code: Option<&str>,
) -> Result<JwxtFetchOutcome, String> {
    let cookies = state.vault.load_cookies("jwxt")?;
    fetch_jwxt_schedule_with_cookies(state, &cookies, academic_year, term_code).await
}

pub enum JwxtFetchOutcome {
    Unauthenticated,
    Expired,
    Ok {
        xnm: String,
        xqm: String,
        parsed: ParsedJwxtSchedule,
    },
}

#[path = "batch.rs"]
mod batch;
pub(crate) use batch::Batch;
use batch::{expired, valid_term};
pub use batch::{start_batch, sync_from_jwxt, targets};

pub async fn clear_cache(state: &AppState) -> Result<(), String> {
    repo::clear_jwxt_cache(&state.db).await
}

fn trim_non_empty(s: String) -> Option<String> {
    let trimmed = s.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_string())
    }
}

/// 将有序去重后的周次压缩为紧凑易读区间，例如 `[2,3,4,5]` -> `"2-5周"`、`[1,3,5,7]` -> `"1-7周(单)"`。
pub fn format_weeks_compact(weeks: &[u8]) -> Option<String> {
    if weeks.is_empty() {
        return None;
    }
    let mut sorted = weeks.to_vec();
    sorted.sort_unstable();
    sorted.dedup();

    if sorted.len() >= 3 {
        let step = sorted[1].saturating_sub(sorted[0]);
        if (step == 1 || step == 2)
            && sorted
                .windows(2)
                .all(|pair| pair[1].saturating_sub(pair[0]) == step)
        {
            let first = sorted[0];
            let last = *sorted.last().unwrap();
            return Some(match step {
                1 => format!("{}-{}周", first, last),
                2 if first % 2 == 1 => format!("{}-{}周(单)", first, last),
                _ => format!("{}-{}周(双)", first, last),
            });
        }
    }

    let mut segments: Vec<String> = Vec::new();
    let mut start = sorted[0];
    let mut prev = sorted[0];
    for &week in &sorted[1..] {
        if week == prev.saturating_add(1) {
            prev = week;
        } else {
            segments.push(format_week_segment(start, prev));
            start = week;
            prev = week;
        }
    }
    segments.push(format_week_segment(start, prev));
    Some(segments.join(","))
}

fn format_week_segment(start: u8, end: u8) -> String {
    if start == end {
        format!("{}周", start)
    } else {
        format!("{}-{}周", start, end)
    }
}
