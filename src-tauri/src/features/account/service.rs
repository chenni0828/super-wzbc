use crate::features::account::models::{
    AccountConnectionStatus, AccountState, LogoutAccountInput, SubServiceSession,
    WebViewLoginInput,
};
use crate::features::account::webview_auth::{
    self, ChaoxingWebViewOutcome, PortalWebViewOutcome, VerifiedPortalCapture,
};
use crate::features::electricity::service as electricity_service;
use crate::features::exams::service as exams_service;
use crate::features::schedule::parser::StudentProfileInfo;
use crate::features::schedule::service as schedule_service;
use crate::features::tasks::service as tasks_service;
use crate::shared::storage::AppState;
use crate::shared::time::now_iso_shanghai;
use crate::shared::vault::find_cookie_value;
use crate::shared::ApiResponse;
use serde::{Deserialize, Serialize};
use tauri::AppHandle;

pub const ACCOUNT_META_FILE: &str = "account_meta.json";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredAccountMeta {
    portal: AccountState,
    chaoxing: AccountState,
    #[serde(default)]
    clear_portal_webview_next: bool,
    #[serde(default)]
    clear_chaoxing_webview_next: bool,
}

pub fn default_portal_state() -> AccountState {
    AccountState {
        provider_id: "portal".to_string(),
        status: AccountConnectionStatus::Unauthenticated,
        account_identifier: None,
        display_name: None,
        class_name: None,
        major_name: None,
        last_verified_at: None,
        status_detail: None,
        sub_sessions: vec![
            SubServiceSession {
                service_id: "jwxt".to_string(),
                label: "教务会话".to_string(),
                host: "eas.wzbc.edu.cn".to_string(),
                status: AccountConnectionStatus::Unauthenticated,
                detail: None,
            },
            SubServiceSession {
                service_id: "electricity".to_string(),
                label: "电费会话".to_string(),
                host: "qd.wzbc.edu.cn".to_string(),
                status: AccountConnectionStatus::Unauthenticated,
                detail: None,
            },
        ],
    }
}

pub fn default_chaoxing_state() -> AccountState {
    AccountState {
        provider_id: "chaoxing".to_string(),
        status: AccountConnectionStatus::Unauthenticated,
        account_identifier: None,
        display_name: None,
        class_name: None,
        major_name: None,
        last_verified_at: None,
        status_detail: None,
        sub_sessions: Vec::new(),
    }
}

async fn load_meta(state: &AppState) -> StoredAccountMeta {
    state
        .read_json::<StoredAccountMeta>(ACCOUNT_META_FILE)
        .await
        .ok()
        .flatten()
        .unwrap_or_else(|| StoredAccountMeta {
            portal: default_portal_state(),
            chaoxing: default_chaoxing_state(),
            clear_portal_webview_next: false,
            clear_chaoxing_webview_next: false,
        })
}

async fn save_meta(state: &AppState, meta: &StoredAccountMeta) -> Result<(), String> {
    state.write_json_atomic(ACCOUNT_META_FILE, meta).await
}

fn recompute_portal_overall(portal: &mut AccountState) {
    let any_auth = portal
        .sub_sessions
        .iter()
        .any(|s| s.status == AccountConnectionStatus::Authenticated);
    let any_expired = portal
        .sub_sessions
        .iter()
        .any(|s| s.status == AccountConnectionStatus::Expired);
    let any_error = portal
        .sub_sessions
        .iter()
        .any(|s| s.status == AccountConnectionStatus::Error);

    if any_auth {
        portal.status = AccountConnectionStatus::Authenticated;
        let missing_elec = portal.sub_sessions.iter().any(|s| {
            s.service_id == "electricity"
                && s.status != AccountConnectionStatus::Authenticated
        });
        let missing_jwxt = portal.sub_sessions.iter().any(|s| {
            s.service_id == "jwxt" && s.status != AccountConnectionStatus::Authenticated
        });
        portal.status_detail = if missing_elec {
            Some("教务会话有效；电费会话尚未激活或已过期，可在校园网下补充授权".to_string())
        } else if missing_jwxt {
            Some("电费会话有效；教务会话尚未激活，请重新授权智慧门户".to_string())
        } else {
            None
        };
    } else if any_expired {
        portal.status = AccountConnectionStatus::Expired;
        portal.status_detail = Some("智慧门户会话已失效，请重新授权登录".to_string());
    } else if any_error {
        portal.status = AccountConnectionStatus::Error;
    } else {
        portal.status = AccountConnectionStatus::Unauthenticated;
        portal.status_detail = None;
    }
}

