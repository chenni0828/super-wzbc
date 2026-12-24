use crate::features::account::models::AccountConnectionStatus;
use crate::features::account::service as account_service;
use crate::features::exams::models::{ExamsListResponse, ExamsQuery, EXAMS_PAGE_SIZE};
use crate::features::exams::repository as repo;
use crate::features::schedule::parser::infer_term_by_date;
use crate::features::schedule::repository as schedule_repo;
use crate::features::schedule::service::{default_settings, format_term_display};
use crate::shared::storage::AppState;
use crate::shared::time::{now_iso_shanghai, today_shanghai};
use crate::shared::ApiResponse;

pub fn jwxt_exam_index_url() -> String {
    crate::shared::school::active_school_manifest().jwxt_exam_index_url()
}

pub fn jwxt_exam_query_url() -> String {
    crate::shared::school::active_school_manifest().jwxt_exam_query_url()
}

async fn resolve_query(state: &AppState, query: Option<ExamsQuery>) -> (String, String, String) {
    let settings = schedule_repo::load_settings(&state.db)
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
    match repo::load_scope(&state.db, year, term, kind).await {
        Ok(Some(data)) => ApiResponse::ok(data, "已加载本地考试安排缓存"),
        Ok(None) => ApiResponse::empty(
            ExamsListResponse {
                semester_label: None,
                items: Vec::new(),
                last_synced_at: None,
                can_match_rescheduled: false,
            },
            "该学期尚未同步教务考试安排数据",
        ),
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

    let page_size = EXAMS_PAGE_SIZE.to_string();
    let mut pages = super::parser::ExamPages::default();
    let mut page = 1;
    let mut parsed = loop {
        let number = page.to_string();
        let form = [
            ("xnm", xnm.as_str()),
            ("xqm", xqm.as_str()),
            ("ksmcdmb_id", exam_type_id.as_str()),
            ("kch", ""),
            ("kc", ""),
            ("ksrq", ""),
            ("kkbm_id", ""),
            ("zd_fzdm", "N358105-xs"),
            ("page", number.as_str()),
            ("rows", page_size.as_str()),
            ("sidx", ""),
            ("sord", "asc"),
        ];

        let query_url = jwxt_exam_query_url();
        let index_url = jwxt_exam_index_url();
        let resp = match state
            .http
            .post_form(
                &query_url,
                &cookies,
                &form,
                Some(&index_url),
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
            return ApiResponse::session_expired(
                "教务会话已失效（HTTP 901），请前往个人中心重新登录",
            );
        }

        if resp.status != 200 {
            return ApiResponse::internal_error(format!(
                "教务考试安排接口返回异常状态码 HTTP {}",
                resp.status
            ));
        }

        match pages.push(&resp.body, now_iso_shanghai()) {
            Ok(Some(data)) => break data,
            Ok(None) if page < 100 => page += 1,
            Ok(None) => return ApiResponse::internal_error("考试分页超限，已保留原数据"),
            Err(err) => return ApiResponse::internal_error(err),
        }
    };
    let session = state.sessions.lock().await;
    if session.portal != version {
        return ApiResponse::internal_error("账号已切换，已丢弃旧会话的结果");
    }

    let count = parsed.items.len();
    let pending = parsed
        .items
        .iter()
        .filter(|item| item.starts_at.is_none() || item.ends_at.is_none())
        .count();
    let skipped = pages.row_count() - count;
    if skipped > 0 {
        if let Ok(Some(previous)) =
            repo::load_scope(&state.db, xnm.clone(), xqm.clone(), exam_type_id.clone()).await
        {
            let mut merged = parsed.items.clone();
            for previous_item in previous.items {
                let same_identity = previous_item.exam_number.is_some()
                    && merged.iter().any(|item| {
                        item.exam_number.is_some()
                            && item.exam_number == previous_item.exam_number
                    });
                if !same_identity && !merged.iter().any(|item| item.id == previous_item.id) {
                    merged.push(previous_item);
                }
            }
            parsed.items = merged;
            parsed.can_match_rescheduled = false;
        }
    }
    let term_display = format_term_display(&xnm, &xqm, parsed.semester_label.as_deref());
    if count == 0 && skipped > 0 {
        return match repo::load_scope(&state.db, xnm, xqm, exam_type_id).await {
            Ok(previous) => ApiResponse::ok(
                previous.unwrap_or(parsed),
                format!("{term_display} {skipped} 场考试时间待公布，未覆盖本地安排"),
            ),
            Err(err) => ApiResponse::internal_error(err),
        };
    }
    if let Err(err) = repo::save_scope(
        &state.db,
        xnm.clone(),
        xqm.clone(),
        exam_type_id.clone(),
        parsed.clone(),
    )
    .await
    {
        return ApiResponse::internal_error(err);
    }

    if skipped > 0 {
        let pending_summary = if pending > 0 {
            format!("，其中 {pending} 场考试时间待公布")
        } else {
            String::new()
        };
        ApiResponse::ok(
            parsed,
            format!("已同步 {count} 场{pending_summary}，跳过 {skipped} 条无法解析记录 · {term_display}"),
        )
    } else if pending > 0 {
        ApiResponse::ok(
            parsed,
            format!("已同步 {count} 场，其中 {pending} 场考试时间待公布 · {term_display}"),
        )
    } else if count == 0 {
        ApiResponse::ok(parsed, format!("{} 暂无已公布的考试安排", term_display))
    } else {
        ApiResponse::ok(
            parsed,
            format!("已同步 {} 考试安排，共 {} 场考试", term_display, count),
        )
    }
}

pub async fn clear_cache(state: &AppState) -> Result<(), String> {
    repo::clear_all(&state.db).await
}
