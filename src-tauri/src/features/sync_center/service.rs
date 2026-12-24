use crate::features::account::models::{AccountConnectionStatus, AccountState};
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

enum AccountSessionCheckResult {
    Healthy(String),
    Attention(String),
    Failed(String),
}

fn short_sub_session_label(service_id: &str, label: &str) -> String {
    match service_id {
        "jwxt" => "教务".to_string(),
        "electricity" => "电费/座位".to_string(),
        _ => label.trim_end_matches("会话").to_string(),
    }
}

fn summarize_account_session_check(
    provider_label: &str,
    res: ApiResponse<AccountState>,
) -> AccountSessionCheckResult {
    if !res.ok {
        return AccountSessionCheckResult::Failed(format!(
            "{provider_label}检查失败：{}",
            res.message
        ));
    }
    let Some(state) = res.data else {
        return AccountSessionCheckResult::Failed(format!(
            "{provider_label}检查失败：{}",
            res.message
        ));
    };

    let mut issues: Vec<String> = Vec::new();
    for sub in &state.sub_sessions {
        match sub.status {
            AccountConnectionStatus::Expired => issues.push(format!(
                "{}会话已失效",
                short_sub_session_label(&sub.service_id, &sub.label)
            )),
            AccountConnectionStatus::Error => issues.push(format!(
                "{}会话检测异常",
                short_sub_session_label(&sub.service_id, &sub.label)
            )),
            _ => {}
        }
    }

    if issues.is_empty() {
        return match state.status {
            AccountConnectionStatus::Authenticated | AccountConnectionStatus::Checking => {
                AccountSessionCheckResult::Healthy(format!("{provider_label}会话有效"))
            }
            AccountConnectionStatus::Expired => {
                AccountSessionCheckResult::Attention(format!("{provider_label}会话已失效"))
            }
            AccountConnectionStatus::Unauthenticated => {
                AccountSessionCheckResult::Attention(format!("{provider_label}未登录"))
            }
            AccountConnectionStatus::Error => {
                AccountSessionCheckResult::Attention(format!("{provider_label}会话检测异常"))
            }
        };
    }

    AccountSessionCheckResult::Attention(format!("{provider_label}：{}", issues.join("、")))
}

async fn run_account_session_check(
    state: &AppState,
    check_portal: bool,
    check_chaoxing: bool,
) -> AccountSessionCheckResult {
    let mut parts: Vec<String> = Vec::new();
    let mut has_attention = false;
    let mut has_failure = false;

    if check_portal {
        match summarize_account_session_check(
            "智慧门户",
            account_service::check_session(state, "portal").await,
        ) {
            AccountSessionCheckResult::Healthy(msg) => parts.push(msg),
            AccountSessionCheckResult::Attention(msg) => {
                has_attention = true;
                parts.push(msg);
            }
            AccountSessionCheckResult::Failed(msg) => {
                has_failure = true;
                parts.push(msg);
            }
        }
    }

    if check_chaoxing {
        match summarize_account_session_check(
            "学习通",
            account_service::check_session(state, "chaoxing").await,
        ) {
            AccountSessionCheckResult::Healthy(msg) => parts.push(msg),
            AccountSessionCheckResult::Attention(msg) => {
                has_attention = true;
                parts.push(msg);
            }
            AccountSessionCheckResult::Failed(msg) => {
                has_failure = true;
                parts.push(msg);
            }
        }
    }

    if parts.is_empty() {
        return AccountSessionCheckResult::Failed("未检测到已登录的校园账号".to_string());
    }

    let message = format!("账号会话检查：{}", parts.join("；"));
    if has_failure {
        AccountSessionCheckResult::Failed(message)
    } else if has_attention {
        AccountSessionCheckResult::Attention(message)
    } else {
        AccountSessionCheckResult::Healthy(message)
    }
}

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
    let policies = match state.db.read(repo::load_policies_on_conn).await {
        Ok(list) => list,
        Err(err) => return ApiResponse::internal_error(err),
    };
    let now = now_shanghai();
    let has_jwxt = state.vault.has_cookies("jwxt");
    let has_elec = state.vault.has_cookies("electricity");
    let has_chaoxing = state.vault.has_cookies("chaoxing");

    let mut report = DueCatchupReport {
        trigger: trigger.to_string(),
        ..Default::default()
    };

    for policy in policies {
        if !repo::is_policy_due(&policy, trigger, now) {
            report.skipped_modules.push(policy.module_id);
            continue;
        }

        let has_session = match policy.module_id.as_str() {
            "schedule" | "exams" => has_jwxt,
            "electricity" | "library_seat" => has_elec,
            "tasks_full" => has_chaoxing,
            "account_session_check" => has_jwxt || has_elec || has_chaoxing,
            _ => false,
        };
        if !has_session {
            // 定时器每分钟触发，未登录时不重复写入相同的跳过记录。
            if trigger == "timer" {
                report.skipped_modules.push(policy.module_id);
                continue;
            }
            let mid = policy.module_id.clone();
            let skip_message = if policy.module_id == "account_session_check" {
                "本机未登录校园账号，已跳过会话检查"
            } else {
                "本机未登录对应校园账号，已跳过自动获取"
            };
            let _ = state
                .db
                .write_tx(move |tx| {
                    repo::append_sync_log_on_tx(tx, "local_fetch", &mid, "skipped", skip_message)
                })
                .await;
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
                (if res.ok { "ok" } else { "error" }, res.ok, res.message)
            }
            "account_session_check" => {
                match run_account_session_check(state, has_jwxt || has_elec, has_chaoxing).await {
                    AccountSessionCheckResult::Healthy(msg) => ("ok", true, msg),
                    AccountSessionCheckResult::Attention(msg) => ("attention", true, msg),
                    AccountSessionCheckResult::Failed(msg) => ("error", false, msg),
                }
            }
            _ => ("error", false, "未知同步模块".to_string()),
        };

        let mid = policy.module_id.clone();
        let msg_clone = message.clone();
        let _ = state
            .db
            .write_tx(move |tx| repo::mark_policy_run_on_tx(tx, &mid, status, &msg_clone))
            .await;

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