/// 供教务/电费模块在同步成功或遇到失效码时同步更新子服务状态。
pub async fn update_portal_subsession(
    state: &AppState,
    service_id: &str,
    status: AccountConnectionStatus,
    detail: Option<String>,
    profile: Option<&StudentProfileInfo>,
) -> Result<AccountState, String> {
    let mut meta = load_meta(state).await;
    if let Some(sub) = meta
        .portal
        .sub_sessions
        .iter_mut()
        .find(|s| s.service_id == service_id)
    {
        sub.status = status;
        sub.detail = detail;
    }
    apply_student_profile(&mut meta.portal, profile);
    meta.portal.last_verified_at = Some(now_iso_shanghai());
    recompute_portal_overall(&mut meta.portal);
    save_meta(state, &meta).await?;
    Ok(meta.portal)
}

/// 供学习通模块同步更新会话状态。
pub async fn update_chaoxing_status(
    state: &AppState,
    status: AccountConnectionStatus,
    detail: Option<String>,
) -> Result<AccountState, String> {
    let mut meta = load_meta(state).await;
    meta.chaoxing.status = status;
    meta.chaoxing.status_detail = detail;
    meta.chaoxing.last_verified_at = Some(now_iso_shanghai());
    save_meta(state, &meta).await?;
    Ok(meta.chaoxing)
}

/// 仅将已通过真实验证的智慧门户捕获结果落盘到加密保险库与元信息，绝不污染未捕获的子会话状态。
/// 若新验真学号（xsxx.XH）与本地已存学号不同，自动清理旧账号的课表/考试/电费缓存与旧电费会话，防止跨账号静默混用。
pub async fn persist_verified_portal_capture(
    state: &AppState,
    captured: VerifiedPortalCapture,
) -> Result<AccountState, String> {
    let mut meta = load_meta(state).await;

    let switched_account = match (
        meta.portal.account_identifier.as_deref(),
        captured
            .jwxt_profile
            .as_ref()
            .and_then(|p| p.student_id.as_deref()),
    ) {
        (Some(old_id), Some(new_id)) => old_id != new_id,
        _ => false,
    };

    if switched_account {
        let _ = schedule_service::clear_cache(state).await;
        let _ = exams_service::clear_cache(state).await;
        let _ = electricity_service::clear_cache(state).await;
        if captured.electricity_cookies.is_none() {
            let _ = state.vault.clear_cookies("electricity");
            set_sub(
                &mut meta.portal,
                "electricity",
                AccountConnectionStatus::Unauthenticated,
                Some("检测到切换学号，旧账号电费会话已清除，请补充授权".to_string()),
            );
        }
        meta.portal.display_name = None;
        meta.portal.class_name = None;
        meta.portal.major_name = None;
    }

    if let Some(ref jwxt_cookies) = captured.jwxt_cookies {
        state.vault.save_cookies("jwxt", jwxt_cookies)?;
        set_sub(
            &mut meta.portal,
            "jwxt",
            AccountConnectionStatus::Authenticated,
            None,
        );
        apply_student_profile(&mut meta.portal, captured.jwxt_profile.as_ref());
    }
    if let Some(ref elec_cookies) = captured.electricity_cookies {
        state.vault.save_cookies("electricity", elec_cookies)?;
        set_sub(
            &mut meta.portal,
            "electricity",
            AccountConnectionStatus::Authenticated,
            None,
        );
    }

    meta.clear_portal_webview_next = false;
    meta.portal.last_verified_at = Some(now_iso_shanghai());
    recompute_portal_overall(&mut meta.portal);
    save_meta(state, &meta).await?;
    Ok(meta.portal)
}

