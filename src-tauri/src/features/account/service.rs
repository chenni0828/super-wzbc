use crate::features::account::models::{
    AccountConnectionStatus, AccountState, AccountSyncInput, AccountSyncProgress,
    LogoutAccountInput, SubServiceSession, SyncOverallStatus, SyncStepProgress, SyncStepStatus,
    WebViewLoginInput,
};
use crate::features::account::repository::{self as repo, StoredAccountMeta};
use crate::features::account::webview_auth::{
    self, ChaoxingWebViewOutcome, PortalWebViewOutcome, VerifiedPortalCapture,
};
use crate::features::electricity::service as electricity_service;
use crate::features::exams::service as exams_service;
use crate::features::library_seat::service as library_seat_service;
use crate::features::schedule::parser::StudentProfileInfo;
use crate::features::schedule::service as schedule_service;
use crate::features::sync_center::repository as sync_center_repo;
use crate::features::tasks::service as tasks_service;
use crate::shared::db::active_owner_space_id;
use crate::shared::logger::log_info;
use crate::shared::storage::AppState;
use crate::shared::time::{now_iso_shanghai, now_shanghai, now_shanghai_ms};
use crate::shared::vault::find_cookie_value;
use crate::shared::{ApiCode, ApiResponse};
use rusqlite::{params, Connection};
use std::collections::HashSet;
use std::sync::{Arc, Mutex};
use tauri::AppHandle;

pub const ACCOUNT_SYNC_PROGRESS_EVENT: &str = "account://sync-progress";

pub fn default_portal_state() -> AccountState {
    let manifest = crate::shared::school::active_school_manifest();
    AccountState {
        provider_id: "portal".to_string(),
        status: AccountConnectionStatus::Unauthenticated,
        account_identifier: None,
        display_name: None,
        class_name: None,
        major_name: None,
        last_verified_at: None,
        status_detail: None,
        sub_sessions: manifest
            .providers
            .portal
            .sub_services
            .iter()
            .map(|s| SubServiceSession {
                service_id: s.service_id.clone(),
                label: s.label.clone(),
                host: s.host.clone(),
                status: AccountConnectionStatus::Unauthenticated,
                detail: None,
            })
            .collect(),
        recommended_sync_steps: None,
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
        recommended_sync_steps: None,
    }
}

/// 将存量账号元数据中的智慧门户子会话标签与域名对齐到最新版本，
/// 避免升级后仍停留在旧版文案（如「电费会话」未同步更新为「电费 / 座位会话」）。
pub(crate) fn sync_portal_subsession_metadata(portal: &mut AccountState) {
    let defaults = default_portal_state().sub_sessions;
    for def in defaults {
        if let Some(existing) = portal
            .sub_sessions
            .iter_mut()
            .find(|s| s.service_id == def.service_id)
        {
            existing.label = def.label;
            existing.host = def.host;
        } else {
            portal.sub_sessions.push(def);
        }
    }
}

async fn load_meta(state: &AppState) -> StoredAccountMeta {
    let mut meta = repo::load_meta(&state.db, default_portal_state, default_chaoxing_state)
        .await
        .ok()
        .flatten()
        .unwrap_or_else(|| StoredAccountMeta {
            portal: default_portal_state(),
            chaoxing: default_chaoxing_state(),
            clear_portal_webview_next: false,
            clear_chaoxing_webview_next: false,
        });
    sync_portal_subsession_metadata(&mut meta.portal);
    meta
}

