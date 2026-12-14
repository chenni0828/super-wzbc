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
    "https://eas.wzbc.edu.cn/jwglxt/kbcx/xskbcx_cxXsgrkb.html?gnmkdm=N2151";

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
    mut settings: ScheduleSettings,
) -> ApiResponse<ScheduleSettings> {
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

    if let Err(err) = state
        .write_json_atomic(SCHEDULE_SETTINGS_FILE, &settings)
        .await
    {
        return ApiResponse::internal_error(err);
    }
    ApiResponse::ok(settings, "课程表设置已保存")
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
    let grouped_sections = settings
        .morning_sections
        .saturating_add(settings.afternoon_sections)
        .saturating_add(settings.evening_sections);
    let max_sections = grouped_sections.max(data_max_section).clamp(1, 20);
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
        show_weekend: settings.show_weekend,
        show_non_current_week: settings.show_non_current_week,
        morning_sections: settings.morning_sections,
        afternoon_sections: settings.afternoon_sections,
        evening_sections: settings.evening_sections,
        week_start_day: settings.week_start_day,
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

    // 编辑已有课程（尤其是教务同步课程）时保留其原有课程号、学分、课程性质与教学班元信息
    let inherited_meta = edits
        .custom_courses
        .iter()
        .find(|c| c.id == course_id)
        .cloned()
        .or_else(|| None);
    let inherited_meta = match inherited_meta {
        Some(found) => Some(found),
        None => state
            .read_json::<ScheduleJwxtCache>(SCHEDULE_CACHE_FILE)
            .await
            .ok()
            .flatten()
            .and_then(|cache| cache.courses.into_iter().find(|c| c.id == course_id)),
    };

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
        id: course_id.clone(),
        name: input.name.trim().to_string(),
        teacher: input.teacher.and_then(trim_non_empty),
        location: input.location.and_then(trim_non_empty),
        campus: input.campus.and_then(trim_non_empty),
        course_code: inherited_meta.as_ref().and_then(|c| c.course_code.clone()),
        course_mark: input.course_mark.and_then(trim_non_empty),
        course_mark_label,
        credits: inherited_meta.as_ref().and_then(|c| c.credits.clone()),
        course_nature: inherited_meta
            .as_ref()
            .and_then(|c| c.course_nature.clone()),
        teaching_class: inherited_meta
            .as_ref()
            .and_then(|c| c.teaching_class.clone()),
        weekday: input.weekday,
        start_section: input.start_section,
        end_section: input.end_section,
        weeks: normalized_weeks,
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

    let explicit_year = academic_year.map(str::trim).filter(|s| !s.is_empty());
    let explicit_term = term_code.map(str::trim).filter(|s| !s.is_empty());
    let auto_detect_both = explicit_year.is_none() && explicit_term.is_none();

    let (xnm, xqm, date_fallback) = match (explicit_year, explicit_term) {
        (Some(y), Some(t)) => (y.to_string(), t.to_string(), None),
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
            let inferred = infer_term_by_date(today_shanghai());
            let (fallback_y, fallback_t) = html_term.clone().unwrap_or_else(|| inferred.clone());
            let chosen_y = y_opt.map(ToOwned::to_owned).unwrap_or(fallback_y);
            let chosen_t = t_opt.map(ToOwned::to_owned).unwrap_or(fallback_t);
            let retry_candidate = if auto_detect_both && html_term.is_some() && (chosen_y.as_str(), chosen_t.as_str()) != (inferred.0.as_str(), inferred.1.as_str()) {
                Some(inferred)
            } else {
                None
            };
            (chosen_y, chosen_t, retry_candidate)
        }
    };

    let primary = post_jwxt_schedule_query(state, cookies, &xnm, &xqm).await?;

    // 选课期教务入口页默认选中项可能提前切至下学期导致 0 课；未显式指定学期时自动回退试查当前自然日期推算学期
    if let (
        Some((alt_y, alt_t)),
        JwxtFetchOutcome::Ok {
            parsed: ref primary_parsed,
            ..
        },
    ) = (date_fallback, &primary)
    {
        if primary_parsed.courses.is_empty() && primary_parsed.unscheduled_courses.is_empty() {
            if let Ok(JwxtFetchOutcome::Ok {
                xnm: alt_xnm,
                xqm: alt_xqm,
                parsed: alt_parsed,
            }) = post_jwxt_schedule_query(state, cookies, &alt_y, &alt_t).await
            {
                if !alt_parsed.courses.is_empty() || !alt_parsed.unscheduled_courses.is_empty() {
                    return Ok(JwxtFetchOutcome::Ok {
                        xnm: alt_xnm,
                        xqm: alt_xqm,
                        parsed: alt_parsed,
                    });
                }
            }
        }
    }

    Ok(primary)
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