pub async fn list_states(state: &AppState) -> ApiResponse<Vec<AccountState>> {
    let mut meta = load_meta(state).await;

    // 与加密保险库核对，防止手动删文件后仍展示已登录
    let has_jwxt = state.vault.has_cookies("jwxt");
    let has_elec = state.vault.has_cookies("electricity");
    let has_cx = state.vault.has_cookies("chaoxing");

    for sub in &mut meta.portal.sub_sessions {
        if sub.service_id == "jwxt"
            && !has_jwxt
            && sub.status == AccountConnectionStatus::Authenticated
        {
            sub.status = AccountConnectionStatus::Unauthenticated;
        }
        if sub.service_id == "electricity"
            && !has_elec
            && sub.status == AccountConnectionStatus::Authenticated
        {
            sub.status = AccountConnectionStatus::Unauthenticated;
        }
    }
    recompute_portal_overall(&mut meta.portal);

    if !has_cx && meta.chaoxing.status == AccountConnectionStatus::Authenticated {
        meta.chaoxing.status = AccountConnectionStatus::Unauthenticated;
    }

    let any_active = meta.portal.status != AccountConnectionStatus::Unauthenticated
        || meta.chaoxing.status != AccountConnectionStatus::Unauthenticated;
    let states = vec![meta.portal, meta.chaoxing];
    if any_active {
        ApiResponse::ok(states, "已加载账号会话状态")
    } else {
        ApiResponse::empty(states, "当前暂无已登录账号")
    }
}

pub async fn login_via_webview(
    app: &AppHandle,
    state: &AppState,
    input: WebViewLoginInput,
) -> ApiResponse<AccountState> {
    let meta = load_meta(state).await;

    match input.provider_id.as_str() {
        "portal" => {
            let only_electricity = input.target_sub_service.as_deref() == Some("electricity");
            let should_clear = !only_electricity
                && (meta.clear_portal_webview_next
                    || meta.portal.status == AccountConnectionStatus::Unauthenticated);
            let outcome = match webview_auth::run_portal_webview_login(
                app,
                state,
                only_electricity,
                should_clear,
            )
            .await
            {
                Ok(o) => o,
                Err(err) => return ApiResponse::internal_error(err),
            };

            match outcome {
                PortalWebViewOutcome::Cancelled => {
                    // 取消登录绝不写入 vault 或 account_meta，不污染原有状态与 lastVerifiedAt
                    ApiResponse::unauthenticated("已取消智慧门户授权登录，原有账号状态未改变")
                }
                PortalWebViewOutcome::Timeout => {
                    ApiResponse::unauthenticated("智慧门户授权登录超时，原有账号状态未改变")
                }
                PortalWebViewOutcome::Verified(captured) => {
                    let has_jwxt = captured.jwxt_cookies.is_some();
                    let has_elec = captured.electricity_cookies.is_some();
                    match persist_verified_portal_capture(state, captured).await {
                        Ok(portal_state) => {
                            let msg = match (has_jwxt, has_elec) {
                                (true, true) => "智慧门户授权成功（教务与电费会话均已验证）",
                                (true, false) => "教务会话已验证（电费会话可在校园网下补充授权）",
                                (false, true) => "电费会话已补充授权并验证成功",
                                (false, false) => "未捕获到已验证会话",
                            };
                            ApiResponse::ok(portal_state, msg)
                        }
                        Err(err) => ApiResponse::internal_error(err),
                    }
                }
            }
        }
        "chaoxing" => {
            let should_clear = meta.clear_chaoxing_webview_next
                || meta.chaoxing.status == AccountConnectionStatus::Unauthenticated;
            let outcome =
                match webview_auth::run_chaoxing_webview_login(app, state, should_clear).await {
                Ok(o) => o,
                Err(err) => return ApiResponse::internal_error(err),
            };

            match outcome {
                ChaoxingWebViewOutcome::Cancelled => {
                    ApiResponse::unauthenticated("已取消学习通授权登录，原有账号状态未改变")
                }
                ChaoxingWebViewOutcome::Timeout => {
                    ApiResponse::unauthenticated("学习通授权登录超时，原有账号状态未改变")
                }
                ChaoxingWebViewOutcome::Verified(cookies) => {
                    if let Err(err) = state.vault.save_cookies("chaoxing", &cookies) {
                        return ApiResponse::internal_error(err);
                    }

                    let mut next_meta = load_meta(state).await;
                    if let Some(uid) = find_cookie_value(&cookies, "_uid")
                        .or_else(|| find_cookie_value(&cookies, "UID"))
                    {
                        next_meta.chaoxing.account_identifier = Some(format!("UID {}", uid));
                    }
                    if let Some(raw_uname) = find_cookie_value(&cookies, "web_uname") {
                        if let Some(decoded) = decode_cookie_display_name(raw_uname) {
                            next_meta.chaoxing.display_name = Some(decoded);
                        }
                    }
                    next_meta.chaoxing.status = AccountConnectionStatus::Authenticated;
                    next_meta.chaoxing.status_detail = None;
                    next_meta.chaoxing.last_verified_at = Some(now_iso_shanghai());
                    next_meta.clear_chaoxing_webview_next = false;

                    if let Err(err) = save_meta(state, &next_meta).await {
                        return ApiResponse::internal_error(err);
                    }
                    ApiResponse::ok(next_meta.chaoxing, "学习通授权登录并验证成功")
                }
            }
        }
        other => ApiResponse::validation_error(format!("未知账号平台标识：{}", other)),
    }
}

