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
use crate::shared::storage::AppState;
use crate::shared::time::{now_iso_shanghai, today_shanghai};
use crate::shared::ApiResponse;
use serde::{Deserialize, Serialize};
use std::collections::HashSet;

pub const JWXT_SCHEDULE_INDEX_URL: &str =
    "https://eas.wzbc.edu.cn/jwglxt/kbcx/xskbcx_cxXskbcxIndex.html?gnmkdm=N2151&layout=default";
pub const JWXT_SCHEDULE_DATA_URL: &str =
    "https://eas.wzbc.edu.cn/jwglxt/kbcx/xskbcx_cxXsgrkb.html";

pub const SCHEDULE_SETTINGS_FILE: &str = "schedule_settings.json";
pub const SCHEDULE_CACHE_FILE: &str = "schedule_jwxt_cache.json";
pub const SCHEDULE_LOCAL_EDITS_FILE: &str = "schedule_local_edits.json";

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ScheduleJwxtCache {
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
        max_sections: 12,
        default_campus: None,
        show_unscheduled_courses: false,
        period_times: Vec::new(),
    }
}

pub async fn get_settings(state: &AppState) -> ApiResponse<ScheduleSettings> {
    match state
        .read_json::<ScheduleSettings>(SCHEDULE_SETTINGS_FILE)
        .await
    {
        Ok(Some(settings)) => ApiResponse::ok(settings, "已加载学期时间轴配置"),
        Ok(None) => ApiResponse::empty(default_settings(), "尚未初始化当前学期时间轴参数"),
        Err(err) => ApiResponse::internal_error(err),
    }
}

pub async fn save_settings(
    state: &AppState,
    settings: ScheduleSettings,
) -> ApiResponse<ScheduleSettings> {
    if !(1..=30).contains(&settings.total_weeks) {
        return ApiResponse::validation_error("学期总周数需在 1 到 30 之间");
    }
    if !(1..=20).contains(&settings.max_sections) {
        return ApiResponse::validation_error("课表最大节次需在 1 到 20 之间");
    }
    if let Some(week) = settings.current_week_override {
        if week == 0 || week > settings.total_weeks {
            return ApiResponse::validation_error("手动指定的当前周超出学期总周数范围");
        }
    }
    if let Some(ref code) = settings.term_code {
        if !matches!(code.as_str(), "3" | "12" | "16") {
            return ApiResponse::validation_error(
                "学期代码仅支持 3（第1学期）、12（第2学期）或 16（第3学期）",
            );
        }
    }

    if let Err(err) = state
        .write_json_atomic(SCHEDULE_SETTINGS_FILE, &settings)
        .await
    {
        return ApiResponse::internal_error(err);
    }
    ApiResponse::ok(settings, "学期时间轴配置已保存")
}

pub async fn build_merged_snapshot(state: &AppState) -> Result<(ScheduleSnapshot, bool), String> {
    let settings = state
        .read_json::<ScheduleSettings>(SCHEDULE_SETTINGS_FILE)
        .await?
        .unwrap_or_else(default_settings);
    let cache = state
        .read_json::<ScheduleJwxtCache>(SCHEDULE_CACHE_FILE)
        .await?
        .unwrap_or_default();
    let edits = state
        .read_json::<ScheduleLocalEdits>(SCHEDULE_LOCAL_EDITS_FILE)
        .await?
        .unwrap_or_default();

    let hidden_set: HashSet<&str> = edits
        .hidden_course_ids
        .iter()
        .map(String::as_str)
        .collect();
    let override_ids: HashSet<&str> = edits
        .custom_courses
        .iter()
        .map(|c| c.id.as_str())
        .collect();

    let mut merged: Vec<CourseItem> = cache
        .courses
        .into_iter()
        .filter(|c| !hidden_set.contains(c.id.as_str()) && !override_ids.contains(c.id.as_str()))
        .collect();
    merged.extend(edits.custom_courses);

    let data_max_section = merged.iter().map(|c| c.end_section).max().unwrap_or(0);
    let max_sections = settings.max_sections.max(data_max_section).clamp(1, 20);
    let current_week = compute_current_week(&settings, today_shanghai());
    let has_data = !merged.is_empty()
        || !cache.unscheduled_courses.is_empty()
        || cache.last_synced_at.is_some();

    let snapshot = ScheduleSnapshot {
        academic_year: settings.academic_year.or(cache.academic_year),
        term_code: settings.term_code.or(cache.term_code),
        semester_label: settings.semester_label.or(cache.semester_label),
        semester_start_date: settings.semester_start_date,
        current_week,
        total_weeks: Some(settings.total_weeks),
        max_sections,
        courses: merged,
        unscheduled_courses: cache.unscheduled_courses,
        period_times: settings.period_times,
        last_synced_at: cache.last_synced_at,
    };

    Ok((snapshot, has_data))
}

