use crate::features::electricity::service as electricity_service;
use crate::features::exams::service as exams_service;
use crate::features::library_seat::service as library_seat_service;
use crate::features::schedule::service as schedule_service;
use crate::features::sync_center::models::{
    CloudSyncScopePreferences, DueCatchupReport, SyncCenterSnapshot, UpdateFetchPolicyInput,
};
use crate::features::sync_center::repository as repo;
use crate::features::tasks::{models::TaskSyncScope, service as tasks_service};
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

const ALLOWED_CHAOXING_INTERVALS: &[u32] = &[30, 60, 120, 360];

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
    if !ALLOWED_FREQUENCIES.contains(&input.frequency.as_str()) {
        return ApiResponse::validation_error("不支持的获取频率选项");
    }
    if input.frequency == "interval" {
        if !matches!(input.module_id.as_str(), "tasks_near" | "tasks_full") {
            return ApiResponse::validation_error("仅学习通待办支持定时后台轮询间隔");
        }
        let mins = input.interval_minutes.unwrap_or(60);
        if !ALLOWED_CHAOXING_INTERVALS.contains(&mins) {
            return ApiResponse::validation_error("学习通后台刷新仅支持 30 / 60 / 120 / 360 分钟");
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
    mut prefs: CloudSyncScopePreferences,
) -> ApiResponse<SyncCenterSnapshot> {
    // 个人题库在开启云同步后默认启用；其余校园类可选项目完全遵循用户独立勾选
    if prefs.cloud_sync_enabled {
        prefs.question_bank = true;
    }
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
            "tasks_near" | "tasks_full" => has_chaoxing,
            _ => false,
        };
        if !has_session {
            let mid = policy.module_id.clone();
            let _ = state
                .db
                .write_tx(move |tx| {
                    repo::append_sync_log_on_tx(
                        tx,
                        "local_fetch",
                        &mid,
                        "skipped",
                        "本机未登录对应校园账号，已跳过自动获取",
                    )
                })
                .await;
            report.skipped_modules.push(policy.module_id);
            continue;
        }

        let (ok, message) = match policy.module_id.as_str() {
            "schedule" => {
                let res = schedule_service::sync_from_jwxt(state, None).await;
                (res.ok, res.message)
            }
            "exams" => {
                let res = exams_service::refresh_exams(state, None).await;
                (res.ok, res.message)
            }
            "electricity" => {
                let res = electricity_service::refresh_electricity(state).await;
                (res.ok, res.message)
            }
            "library_seat" => {
                let res = library_seat_service::refresh_my_seat(state).await;
                (res.ok, res.message)
            }
            "tasks_near" => {
                let res = tasks_service::refresh_tasks(
                    state,
                    Some(crate::features::tasks::models::TasksRefreshInput {
                        mode: TaskSyncScope::Near,
                    }),
                )
                .await;
                (res.ok, res.message)
            }
            "tasks_full" => {
                let res = tasks_service::refresh_tasks(
                    state,
                    Some(crate::features::tasks::models::TasksRefreshInput {
                        mode: TaskSyncScope::Full,
                    }),
                )
                .await;
                (res.ok, res.message)
            }
            _ => (false, "未知同步模块".to_string()),
        };

        let status = if ok { "ok" } else { "error" };
        let mid = policy.module_id.clone();
        let msg_clone = message.clone();
        let _ = state
            .db
            .write_tx(move |tx| repo::mark_policy_run_on_tx(tx, &mid, status, &msg_clone))
            .await;

        if ok {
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
