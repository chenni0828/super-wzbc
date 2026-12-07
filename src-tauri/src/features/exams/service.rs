use crate::features::account::models::AccountConnectionStatus;
use crate::features::account::service as account_service;
use crate::features::exams::models::{ExamsListResponse, ExamsQuery};
use crate::features::exams::parser::parse_exams_json;
use crate::features::schedule::models::ScheduleSettings;
use crate::features::schedule::parser::infer_term_by_date;
use crate::features::schedule::service::{default_settings, SCHEDULE_SETTINGS_FILE};
use crate::shared::storage::AppState;
use crate::shared::time::{now_iso_shanghai, today_shanghai};
use crate::shared::ApiResponse;

pub const JWXT_EXAM_INDEX_URL: &str =
    "https://eas.wzbc.edu.cn/jwglxt/kwgl/kscx_cxXsksxxIndex.html?gnmkdm=N358105&layout=default";
pub const JWXT_EXAM_QUERY_URL: &str =
    "https://eas.wzbc.edu.cn/jwglxt/kwgl/kscx_cxXsksxxIndex.html?doType=query";
pub const EXAMS_CACHE_FILE: &str = "exams_cache.json";

pub async fn list_exams(state: &AppState) -> ApiResponse<ExamsListResponse> {
    match state.read_json::<ExamsListResponse>(EXAMS_CACHE_FILE).await {
        Ok(Some(cached)) => ApiResponse::ok(cached, "已加载本地考试安排缓存"),
        Ok(None) => ApiResponse::empty(
            ExamsListResponse {
                semester_label: None,
                items: Vec::new(),
                last_synced_at: None,
            },
            "尚未同步教务考试安排数据",
        ),
        Err(err) => ApiResponse::internal_error(err),
    }
}

pub async fn refresh_exams(
    state: &AppState,
    query: Option<ExamsQuery>,
) -> ApiResponse<ExamsListResponse> {
    if let Some(ref q) = query {
        if let Some(ref code) = q.term_code {
            if !matches!(code.as_str(), "3" | "12" | "16") {
                return ApiResponse::validation_error("学期代码无效（需为 3、12 或 16）");
            }
        }
    }

    let cookies = match state.vault.load_cookies("jwxt") {
        Ok(c) if !c.is_empty() => c,
        Ok(_) => return ApiResponse::unauthenticated("尚未授权登录智慧门户，请先在个人中心登录"),
        Err(err) => return ApiResponse::internal_error(err),
    };

    let settings = state
        .read_json::<ScheduleSettings>(SCHEDULE_SETTINGS_FILE)
        .await
        .ok()
        .flatten()
        .unwrap_or_else(default_settings);
    let (inferred_year, inferred_term) = infer_term_by_date(today_shanghai());

    let xnm = query
        .as_ref()
        .and_then(|q| q.academic_year.clone())
        .or(settings.academic_year)
        .unwrap_or(inferred_year);
    let xqm = query
        .as_ref()
        .and_then(|q| q.term_code.clone())
        .or(settings.term_code)
        .unwrap_or(inferred_term);
    let exam_type_id = query
        .as_ref()
        .and_then(|q| q.exam_type_id.clone())
        .unwrap_or_default();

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

    if let Err(err) = state.write_json_atomic(EXAMS_CACHE_FILE, &parsed).await {
        return ApiResponse::internal_error(err);
    }

    let count = parsed.items.len();
    if count == 0 {
        ApiResponse::ok(parsed, "当前学年学期暂无已公布的考试安排")
    } else {
        ApiResponse::ok(parsed, format!("考试安排同步成功，共 {} 场考试", count))
    }
}

pub async fn clear_cache(state: &AppState) -> Result<(), String> {
    state.remove_data_file(EXAMS_CACHE_FILE).await
}