/// 决定课表同步结果落盘策略：
/// - 当自动探测或重刷同学期意外返回 0 条课程且本地已有正常课表缓存时，保留旧缓存避免课表被误清空；
/// - 当用户显式切换至另一无课学期或本地尚无课表时，正常落盘并在提示文案中明确回显查询的学年学期。
pub async fn persist_synced_schedule(
    state: &AppState,
    xnm: String,
    xqm: String,
    parsed: ParsedJwxtSchedule,
    explicit_term_selected: bool,
) -> ApiResponse<ScheduleSnapshot> {
    let now = now_iso_shanghai();
    let course_count = parsed.courses.len();
    let sjk_count = parsed.unscheduled_courses.len();
    let term_display = format_term_display(&xnm, &xqm, parsed.semester_label.as_deref());

    let existing_cache = state
        .read_json::<ScheduleJwxtCache>(SCHEDULE_CACHE_FILE)
        .await
        .ok()
        .flatten();
    let existing_has_courses = existing_cache
        .as_ref()
        .is_some_and(|c| !c.courses.is_empty() || !c.unscheduled_courses.is_empty());
    let same_term_as_existing = existing_cache.as_ref().is_some_and(|c| {
        c.academic_year.as_deref() == Some(xnm.as_str())
            && c.term_code.as_deref() == Some(xqm.as_str())
    });

    let incoming_empty = course_count == 0 && sjk_count == 0;
    let should_preserve_existing =
        incoming_empty && existing_has_courses && (!explicit_term_selected || same_term_as_existing);

    let _ = account_service::update_portal_subsession(
        state,
        "jwxt",
        AccountConnectionStatus::Authenticated,
        None,
        Some(&parsed.profile),
    )
    .await;

    if should_preserve_existing {
        let kept_label = existing_cache
            .as_ref()
            .and_then(|c| c.semester_label.as_deref())
            .unwrap_or("原本地课表");
        return match build_merged_snapshot(state).await {
            Ok((snapshot, _)) => ApiResponse::ok(
                snapshot,
                format!(
                    "{} 暂无排课记录，已保留 {} 缓存（可在课表设置中手动选择学年学期）",
                    term_display, kept_label
                ),
            ),
            Err(err) => ApiResponse::internal_error(err),
        };
    }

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

    match build_merged_snapshot(state).await {
        Ok((snapshot, _)) => {
            let msg = if incoming_empty {
                format!(
                    "{} 同步完成，共 0 条排课记录、0 门实践/其它课程（可检查下方学年学期选择）",
                    term_display
                )
            } else {
                format!(
                    "已同步 {} 课表，共 {} 条排课记录、{} 门实践/其它课程",
                    term_display, course_count, sjk_count
                )
            };
            ApiResponse::ok(snapshot, msg)
        }
        Err(err) => ApiResponse::internal_error(err),
    }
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
        .or(settings.academic_year.as_deref())
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let req_term = input
        .as_ref()
        .and_then(|i| i.term_code.as_deref())
        .or(settings.term_code.as_deref())
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let explicit_term_selected = req_year.is_some() || req_term.is_some();

    let version = state.sessions.lock().await.portal;
    let outcome = fetch_jwxt_schedule_raw(state, req_year, req_term).await;
    let session = state.sessions.lock().await;
    if session.portal != version {
        return ApiResponse::internal_error("账号已切换，已丢弃旧会话的结果");
    }
    match outcome {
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
            persist_synced_schedule(state, xnm, xqm, parsed, explicit_term_selected).await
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
