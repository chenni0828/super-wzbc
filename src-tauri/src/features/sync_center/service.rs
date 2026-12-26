use crate::features::account::models::AccountConnectionStatus;
use crate::features::account::service as account_service;
use crate::features::electricity::service as electricity_service;
use crate::features::exams::service as exams_service;
use crate::features::library_seat::service as library_seat_service;
use crate::features::schedule::service as schedule_service;
use crate::features::sync_center::models::{
    CloudSyncScopePreferences, DueCatchupReport, SyncCenterSnapshot, UpdateFetchPolicyInput,
};
use crate::features::sync_center::repository as repo;
use crate::features::tasks::service as tasks_service;
use crate::shared::storage::AppState;
use crate::shared::time::now_shanghai;
use crate::shared::ApiResponse;

const ALLOWED_FREQUENCIES: &[&str] = &[
    "daily_midnight",
    "every_login",
    "daily_first_login",
    "daily_first_open",
    "interval",
    "manual",
    "off",
];

const ALLOWED_INTERVAL_MINUTES: &[u32] = &[30, 60, 120, 360];

pub async fn get_snapshot(state: &AppState) -> ApiResponse<SyncCenterSnapshot> {
    match state.db.read(repo::load_snapshot_on_conn).await {
        Ok(snap) => ApiResponse::ok(snap, "已加载自动获取与同步配置"),
        Err(err) => ApiResponse::internal_error(err),
    }
}

pub async fn update_policy(
    state: &AppState,
    input: UpdateFetchPolicyInput,
) -> ApiResponse<SyncCenterSnapshot> {
    if !repo::is_module_supported(&input.module_id) {
        return ApiResponse::validation_error("当前学校不支持该获取模块");
    }
    if !ALLOWED_FREQUENCIES.contains(&input.frequency.as_str()) {
        return ApiResponse::validation_error("不支持的获取频率选项");
    }
    if input.frequency == "interval" {
        if input.module_id != "tasks_full" && input.module_id != "account_session_check" {
            return ApiResponse::validation_error("仅学习通待办与账号会话检查支持定时后台轮询间隔");
        }
        let mins = input.interval_minutes.unwrap_or(60);
        if !ALLOWED_INTERVAL_MINUTES.contains(&mins) {
            return ApiResponse::validation_error("定时后台轮询仅支持 30 / 60 / 120 / 360 分钟");
        }
    }
    if let Err(err) = state
        .db
        .write_tx(move |tx| repo::save_policy_on_tx(tx, &input))
        .await
    {
        return ApiResponse::internal_error(err);
    }
    get_snapshot(state).await
}

pub async fn update_cloud_preferences(
    state: &AppState,
    prefs: CloudSyncScopePreferences,
) -> ApiResponse<SyncCenterSnapshot> {
    if let Err(err) = state
        .db
        .write_tx(move |tx| {
            repo::ensure_space_sync_state(tx)?;
            repo::save_cloud_preferences_on_tx(tx, &prefs)
        })
        .await
    {
        return ApiResponse::internal_error(err);
    }
    get_snapshot(state).await
}

