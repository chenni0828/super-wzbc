use crate::features::account::models::AccountConnectionStatus;
use crate::features::account::service as account_service;
use crate::features::exams::models::{ExamsListResponse, ExamsQuery};
use crate::features::exams::parser::parse_exams_json;
use crate::features::schedule::models::ScheduleSettings;
use crate::features::schedule::parser::infer_term_by_date;
use crate::features::schedule::service::{
    default_settings, format_term_display, SCHEDULE_SETTINGS_FILE,
};
use crate::shared::storage::AppState;
use crate::shared::time::{now_iso_shanghai, today_shanghai};
use crate::shared::ApiResponse;
use serde::Deserialize;
use std::collections::BTreeMap;

pub const JWXT_EXAM_INDEX_URL: &str =
    "https://eas.wzbc.edu.cn/jwglxt/kwgl/kscx_cxXsksxxIndex.html?gnmkdm=N358105&layout=default";
pub const JWXT_EXAM_QUERY_URL: &str =
    "https://eas.wzbc.edu.cn/jwglxt/kwgl/kscx_cxXsksxxIndex.html?doType=query";
pub const EXAMS_CACHE_FILE: &str = "exams_cache.json";

type ExamsCache = BTreeMap<String, ExamsListResponse>;

#[derive(Deserialize)]
#[serde(untagged)]
enum StoredExams {
    ByTerm(ExamsCache),
    Legacy(ExamsListResponse),
}

async fn read_cache(state: &AppState) -> Result<ExamsCache, String> {
    let mut cache = ExamsCache::new();
    match state.read_json::<StoredExams>(EXAMS_CACHE_FILE).await? {
        Some(StoredExams::ByTerm(entries)) => return Ok(entries),
        Some(StoredExams::Legacy(data)) => {
            // 旧版只保存一份结果，仅迁移能从教务标签确定学期的记录。
            if let Some((years, term)) = data
                .semester_label
                .as_deref()
                .and_then(|v| v.split_once("学年第"))
            {
                let code = match term {
                    "1学期" => Some("3"),
                    "2学期" => Some("12"),
                    "3学期" => Some("16"),
                    _ => None,
                };
                if let (Some((year, _)), Some(code)) = (years.split_once('-'), code) {
                    cache.insert(format!("{year}:{code}:"), data);
                }
            }
        }
        None => {}
    }
    Ok(cache)
}

async fn resolve_query(state: &AppState, query: Option<ExamsQuery>) -> (String, String, String) {
    let settings = state
        .read_json::<ScheduleSettings>(SCHEDULE_SETTINGS_FILE)
        .await
        .ok()
        .flatten()
        .unwrap_or_else(default_settings);
    let (year, term) = infer_term_by_date(today_shanghai());
    let q = query.unwrap_or_default();
    (
        q.academic_year.or(settings.academic_year).unwrap_or(year),
        q.term_code.or(settings.term_code).unwrap_or(term),
        q.exam_type_id.unwrap_or_default(),
    )
}

pub async fn list_exams(
    state: &AppState,
    query: Option<ExamsQuery>,
) -> ApiResponse<ExamsListResponse> {
    let (year, term, kind) = resolve_query(state, query).await;
    match read_cache(state).await {
        Ok(mut cache) => match cache.remove(&format!("{year}:{term}:{kind}")) {
            Some(data) => ApiResponse::ok(data, "已加载本地考试安排缓存"),
            None => ApiResponse::empty(
                ExamsListResponse {
                    semester_label: None,
                    items: Vec::new(),
                    last_synced_at: None,
                },
                "该学期尚未同步教务考试安排数据",
            ),
        },
        Err(err) => ApiResponse::internal_error(err),
    }
}

pub async fn refresh_exams(
    state: &AppState,
    query: Option<ExamsQuery>,
) -> ApiResponse<ExamsListResponse> {
    let version = state.sessions.lock().await.portal;
    let (xnm, xqm, exam_type_id) = resolve_query(state, query).await;
    if !matches!(xqm.as_str(), "3" | "12" | "16") {
        return ApiResponse::validation_error("学期代码无效（需为 3、12 或 16）");
    }
    let cookies = match state.vault.load_cookies("jwxt") {
        Ok(c) if !c.is_empty() => c,
        Ok(_) => return ApiResponse::unauthenticated("尚未授权登录智慧门户，请先在个人中心登录"),
        Err(err) => return ApiResponse::internal_error(err),
    };

    let form = [
        ("xnm", xnm.as_str()),
        ("xqm", xqm.as_str()),
        ("ksmcdmb_id", exam_type_id.as_str()),
        ("kch", ""),
        ("kc", ""),
        ("ksrq", ""),
        ("kkbm_id", ""),
        ("zd_fzdm", "N358105-xs"),
        ("page", "1"),
        ("rows", "50"),
        ("sidx", ""),
        ("sord", "asc"),
    ];

    let resp = match state
        .http
        .post_form(
            JWXT_EXAM_QUERY_URL,
            &cookies,
            &form,
            Some(JWXT_EXAM_INDEX_URL),
        )
        .await
    {
        Ok(r) => r,
        Err(err) => return ApiResponse::internal_error(err),
    };

    let session = state.sessions.lock().await;
    if session.portal != version {
        return ApiResponse::internal_error("账号已切换，已丢弃旧会话的结果");
    }
    if resp.status == 901 {
        let _ = account_service::update_portal_subsession(
            state,
            "jwxt",
            AccountConnectionStatus::Expired,
            Some("教务考试接口返回 HTTP 901，会话已失效".to_string()),
            None,
        )
        .await;
        return ApiResponse::session_expired("教务会话已失效（HTTP 901），请前往个人中心重新登录");
    }

    if resp.status != 200 {
        return ApiResponse::internal_error(format!(
            "教务考试安排接口返回异常状态码 HTTP {}",
            resp.status
        ));
    }

    let parsed = match parse_exams_json(&resp.body, now_iso_shanghai()) {
        Ok(data) => data,
        Err(err) => return ApiResponse::internal_error(err),
    };

    let mut cache = match read_cache(state).await {
        Ok(cache) => cache,
        Err(err) => return ApiResponse::internal_error(err),
    };
    cache.insert(format!("{xnm}:{xqm}:{exam_type_id}"), parsed.clone());
    if let Err(err) = state.write_json_atomic(EXAMS_CACHE_FILE, &cache).await {
        return ApiResponse::internal_error(err);
    }

    let count = parsed.items.len();
    let term_display = format_term_display(&xnm, &xqm, parsed.semester_label.as_deref());
    if count == 0 {
        ApiResponse::ok(parsed, format!("{} 暂无已公布的考试安排", term_display))
    } else {
        ApiResponse::ok(
            parsed,
            format!("已同步 {} 考试安排，共 {} 场考试", term_display, count),
        )
    }
}

pub async fn clear_cache(state: &AppState) -> Result<(), String> {
    state.remove_data_file(EXAMS_CACHE_FILE).await
}