pub async fn check_session(state: &AppState, provider_id: &str) -> ApiResponse<AccountState> {
    match provider_id {
        "portal" => check_portal_session(state).await,
        "chaoxing" => check_chaoxing_session(state).await,
        other => ApiResponse::validation_error(format!("未知账号平台标识：{}", other)),
    }
}

async fn check_portal_session(state: &AppState) -> ApiResponse<AccountState> {
    let mut meta = load_meta(state).await;

    // 1. 校验教务会话
    match schedule_service::fetch_jwxt_schedule_raw(state, None, None).await {
        Ok(schedule_service::JwxtFetchOutcome::Unauthenticated) => {
            set_sub(
                &mut meta.portal,
                "jwxt",
                AccountConnectionStatus::Unauthenticated,
                None,
            );
        }
        Ok(schedule_service::JwxtFetchOutcome::Expired) => {
            set_sub(
                &mut meta.portal,
                "jwxt",
                AccountConnectionStatus::Expired,
                Some("教务系统返回 HTTP 901，会话已失效".to_string()),
            );
        }
        Ok(schedule_service::JwxtFetchOutcome::Ok { parsed, .. }) => {
            set_sub(
                &mut meta.portal,
                "jwxt",
                AccountConnectionStatus::Authenticated,
                None,
            );
            apply_student_profile(&mut meta.portal, Some(&parsed.profile));
        }
        Err(err) => {
            set_sub(
                &mut meta.portal,
                "jwxt",
                AccountConnectionStatus::Error,
                Some(err),
            );
        }
    }

    // 2. 校验电费会话
    match electricity_service::probe_electricity_session(state).await {
        Ok(electricity_service::ElectricityProbeStatus::Unauthenticated) => {
            set_sub(
                &mut meta.portal,
                "electricity",
                AccountConnectionStatus::Unauthenticated,
                Some("未获取 PHPSESSID，可在校园网下点击补充授权".to_string()),
            );
        }
        Ok(electricity_service::ElectricityProbeStatus::Authenticated) => {
            set_sub(
                &mut meta.portal,
                "electricity",
                AccountConnectionStatus::Authenticated,
                None,
            );
        }
        Ok(electricity_service::ElectricityProbeStatus::Expired) => {
            set_sub(
                &mut meta.portal,
                "electricity",
                AccountConnectionStatus::Expired,
                Some("电费服务返回 code=2001，会话已失效".to_string()),
            );
        }
        Ok(electricity_service::ElectricityProbeStatus::Error(msg)) => {
            set_sub(
                &mut meta.portal,
                "electricity",
                AccountConnectionStatus::Error,
                Some(msg),
            );
        }
        Err(err) => {
            set_sub(
                &mut meta.portal,
                "electricity",
                AccountConnectionStatus::Error,
                Some(format!("无法连接电费服务（需校园网/VPN）：{}", err)),
            );
        }
    }

    recompute_portal_overall(&mut meta.portal);
    if meta.portal.status != AccountConnectionStatus::Unauthenticated {
        meta.portal.last_verified_at = Some(now_iso_shanghai());
    }
    if let Err(err) = save_meta(state, &meta).await {
        return ApiResponse::internal_error(err);
    }

    let msg = match meta.portal.status {
        AccountConnectionStatus::Authenticated => "智慧门户会话校验完成",
        AccountConnectionStatus::Expired => "智慧门户会话已失效，请重新授权登录",
        AccountConnectionStatus::Unauthenticated => "智慧门户尚未登录",
        _ => "智慧门户连接检测存在异常，请查看子会话提示",
    };
    ApiResponse::ok(meta.portal, msg)
}