pub async fn get_snapshot(state: &AppState) -> ApiResponse<ScheduleSnapshot> {
    match build_merged_snapshot(state).await {
        Ok((snapshot, true)) => ApiResponse::ok(snapshot, "已加载本地课表快照"),
        Ok((snapshot, false)) => ApiResponse::empty(snapshot, "课表数据尚未同步，当前显示占位结构"),
        Err(err) => ApiResponse::internal_error(err),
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

    let mut edits = match state
        .read_json::<ScheduleLocalEdits>(SCHEDULE_LOCAL_EDITS_FILE)
        .await
    {
        Ok(Some(e)) => e,
        Ok(None) => ScheduleLocalEdits::default(),
        Err(err) => return ApiResponse::internal_error(err),
    };

    let course_id = input
        .id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
        .unwrap_or_else(|| format!("local-{}", crate::shared::time::now_shanghai_ms()));

    let weeks_text = if input.weeks.is_empty() {
        None
    } else {
        Some(format!(
            "{}周",
            input
                .weeks
                .iter()
                .map(u8::to_string)
                .collect::<Vec<_>>()
                .join(",")
        ))
    };

    let course_mark_label = input.course_mark.as_deref().and_then(|mark| match mark {
        "★" => Some("讲课".to_string()),
        "☆" => Some("实验".to_string()),
        "〇" => Some("课外".to_string()),
        "■" => Some("实践".to_string()),
        "◆" => Some("上机".to_string()),
        _ => None,
    });

    let item = CourseItem {
        id: course_id.clone(),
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
        weeks: input.weeks,
        weeks_text,
        note: input.note.and_then(trim_non_empty),
    };

    edits.hidden_course_ids.retain(|id| id != &course_id);
    if let Some(existing) = edits.custom_courses.iter_mut().find(|c| c.id == course_id) {
        *existing = item;
    } else {
        edits.custom_courses.push(item);
    }

    if let Err(err) = state
        .write_json_atomic(SCHEDULE_LOCAL_EDITS_FILE, &edits)
        .await
    {
        return ApiResponse::internal_error(err);
    }

    ApiResponse::ok(true, "课程已保存到本地课表")
}

pub async fn delete_local_course(state: &AppState, course_id: String) -> ApiResponse<bool> {
    let trimmed = course_id.trim();
    if trimmed.is_empty() {
        return ApiResponse::validation_error("课程 ID 不能为空");
    }

    let mut edits = match state
        .read_json::<ScheduleLocalEdits>(SCHEDULE_LOCAL_EDITS_FILE)
        .await
    {
        Ok(Some(e)) => e,
        Ok(None) => ScheduleLocalEdits::default(),
        Err(err) => return ApiResponse::internal_error(err),
    };

    let before_len = edits.custom_courses.len();
    edits.custom_courses.retain(|c| c.id != trimmed);
    let was_local_only = trimmed.starts_with("local-") && edits.custom_courses.len() < before_len;

    if !was_local_only && !edits.hidden_course_ids.iter().any(|id| id == trimmed) {
        edits.hidden_course_ids.push(trimmed.to_string());
    }

    if let Err(err) = state
        .write_json_atomic(SCHEDULE_LOCAL_EDITS_FILE, &edits)
        .await
    {
        return ApiResponse::internal_error(err);
    }

    ApiResponse::ok(true, "已从本地课表移除该课程（不修改教务原始记录）")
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

    let (xnm, xqm) = match (
        academic_year.filter(|s| !s.trim().is_empty()),
        term_code.filter(|s| !s.trim().is_empty()),
    ) {
        (Some(y), Some(t)) => (y.trim().to_string(), t.trim().to_string()),
        (y_opt, t_opt) => {
            let html_term = match state
                .http
                .get_text(JWXT_SCHEDULE_INDEX_URL, cookies, None)
                .await
            {
                Ok(resp) if resp.status == 901 => return Ok(JwxtFetchOutcome::Expired),
                Ok(resp) if resp.status == 200 => parse_default_term_from_html(&resp.body),
                _ => None,
            };
            let (fallback_y, fallback_t) =
                html_term.unwrap_or_else(|| infer_term_by_date(today_shanghai()));
            (
                y_opt.map(|s| s.trim().to_string()).unwrap_or(fallback_y),
                t_opt.map(|s| s.trim().to_string()).unwrap_or(fallback_t),
            )
        }
    };

    let form = [
        ("xnm", xnm.as_str()),
        ("xqm", xqm.as_str()),
        ("kzlx", "ck"),
        ("xsdm", ""),
        ("kclbdm", ""),
        ("kclxdm", ""),
    ];

    let resp = state
        .http
        .post_form(
            JWXT_SCHEDULE_DATA_URL,
            cookies,
            &form,
            Some(JWXT_SCHEDULE_INDEX_URL),
        )
        .await?;

    if resp.status == 901 {
        return Ok(JwxtFetchOutcome::Expired);
    }
    if resp.status != 200 {
        return Err(format!("教务课表接口返回异常状态码 HTTP {}", resp.status));
    }

    let parsed = parse_jwxt_schedule_json(&resp.body)?;
    Ok(JwxtFetchOutcome::Ok {
        xnm,
        xqm,
        parsed,
    })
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

pub async fn sync_from_jwxt(
    state: &AppState,
    input: Option<ScheduleSyncInput>,
) -> ApiResponse<ScheduleSnapshot> {
    if let Some(ref params) = input {
        if let Some(ref code) = params.term_code {
            if !matches!(code.as_str(), "3" | "12" | "16") {
                return ApiResponse::validation_error("学期代码无效（需为 3、12 或 16）");
            }
        }
    }

    let settings = state
        .read_json::<ScheduleSettings>(SCHEDULE_SETTINGS_FILE)
        .await
        .ok()
        .flatten()
        .unwrap_or_else(default_settings);

    let req_year = input
        .as_ref()
        .and_then(|i| i.academic_year.as_deref())
        .or(settings.academic_year.as_deref());
    let req_term = input
        .as_ref()
        .and_then(|i| i.term_code.as_deref())
        .or(settings.term_code.as_deref());

    match fetch_jwxt_schedule_raw(state, req_year, req_term).await {
        Ok(JwxtFetchOutcome::Unauthenticated) => {
            ApiResponse::unauthenticated("尚未授权登录智慧门户，请先在个人中心登录")
        }
        Ok(JwxtFetchOutcome::Expired) => {
            let _ = account_service::update_portal_subsession(
                state,
                "jwxt",
                AccountConnectionStatus::Expired,
                Some("教务系统返回 HTTP 901，会话已失效，请重新授权登录".to_string()),
                None,
            )
            .await;
            ApiResponse::session_expired("教务会话已失效（HTTP 901），请前往个人中心重新登录")
        }
        Ok(JwxtFetchOutcome::Ok { xnm, xqm, parsed }) => {
            let now = now_iso_shanghai();
            let course_count = parsed.courses.len();
            let sjk_count = parsed.unscheduled_courses.len();

            let cache = ScheduleJwxtCache {
                academic_year: Some(xnm),
                term_code: Some(xqm),
                semester_label: parsed.semester_label.clone(),
                courses: parsed.courses,
                unscheduled_courses: parsed.unscheduled_courses,
                last_synced_at: Some(now),
            };
            if let Err(err) = state.write_json_atomic(SCHEDULE_CACHE_FILE, &cache).await {
                return ApiResponse::internal_error(err);
            }

            let _ = account_service::update_portal_subsession(
                state,
                "jwxt",
                AccountConnectionStatus::Authenticated,
                None,
                Some(&parsed.profile),
            )
            .await;

            match build_merged_snapshot(state).await {
                Ok((snapshot, _)) => ApiResponse::ok(
                    snapshot,
                    format!(
                        "教务课表同步成功，共 {} 条排课记录、{} 门实践/其它课程",
                        course_count, sjk_count
                    ),
                ),
                Err(err) => ApiResponse::internal_error(err),
            }
        }
        Err(err) => ApiResponse::internal_error(err),
    }
}

pub async fn clear_cache(state: &AppState) -> Result<(), String> {
    state.remove_data_file(SCHEDULE_CACHE_FILE).await
}

fn trim_non_empty(s: String) -> Option<String> {
    let trimmed = s.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_string())
    }
}