async fn save_meta(state: &AppState, meta: &StoredAccountMeta) -> Result<(), String> {
    repo::save_meta(&state.db, meta.clone()).await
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
            Some("教务会话有效；校园服务会话（电费/座位）尚未激活或已过期，可点击补充授权".to_string())
        } else if missing_jwxt {
            Some("校园服务会话（电费/座位）有效；教务会话尚未激活，请重新授权智慧门户".to_string())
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
    let mut session = state.sessions.lock().await;
    session.portal += 1;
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
        let _ = library_seat_service::clear_cache(state).await;
        if captured.electricity_cookies.is_none() {
            let _ = state.vault.clear_cookies("electricity");
            set_sub(
                &mut meta.portal,
                "electricity",
                AccountConnectionStatus::Unauthenticated,
                Some("检测到切换学号，旧账号校园服务会话已清除，请补充授权".to_string()),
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

fn has_local_module_cache_on_conn(conn: &Connection, space: &str, module_id: &str) -> bool {
    let sql = match module_id {
        "schedule" => {
            "SELECT EXISTS(SELECT 1 FROM schedule_terms WHERE owner_space_id = ?1)
                 OR EXISTS(SELECT 1 FROM schedule_courses WHERE owner_space_id = ?1)"
        }
        "exams" => {
            "SELECT EXISTS(SELECT 1 FROM exam_terms WHERE owner_space_id = ?1)
                 OR EXISTS(SELECT 1 FROM exam_items WHERE owner_space_id = ?1)"
        }
        "electricity" => {
            "SELECT EXISTS(SELECT 1 FROM campus_snapshots WHERE owner_space_id = ?1 AND snapshot_type = 'electricity_summary')
                 OR EXISTS(SELECT 1 FROM electricity_summary WHERE id = 1 AND last_synced_at IS NOT NULL)"
        }
        "library_seat" => {
            "SELECT EXISTS(SELECT 1 FROM campus_snapshots WHERE owner_space_id = ?1 AND snapshot_type = 'library_seat_summary')
                 OR EXISTS(SELECT 1 FROM library_my_seat WHERE id = 1 AND my_seat_synced_at IS NOT NULL)"
        }
        "tasks_full" => {
            "SELECT EXISTS(SELECT 1 FROM task_sync_meta WHERE owner_space_id = ?1 AND sync_scope = 'full')
                 OR EXISTS(SELECT 1 FROM task_items WHERE owner_space_id = ?1)"
        }
        _ => return false,
    };
    conn.query_row(sql, params![space], |row| row.get::<_, bool>(0))
        .unwrap_or(false)
}

/// 根据本次登录是否首次授权、切换账号、本地缓存及自动获取策略，计算应立即带进度同步的模块列表。
pub fn compute_post_login_sync_steps_on_conn(
    conn: &Connection,
    provider_id: &str,
    only_electricity: bool,
    is_initial_or_switched: bool,
    has_jwxt: bool,
    has_elec: bool,
) -> Result<Vec<String>, String> {
    let space = active_owner_space_id(conn)?;
    let policies = sync_center_repo::load_policies_on_conn(conn)?;
    let now = now_shanghai();

    let (trigger, candidates): (&str, Vec<&str>) = match provider_id {
        "portal" if only_electricity => ("electricity_login", vec!["electricity", "library_seat"]),
        "portal" => {
            let mut list = Vec::new();
            if has_jwxt {
                list.push("schedule");
                list.push("exams");
            }
            if has_elec {
                list.push("electricity");
                list.push("library_seat");
            }
            ("portal_login", list)
        }
        "chaoxing" => ("chaoxing_login", vec!["tasks_full"]),
        _ => return Ok(Vec::new()),
    };

    let mut steps = Vec::new();
    for module_id in candidates {
        if !sync_center_repo::is_module_supported(module_id) {
            continue;
        }
        let has_cache = has_local_module_cache_on_conn(conn, &space, module_id);
        let due = policies
            .iter()
            .find(|p| p.module_id == module_id)
            .is_some_and(|p| sync_center_repo::is_policy_due(p, trigger, now));
        if is_initial_or_switched || !has_cache || due {
            steps.push(module_id.to_string());
        }
    }
    Ok(steps)
}

async fn record_sync_step_run(state: &AppState, module_id: &str, ok: bool, detail: &str) {
    let mid = module_id.to_string();
    let status = if ok { "ok" } else { "error" };
    let msg = detail.to_string();
    let _ = state
        .db
        .write_tx(move |tx| sync_center_repo::mark_policy_run_on_tx(tx, &mid, status, &msg))
        .await;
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
                    let had_prior_auth = if only_electricity {
                        meta.portal.sub_sessions.iter().any(|s| {
                            s.service_id == "electricity"
                                && s.status == AccountConnectionStatus::Authenticated
                        })
                    } else {
                        meta.portal.status != AccountConnectionStatus::Unauthenticated
                    };
                    let is_initial_or_switched = switched_account || !had_prior_auth;
                    match persist_verified_portal_capture(state, captured).await {
                        Ok(mut portal_state) => {
                            let has_jwxt_now = state.vault.has_cookies("jwxt");
                            let has_elec_now = state.vault.has_cookies("electricity");
                            let steps = state
                                .db
                                .read(move |conn| {
                                    compute_post_login_sync_steps_on_conn(
                                        conn,
                                        "portal",
                                        only_electricity,
                                        is_initial_or_switched,
                                        has_jwxt_now,
                                        has_elec_now,
                                    )
                                })
                                .await
                                .unwrap_or_default();
                            portal_state.recommended_sync_steps = Some(steps);
                            let msg = match (has_jwxt, has_elec) {
                                (true, true) => "智慧门户授权成功（教务与电费会话均已验证）",
                                (true, false) => "教务会话已验证（电费会话可点击补充授权）",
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
                ChaoxingWebViewOutcome::Verified(cookies, courses) => {
                    let mut session = state.sessions.lock().await;
                    session.chaoxing += 1;
                    let normalized_cookies = tasks_service::normalize_chaoxing_cookies(&cookies);
                    if let Err(err) = state.vault.save_cookies("chaoxing", &normalized_cookies) {
                        return ApiResponse::internal_error(err);
                    }

                    let mut next_meta = load_meta(state).await;
                    let next_uid = find_cookie_value(&normalized_cookies, "_uid")
                        .or_else(|| find_cookie_value(&normalized_cookies, "UID"))
                        .map(|uid| format!("UID {}", uid));
                    let switched_cx = match (
                        next_meta.chaoxing.account_identifier.as_deref(),
                        next_uid.as_deref(),
                    ) {
                        (Some(old_id), Some(new_id)) => old_id != new_id,
                        _ => false,
                    };
                    if switched_cx {
                        let _ = tasks_service::clear_cache(state).await;
                        next_meta.chaoxing.display_name = None;
                    }
                    if let Some(uid_label) = next_uid {
                        next_meta.chaoxing.account_identifier = Some(uid_label);
                    }
                    if let Some(raw_uname) = find_cookie_value(&normalized_cookies, "web_uname") {
                        if let Some(decoded) = decode_cookie_display_name(raw_uname) {
                            next_meta.chaoxing.display_name = Some(decoded);
                        }
                    }
                    next_meta.chaoxing.status = AccountConnectionStatus::Authenticated;
                    next_meta.chaoxing.status_detail = None;
                    next_meta.chaoxing.last_verified_at = Some(now_iso_shanghai());
                    next_meta.clear_chaoxing_webview_next = false;

                    let had_prior_cx_auth =
                        meta.chaoxing.status != AccountConnectionStatus::Unauthenticated;
                    let is_initial_or_switched = switched_cx || !had_prior_cx_auth;
                    if let Err(err) = save_meta(state, &next_meta).await {
                        return ApiResponse::internal_error(err);
                    }
                    session.verified_courses = Some((std::time::Instant::now(), courses));
                    drop(session);
                    let steps = state
                        .db
                        .read(move |conn| {
                            compute_post_login_sync_steps_on_conn(
                                conn,
                                "chaoxing",
                                false,
                                is_initial_or_switched,
                                false,
                                false,
                            )
                        })
                        .await
                        .unwrap_or_default();
                    let mut result_state = next_meta.chaoxing;
                    result_state.recommended_sync_steps = Some(steps);
                    ApiResponse::ok(result_state, "学习通授权登录并验证成功")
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
    let version = state.sessions.lock().await.portal;
    let schedule = schedule_service::fetch_jwxt_schedule_raw(state, None, None).await;
    let electricity = electricity_service::probe_electricity_session(state).await;
    let library_seat_fallback = if matches!(
        electricity,
        Ok(electricity_service::ElectricityProbeStatus::Error(_))
    ) {
        let qd_cookies = state.vault.load_cookies("electricity").unwrap_or_default();
        Some(library_seat_service::probe_library_seat_cookies(state, &qd_cookies).await)
    } else {
        None
    };
    let session = state.sessions.lock().await;
    if session.portal != version {
        return ApiResponse::internal_error("账号已切换，已丢弃旧会话的结果");
    }
    let mut meta = load_meta(state).await;
    match schedule {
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
    match electricity {
        Ok(electricity_service::ElectricityProbeStatus::Unauthenticated) => {
            set_sub(
                &mut meta.portal,
                "electricity",
                AccountConnectionStatus::Unauthenticated,
                Some("未获取 PHPSESSID，可点击补充授权".to_string()),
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
            if matches!(
                library_seat_fallback,
                Some(Ok(library_seat_service::LibrarySeatProbeStatus::Authenticated))
            ) {
                set_sub(
                    &mut meta.portal,
                    "electricity",
                    AccountConnectionStatus::Authenticated,
                    Some(format!("座位服务可用（电费提示：{}）", msg)),
                );
            } else {
                set_sub(
                    &mut meta.portal,
                    "electricity",
                    AccountConnectionStatus::Error,
                    Some(msg),
                );
            }
        }
        Err(err) => {
            set_sub(
                &mut meta.portal,
                "electricity",
                AccountConnectionStatus::Error,
                Some(format!("无法连接电费服务，请检查网络后重试：{}", err)),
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
    let version = state.sessions.lock().await.chaoxing;
    let outcome = tasks_service::probe_chaoxing_session(state).await;
    let session = state.sessions.lock().await;
    if session.chaoxing != version {
        return ApiResponse::internal_error("账号已切换，已丢弃旧会话的结果");
    }
    let mut meta = load_meta(state).await;
    match outcome {
        Ok(tasks_service::ChaoxingProbeStatus::Unauthenticated) => {
            meta.chaoxing.status = AccountConnectionStatus::Unauthenticated;
            meta.chaoxing.status_detail = None;
        }
        Ok(tasks_service::ChaoxingProbeStatus::Authenticated(_)) => {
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
    let mut session = state.sessions.lock().await;
    let mut meta = load_meta(state).await;
    match input.provider_id.as_str() {
        "portal" => {
            session.portal += 1;
            let _ = state.vault.clear_cookies("jwxt");
            let _ = state.vault.clear_cookies("electricity");
            let _ = schedule_service::clear_cache(state).await;
            let _ = exams_service::clear_cache(state).await;
            let _ = electricity_service::clear_cache(state).await;
            let _ = library_seat_service::clear_cache(state).await;
            meta.portal = default_portal_state();
            meta.clear_portal_webview_next = true;
            if let Err(err) = save_meta(state, &meta).await {
                return ApiResponse::internal_error(err);
            }
            log_info("account", "已退出智慧门户并清理关联缓存与会话");
            ApiResponse::ok(
                meta.portal,
                "已退出智慧门户并清除加密会话与课表/考试/电费/座位缓存",
            )
        }
        "chaoxing" => {
            session.chaoxing += 1;
            session.verified_courses = None;
            let _ = state.vault.clear_cookies("chaoxing");
            let _ = tasks_service::clear_cache(state).await;
            meta.chaoxing = default_chaoxing_state();
            meta.clear_chaoxing_webview_next = true;
            if let Err(err) = save_meta(state, &meta).await {
                return ApiResponse::internal_error(err);
            }
            log_info("account", "已退出学习通并清理关联缓存与会话");
            ApiResponse::ok(meta.chaoxing, "已退出学习通并清除加密会话与任务缓存")
        }
        other => ApiResponse::validation_error(format!("未知账号平台标识：{}", other)),
    }
}

/// 当桌面端 WebView2 隔离目录因窗口刚关闭短暂占用而未能立即删除时，写入最小元信息标记下次打开自动清缓存。
pub async fn mark_all_webviews_clear_next(state: &AppState) -> Result<(), String> {
    let meta = StoredAccountMeta {
        portal: default_portal_state(),
        chaoxing: default_chaoxing_state(),
        clear_portal_webview_next: true,
        clear_chaoxing_webview_next: true,
    };
    save_meta(state, &meta).await
}

/// 查询智慧门户关联 WebView（含官方座位页）是否需要在下次加载前强制清理旧会话。
pub async fn needs_portal_webview_clear(state: &AppState) -> bool {
    load_meta(state).await.clear_portal_webview_next
}

/// 在智慧门户关联 WebView 完成强制清理后复位待清理标记。
pub async fn mark_portal_webview_cleared(state: &AppState) -> Result<(), String> {
    let mut meta = load_meta(state).await;
    if !meta.clear_portal_webview_next {
        return Ok(());
    }
    meta.clear_portal_webview_next = false;
    save_meta(state, &meta).await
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

/// 根据所有步骤状态与子进度计算 0..=100 的实时总进度百分比。
pub fn compute_sync_percent(steps: &[SyncStepProgress]) -> u8 {
    if steps.is_empty() {
        return 100;
    }
    let all_finished = steps.iter().all(|s| {
        matches!(
            s.status,
            SyncStepStatus::Succeeded | SyncStepStatus::Skipped | SyncStepStatus::Failed
        )
    });
    if all_finished {
        return 100;
    }

    let step_weight = 100.0 / (steps.len() as f64);
    let mut sum = 0.0;
    for step in steps {
        let ratio = match step.status {
            SyncStepStatus::Pending => 0.0,
            SyncStepStatus::Running => match (step.current, step.total) {
                (Some(cur), Some(tot)) if tot > 0 => {
                    let frac = (cur as f64 / tot as f64).clamp(0.0, 1.0);
                    0.1 + 0.85 * frac
                }
                (Some(cur), None) if cur > 0 => {
                    // 翻页类未知总数任务按平滑渐近曲线推进，避免长时间停在固定值
                    (0.25 + 0.65 * (1.0 - 1.0 / (1.0 + (cur as f64) * 0.35))).clamp(0.25, 0.9)
                }
                _ => 0.25,
            },
            SyncStepStatus::Succeeded | SyncStepStatus::Skipped | SyncStepStatus::Failed => 1.0,
        };
        sum += step_weight * ratio;
    }

    (sum.round() as u8).clamp(0, 99)
}

/// 根据所有步骤状态归并整体同步状态。
pub fn compute_sync_overall_status(steps: &[SyncStepProgress]) -> SyncOverallStatus {
    if steps
        .iter()
        .any(|s| matches!(s.status, SyncStepStatus::Pending | SyncStepStatus::Running))
    {
        return SyncOverallStatus::Running;
    }
    let succeeded = steps
        .iter()
        .filter(|s| s.status == SyncStepStatus::Succeeded)
        .count();
    let failed = steps
        .iter()
        .filter(|s| s.status == SyncStepStatus::Failed)
        .count();
    let skipped = steps
        .iter()
        .filter(|s| s.status == SyncStepStatus::Skipped)
        .count();

    if failed == 0 {
        if succeeded > 0 {
            SyncOverallStatus::Completed
        } else if skipped > 0 {
            SyncOverallStatus::Partial
        } else {
            SyncOverallStatus::Completed
        }
    } else if succeeded > 0 {
        SyncOverallStatus::Partial
    } else {
        SyncOverallStatus::Failed
    }
}

fn build_sync_summary(provider_name: &str, steps: &[SyncStepProgress]) -> String {
    if let Some(running) = steps.iter().find(|s| s.status == SyncStepStatus::Running) {
        return running.detail.clone();
    }
    let succeeded = steps
        .iter()
        .filter(|s| s.status == SyncStepStatus::Succeeded)
        .count();
    let failed = steps
        .iter()
        .filter(|s| s.status == SyncStepStatus::Failed)
        .count();
    let skipped = steps
        .iter()
        .filter(|s| s.status == SyncStepStatus::Skipped)
        .count();

    if failed == 0 && skipped == 0 {
        format!("{}数据同步完成", provider_name)
    } else if failed == 0 && succeeded > 0 {
        format!(
            "{}同步完成（{} 项已更新，{} 项已跳过）",
            provider_name, succeeded, skipped
        )
    } else if succeeded > 0 {
        format!(
            "{}部分同步完成（{} 项成功，{} 项失败）",
            provider_name, succeeded, failed
        )
    } else if failed > 0 {
        format!("{}数据同步失败，可点击重试", provider_name)
    } else {
        format!("{}暂无可同步的数据项", provider_name)
    }
}

fn build_initial_sync_steps(
    provider_id: &str,
    filter_ids: Option<&[String]>,
) -> Option<(&'static str, Vec<SyncStepProgress>)> {
    let (provider_name, all_defs): (&'static str, Vec<(&'static str, &'static str)>) =
        match provider_id {
            "portal" => (
                "智慧门户",
                vec![
                    ("schedule", "教务课表"),
                    ("exams", "考试安排"),
                    ("electricity", "宿舍电费"),
                    ("library_seat", "图书馆座位"),
                ],
            ),
            "chaoxing" => (
                "学习通",
                vec![("tasks_full", "全部课程待办")],
            ),
            _ => return None,
        };

    let allowed: Option<HashSet<&str>> = filter_ids.and_then(|ids| {
        let set: HashSet<&str> = ids
            .iter()
            .map(String::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .collect();
        if set.is_empty() {
            None
        } else {
            Some(set)
        }
    });

    let steps: Vec<SyncStepProgress> = all_defs
        .into_iter()
        .filter(|(id, _)| sync_center_repo::is_module_supported(id))
        .filter(|(id, _)| allowed.as_ref().map(|set| set.contains(id)).unwrap_or(true))
        .map(|(id, label)| SyncStepProgress {
            id: id.to_string(),
            label: label.to_string(),
            status: SyncStepStatus::Pending,
            detail: "等待开始".to_string(),
            current: None,
            total: None,
        })
        .collect();

    if steps.is_empty() {
        return None;
    }

    Some((provider_name, steps))
}

/// 登录后按平台自动同步数据，并通过纯回调实时上报各模块与子任务进度（Windows 与 Android 共用）。
pub async fn sync_provider_data_with_progress(
    state: &AppState,
    input: AccountSyncInput,
    on_progress: Arc<dyn Fn(&AccountSyncProgress) + Send + Sync>,
) -> ApiResponse<AccountSyncProgress> {
    let provider_id = input.provider_id.trim();
    let Some((provider_name, initial_steps)) =
        build_initial_sync_steps(provider_id, input.step_ids.as_deref())
    else {
        return ApiResponse::validation_error(format!(
            "不支持同步该账号平台或步骤配置无效：{}",
            input.provider_id
        ));
    };

    let sync_id = format!("sync-{}-{}", provider_id, now_shanghai_ms());
    let progress_state = Arc::new(Mutex::new(AccountSyncProgress {
        sync_id,
        provider_id: provider_id.to_string(),
        provider_name: provider_name.to_string(),
        status: SyncOverallStatus::Running,
        percent: 0,
        summary: format!("准备同步{}数据…", provider_name),
        steps: initial_steps,
        updated_at: now_iso_shanghai(),
    }));

    let emit_snapshot = {
        let progress_state = Arc::clone(&progress_state);
        let on_progress = Arc::clone(&on_progress);
        Arc::new(move || {
            let snapshot = {
                let mut guard = progress_state.lock().unwrap_or_else(|e| e.into_inner());
                guard.percent = compute_sync_percent(&guard.steps);
                guard.status = compute_sync_overall_status(&guard.steps);
                guard.summary = build_sync_summary(&guard.provider_name, &guard.steps);
                guard.updated_at = now_iso_shanghai();
                guard.clone()
            };
            on_progress(&snapshot);
        })
    };

    let update_step = {
        let progress_state = Arc::clone(&progress_state);
        let emit_snapshot = Arc::clone(&emit_snapshot);
        Arc::new(
            move |step_id: &str,
                  status: SyncStepStatus,
                  detail: String,
                  current: Option<u32>,
                  total: Option<u32>| {
                {
                    let mut guard = progress_state.lock().unwrap_or_else(|e| e.into_inner());
                    if let Some(step) = guard.steps.iter_mut().find(|s| s.id == step_id) {
                        step.status = status;
                        step.detail = detail;
                        step.current = current;
                        step.total = total;
                    }
                }
                emit_snapshot();
            },
        )
    };

    // 与本机自动获取调度器互斥，防止登录后全量同步与前台/定时器并发重复抓取。
    let _local_fetch_guard = state.local_fetch_operation.lock().await;

    emit_snapshot();

    let step_order: Vec<String> = {
        let guard = progress_state.lock().unwrap_or_else(|e| e.into_inner());
        guard.steps.iter().map(|s| s.id.clone()).collect()
    };

    match provider_id {
        "portal" => {
            let has_jwxt = state.vault.has_cookies("jwxt");
            let has_elec = state.vault.has_cookies("electricity");

            for step_id in step_order {
                match step_id.as_str() {
                    "schedule" => {
                        if !has_jwxt {
                            update_step(
                                "schedule",
                                SyncStepStatus::Skipped,
                                "教务会话未授权，已跳过".to_string(),
                                None,
                                None,
                            );
                            continue;
                        }
                        update_step(
                            "schedule",
                            SyncStepStatus::Running,
                            "正在获取本学期课表…".to_string(),
                            None,
                            None,
                        );
                        let res = schedule_service::sync_from_jwxt(state, None).await;
                        record_sync_step_run(state, "schedule", res.ok, &res.message).await;
                        if res.ok {
                            update_step(
                                "schedule",
                                SyncStepStatus::Succeeded,
                                res.message,
                                None,
                                None,
                            );
                        } else {
                            update_step(
                                "schedule",
                                SyncStepStatus::Failed,
                                res.message,
                                None,
                                None,
                            );
                        }
                    }
                    "exams" => {
                        if !has_jwxt {
                            update_step(
                                "exams",
                                SyncStepStatus::Skipped,
                                "教务会话未授权，已跳过".to_string(),
                                None,
                                None,
                            );
                            continue;
                        }
                        update_step(
                            "exams",
                            SyncStepStatus::Running,
                            "正在查询本学期考试安排…".to_string(),
                            None,
                            None,
                        );
                        let res = exams_service::refresh_exams(state, None).await;
                        record_sync_step_run(state, "exams", res.ok, &res.message).await;
                        if res.ok {
                            update_step(
                                "exams",
                                SyncStepStatus::Succeeded,
                                res.message,
                                None,
                                None,
                            );
                        } else {
                            update_step(
                                "exams",
                                SyncStepStatus::Failed,
                                res.message,
                                None,
                                None,
                            );
                        }
                    }
                    "electricity" => {
                        if !has_elec {
                            update_step(
                                "electricity",
                                SyncStepStatus::Skipped,
                                "电费会话未授权，可在个人中心补充授权".to_string(),
                                None,
                                None,
                            );
                            continue;
                        }
                        update_step(
                            "electricity",
                            SyncStepStatus::Running,
                            "正在连接宿舍电费服务…".to_string(),
                            None,
                            None,
                        );
                        let step_updater = Arc::clone(&update_step);
                        let res = electricity_service::refresh_electricity_with_progress(
                            state,
                            move |cur, tot, msg| {
                                step_updater(
                                    "electricity",
                                    SyncStepStatus::Running,
                                    msg,
                                    cur,
                                    tot,
                                );
                            },
                        )
                        .await;
                        if res.ok {
                            let detail_msg = match res.data.as_ref() {
                                Some(detail) => match detail.summary.remaining_kwh {
                                    Some(kwh) => format!(
                                        "剩余 {:.1} 度，充值记录 {} 条",
                                        kwh,
                                        detail.recharge_records.len()
                                    ),
                                    None => res.message.clone(),
                                },
                                None => res.message.clone(),
                            };
                            record_sync_step_run(state, "electricity", true, &detail_msg).await;
                            update_step(
                                "electricity",
                                SyncStepStatus::Succeeded,
                                detail_msg,
                                None,
                                None,
                            );
                        } else {
                            record_sync_step_run(state, "electricity", false, &res.message).await;
                            update_step(
                                "electricity",
                                SyncStepStatus::Failed,
                                res.message,
                                None,
                                None,
                            );
                        }
                    }
                    "library_seat" => {
                        if !has_elec {
                            update_step(
                                "library_seat",
                                SyncStepStatus::Skipped,
                                "校园服务会话未授权，可在个人中心补充授权".to_string(),
                                None,
                                None,
                            );
                            continue;
                        }
                        update_step(
                            "library_seat",
                            SyncStepStatus::Running,
                            "正在同步我的图书馆固定座位与今日签到状态…".to_string(),
                            None,
                            None,
                        );
                        let res = library_seat_service::refresh_my_seat(state).await;
                        record_sync_step_run(state, "library_seat", res.ok, &res.message).await;
                        if res.ok {
                            update_step(
                                "library_seat",
                                SyncStepStatus::Succeeded,
                                res.message,
                                None,
                                None,
                            );
                        } else {
                            update_step(
                                "library_seat",
                                SyncStepStatus::Failed,
                                res.message,
                                None,
                                None,
                            );
                        }
                    }
                    _ => {}
                }
            }
        }
        "chaoxing" => {
            let has_cx = state.vault.has_cookies("chaoxing");
            let mut chaoxing_session_invalid = false;

            for step_id in step_order {
                match step_id.as_str() {
                    "tasks_full" => {
                        if !has_cx || chaoxing_session_invalid {
                            update_step(
                                "tasks_full",
                                SyncStepStatus::Skipped,
                                "学习通会话未生效，已跳过全课程同步".to_string(),
                                None,
                                None,
                            );
                            continue;
                        }
                        update_step(
                            "tasks_full",
                            SyncStepStatus::Running,
                            "正在拉取本学期在修课程…".to_string(),
                            None,
                            None,
                        );
                        let step_updater = Arc::clone(&update_step);
                        let res = tasks_service::refresh_tasks_with_progress(
                            state,
                            Arc::new(move |cur, tot, msg| {
                                step_updater(
                                    "tasks_full",
                                    SyncStepStatus::Running,
                                    msg,
                                    cur,
                                    tot,
                                );
                            }),
                        )
                        .await;
                        record_sync_step_run(state, "tasks_full", res.ok, &res.message).await;
                        if res.ok {
                            record_sync_step_run(
                                state,
                                "account_session_check",
                                true,
                                "本次登录同步已验证学习通账号",
                            )
                            .await;
                            update_step(
                                "tasks_full",
                                SyncStepStatus::Succeeded,
                                res.message,
                                None,
                                None,
                            );
                        } else {
                            if matches!(
                                res.code,
                                ApiCode::SessionExpired | ApiCode::Unauthenticated
                            ) {
                                chaoxing_session_invalid = true;
                            }
                            update_step(
                                "tasks_full",
                                SyncStepStatus::Failed,
                                res.message,
                                None,
                                None,
                            );
                        }
                    }
                    _ => {}
                }
            }
        }
        _ => {}
    }

    let final_snapshot = {
        let mut guard = progress_state.lock().unwrap_or_else(|e| e.into_inner());
        guard.percent = compute_sync_percent(&guard.steps);
        guard.status = compute_sync_overall_status(&guard.steps);
        guard.summary = build_sync_summary(&guard.provider_name, &guard.steps);
        guard.updated_at = now_iso_shanghai();
        guard.clone()
    };
    on_progress(&final_snapshot);

    log_info(
        "account.sync",
        format!(
            "provider={} status={:?} summary={}",
            final_snapshot.provider_id, final_snapshot.status, final_snapshot.summary
        ),
    );
    let msg = final_snapshot.summary.clone();
    ApiResponse::ok(final_snapshot, msg)
}