/// 执行所有到期的本机自动获取任务（支持休眠/离线/重启补取）。
/// 严格仅访问本地已登录校园会话，绝不触发 Appwrite 请求，不消耗任何云端额度。
pub async fn run_due_local_fetches(
    state: &AppState,
    trigger: &str,
) -> ApiResponse<DueCatchupReport> {
    // 登录返回、窗口恢复与定时器可能同时到达。串行后重新读策略，不重复抓取。
    let _operation = state.local_fetch_operation.lock().await;
    let mut policies = match state.db.read(repo::load_policies_on_conn).await {
        Ok(list) => list,
        Err(err) => return ApiResponse::internal_error(err),
    };
    let now = now_shanghai();
    // 获取待办本身已校验课程列表，账号验证排在最后复用本轮结果。
    policies.sort_by_key(|p| p.module_id == "account_session_check");
    let mut tasks_checked = None;
    let mut report = DueCatchupReport {
        trigger: trigger.to_string(),
        ..Default::default()
    };

    for policy in policies {
        if !repo::is_policy_due(&policy, trigger, now) {
            report.skipped_modules.push(policy.module_id);
            continue;
        }

        let key = policy.module_id.as_str();
        let service = match key {
            "schedule" | "exams" => "jwxt",
            "electricity" | "library_seat" => "electricity",
            "tasks_full" | "account_session_check" => "chaoxing",
            _ => continue,
        };
        let mut available = state.vault.has_cookies(service);
        if available && trigger != "manual" {
            // 仅读本地会话标记。特别是教务，失效后等待用户主动重新授权。
            let states = account_service::list_states(state).await.data.unwrap_or_default();
            let expired = states.iter().any(|account| {
                (account.provider_id == service && account.status == AccountConnectionStatus::Expired) ||
                account.sub_sessions.iter().any(|sub| sub.service_id == service && sub.status == AccountConnectionStatus::Expired)
            });
            available = !expired;
        }
        if !available {
            report.skipped_modules.push(policy.module_id);
            continue;
        }

        let (status, report_ok, message): (&str, bool, String) = match policy.module_id.as_str() {
            "schedule" => {
                let res = schedule_service::sync_from_jwxt(state, None).await;
                (if res.ok { "ok" } else { "error" }, res.ok, res.message)
            }
            "exams" => {
                let res = exams_service::refresh_exams(state, None).await;
                (if res.ok { "ok" } else { "error" }, res.ok, res.message)
            }
            "electricity" => {
                let res = electricity_service::refresh_electricity(state).await;
                (if res.ok { "ok" } else { "error" }, res.ok, res.message)
            }
            "library_seat" => {
                let res = library_seat_service::refresh_my_seat(state).await;
                (if res.ok { "ok" } else { "error" }, res.ok, res.message)
            }
            "tasks_full" => {
                let res = tasks_service::refresh_tasks(state).await;
                tasks_checked = Some(res.ok);
                (if res.ok { "ok" } else { "error" }, res.ok, res.message)
            }
            "account_session_check" => {
                if trigger == "chaoxing_login" || tasks_checked == Some(true) {
                    ("ok", true, "本次登录或待办获取已验证学习通账号".to_string())
                } else if tasks_checked.is_some() {
                    ("error", false, "本次待办获取失败，已跳过重复请求".to_string())
                } else {
                    let res = account_service::check_session(state, "chaoxing").await;
                    match res.data.map(|v| v.status) {
                        Some(AccountConnectionStatus::Authenticated) => ("ok", true, res.message),
                        Some(AccountConnectionStatus::Expired | AccountConnectionStatus::Unauthenticated) =>
                            ("attention", true, res.message),
                        _ => ("error", false, res.message),
                    }
                }
            }
            _ => ("error", false, "未知同步模块".to_string()),
        };

        let mid = policy.module_id.clone();
        let msg_clone = message.clone();
        if let Err(err) = state.db
            .write_tx(move |tx| repo::mark_policy_run_on_tx(tx, &mid, status, &msg_clone)).await {
            return ApiResponse::internal_error(err);
        }

        if report_ok {
            report.executed_modules.push(policy.module_id);
        } else {
            report.failed_modules.push(policy.module_id);
        }
    }

    let summary = format!(
        "本机调度完成：执行 {} 项，跳过 {} 项，失败 {} 项",
        report.executed_modules.len(),
        report.skipped_modules.len(),
        report.failed_modules.len()
    );
    ApiResponse::ok(report, summary)
}

pub async fn clear_logs(state: &AppState) -> ApiResponse<SyncCenterSnapshot> {
    if let Err(err) = state
        .db
        .write_tx(|tx| {
            tx.execute("DELETE FROM local_fetch_logs", [])
                .map_err(|e| format!("清理同步记录失败：{}", e))?;
            Ok(())
        })
        .await
    {
        return ApiResponse::internal_error(err);
    }
    get_snapshot(state).await
}