async fn check_chaoxing_session(state: &AppState) -> ApiResponse<AccountState> {
    let mut meta = load_meta(state).await;
    match tasks_service::probe_chaoxing_session(state).await {
        Ok(tasks_service::ChaoxingProbeStatus::Unauthenticated) => {
            meta.chaoxing.status = AccountConnectionStatus::Unauthenticated;
            meta.chaoxing.status_detail = None;
        }
        Ok(tasks_service::ChaoxingProbeStatus::Authenticated) => {
            meta.chaoxing.status = AccountConnectionStatus::Authenticated;
            meta.chaoxing.status_detail = None;
        }
        Ok(tasks_service::ChaoxingProbeStatus::Expired) => {
            meta.chaoxing.status = AccountConnectionStatus::Expired;
            meta.chaoxing.status_detail =
                Some("学习通返回未登录（code=-1），请重新扫码登录".to_string());
        }
        Err(err) => {
            meta.chaoxing.status = AccountConnectionStatus::Error;
            meta.chaoxing.status_detail = Some(err);
        }
    }

    if meta.chaoxing.status != AccountConnectionStatus::Unauthenticated {
        meta.chaoxing.last_verified_at = Some(now_iso_shanghai());
    }
    if let Err(err) = save_meta(state, &meta).await {
        return ApiResponse::internal_error(err);
    }

    let msg = match meta.chaoxing.status {
        AccountConnectionStatus::Authenticated => "学习通会话有效",
        AccountConnectionStatus::Expired => "学习通会话已失效，请重新扫码登录",
        AccountConnectionStatus::Unauthenticated => "学习通尚未登录",
        _ => "学习通会话检测异常",
    };
    ApiResponse::ok(meta.chaoxing, msg)
}

pub async fn logout(state: &AppState, input: LogoutAccountInput) -> ApiResponse<AccountState> {
    let mut meta = load_meta(state).await;
    match input.provider_id.as_str() {
        "portal" => {
            let _ = state.vault.clear_cookies("jwxt");
            let _ = state.vault.clear_cookies("electricity");
            let _ = schedule_service::clear_cache(state).await;
            let _ = exams_service::clear_cache(state).await;
            let _ = electricity_service::clear_cache(state).await;
            meta.portal = default_portal_state();
            meta.clear_portal_webview_next = true;
            if let Err(err) = save_meta(state, &meta).await {
                return ApiResponse::internal_error(err);
            }
            ApiResponse::ok(
                meta.portal,
                "已退出智慧门户并清除加密会话与课表/考试/电费缓存",
            )
        }
        "chaoxing" => {
            let _ = state.vault.clear_cookies("chaoxing");
            let _ = tasks_service::clear_cache(state).await;
            meta.chaoxing = default_chaoxing_state();
            meta.clear_chaoxing_webview_next = true;
            if let Err(err) = save_meta(state, &meta).await {
                return ApiResponse::internal_error(err);
            }
            ApiResponse::ok(meta.chaoxing, "已退出学习通并清除加密会话与任务缓存")
        }
        other => ApiResponse::validation_error(format!("未知账号平台标识：{}", other)),
    }
}

fn apply_student_profile(portal: &mut AccountState, profile: Option<&StudentProfileInfo>) {
    if let Some(p) = profile {
        if let Some(ref xh) = p.student_id {
            portal.account_identifier = Some(xh.clone());
        }
        if let Some(ref xm) = p.name {
            portal.display_name = Some(xm.clone());
        }
        if let Some(ref bj) = p.class_name {
            portal.class_name = Some(bj.clone());
        }
        if let Some(ref zy) = p.major_name {
            portal.major_name = Some(zy.clone());
        }
    }
}

fn set_sub(
    portal: &mut AccountState,
    service_id: &str,
    status: AccountConnectionStatus,
    detail: Option<String>,
) {
    if let Some(sub) = portal
        .sub_sessions
        .iter_mut()
        .find(|s| s.service_id == service_id)
    {
        sub.status = status;
        sub.detail = detail;
    }
}

fn decode_cookie_display_name(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let decoded = url::form_urlencoded::parse(format!("v={}", trimmed).as_bytes())
        .next()
        .map(|(_, v)| v.into_owned())
        .unwrap_or_else(|| trimmed.to_string());
    let clean = decoded.trim();
    if clean.is_empty() || clean.len() > 64 {
        None
    } else {
        Some(clean.to_string())
    }
}
