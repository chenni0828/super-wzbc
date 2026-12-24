use crate::features::sync_center::models::{
    CloudSyncScopePreferences, LocalFetchPolicyView, SyncCenterSnapshot, SyncLogItem,
    UpdateFetchPolicyInput,
};
use crate::shared::db::{active_owner_space_id, ensure_sync_state_row};
use crate::shared::school::active_school_manifest;
use crate::shared::time::{now_iso_shanghai, now_shanghai};
use chrono::{DateTime, Duration, FixedOffset, NaiveTime};
use rusqlite::{params, Connection, OptionalExtension, Transaction};

pub const CLOUD_PREFS_KEY: &str = "sync.cloud_scope_prefs";

struct ModuleDescriptor {
    id: &'static str,
    label: &'static str,
    provider_id: &'static str,
}

const MODULE_DESCRIPTORS: &[ModuleDescriptor] = &[
    ModuleDescriptor {
        id: "account_session_check",
        label: "账号子会话失效检查",
        provider_id: "account",
    },
    ModuleDescriptor {
        id: "schedule",
        label: "课表",
        provider_id: "portal",
    },
    ModuleDescriptor {
        id: "exams",
        label: "考试安排",
        provider_id: "portal",
    },
    ModuleDescriptor {
        id: "electricity",
        label: "宿舍电费",
        provider_id: "portal",
    },
    ModuleDescriptor {
        id: "library_seat",
        label: "图书馆座位",
        provider_id: "portal",
    },
    ModuleDescriptor {
        id: "tasks_full",
        label: "学习通全部待办",
        provider_id: "chaoxing",
    },
];

pub fn is_module_supported(module_id: &str) -> bool {
    let manifest = active_school_manifest();
    let caps = &manifest.capabilities;
    match module_id {
        "schedule" => caps.schedule,
        "exams" => caps.exams,
        "electricity" => caps.electricity,
        "library_seat" => caps.library_seat,
        "tasks_full" => caps.tasks,
        "account_session_check" => {
            manifest.providers.portal.enabled || manifest.providers.chaoxing.enabled
        }
        _ => false,
    }
}

pub fn load_policies_on_conn(conn: &Connection) -> Result<Vec<LocalFetchPolicyView>, String> {
    let mut out = Vec::with_capacity(MODULE_DESCRIPTORS.len());
    for desc in MODULE_DESCRIPTORS {
        let row = conn
            .query_row(
                "SELECT frequency, interval_minutes, enabled, last_run_at, last_status, last_message, next_due_at
                 FROM local_fetch_policies WHERE module_id = ?1",
                [desc.id],
                |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, Option<i64>>(1)?,
                        r.get::<_, i64>(2)? != 0,
                        r.get::<_, Option<String>>(3)?,
                        r.get::<_, Option<String>>(4)?,
                        r.get::<_, Option<String>>(5)?,
                        r.get::<_, Option<String>>(6)?,
                    ))
                },
            )
            .optional()
            .map_err(|e| format!("读取本地获取策略 {} 失败：{}", desc.id, e))?;

        let supported = is_module_supported(desc.id);
        let (frequency, interval_minutes, enabled, last_run_at, last_status, last_message, next_due_at) =
            row.unwrap_or_else(|| {
                let default_freq = match desc.id {
                    "tasks_full" | "account_session_check" => {
                        ("daily_first_open".to_string(), None)
                    }
                    _ => ("daily_first_login".to_string(), None),
                };
                (default_freq.0, default_freq.1, supported, None, None, None, None)
            });

        out.push(LocalFetchPolicyView {
            module_id: desc.id.to_string(),
            label: desc.label.to_string(),
            provider_id: desc.provider_id.to_string(),
            frequency,
            interval_minutes: interval_minutes.map(|v| v.clamp(0, u32::MAX as i64) as u32),
            enabled: enabled && supported,
            supported,
            last_run_at,
            last_status,
            last_message,
            next_due_at,
        });
    }
    Ok(out)
}

pub fn save_policy_on_tx(
    tx: &Transaction<'_>,
    input: &UpdateFetchPolicyInput,
) -> Result<(), String> {
    let now = now_shanghai();
    let now_iso = now.format("%Y-%m-%dT%H:%M:%S+08:00").to_string();
    let next_due = compute_next_due_iso(&input.frequency, input.interval_minutes, now);

    tx.execute(
        "INSERT INTO local_fetch_policies (
             module_id, frequency, interval_minutes, enabled, next_due_at, updated_at
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6)
         ON CONFLICT(module_id) DO UPDATE SET
             frequency = excluded.frequency,
             interval_minutes = excluded.interval_minutes,
             enabled = excluded.enabled,
             next_due_at = excluded.next_due_at,
             updated_at = excluded.updated_at",
        params![
            input.module_id,
            input.frequency,
            input.interval_minutes.map(|v| v as i64),
            if input.enabled { 1i64 } else { 0i64 },
            next_due,
            now_iso,
        ],
    )
    .map_err(|e| format!("保存本机自动获取策略失败：{}", e))?;
    Ok(())
}

pub fn mark_policy_run_on_tx(
    tx: &Transaction<'_>,
    module_id: &str,
    status: &str,
    message: &str,
) -> Result<(), String> {
    let now = now_shanghai();
    let now_iso = now.format("%Y-%m-%dT%H:%M:%S+08:00").to_string();
    let current: Option<(String, Option<i64>)> = tx
        .query_row(
            "SELECT frequency, interval_minutes FROM local_fetch_policies WHERE module_id = ?1",
            [module_id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()
        .map_err(|e| format!("读取获取策略失败：{}", e))?;

    let next_due = current.and_then(|(freq, mins)| {
        compute_next_due_iso(&freq, mins.map(|v| v.max(0) as u32), now)
    });

    tx.execute(
        "UPDATE local_fetch_policies
         SET last_run_at = ?1, last_status = ?2, last_message = ?3,
             next_due_at = ?4, updated_at = ?1
         WHERE module_id = ?5",
        params![&now_iso, status, message, next_due, module_id],
    )
    .map_err(|e| format!("更新获取记录失败：{}", e))?;

    append_sync_log_on_tx(tx, "local_fetch", module_id, status, message)?;
    Ok(())
}

pub fn append_sync_log_on_tx(
    tx: &Transaction<'_>,
    category: &str,
    module_id: &str,
    status: &str,
    detail: &str,
) -> Result<(), String> {
    let now_iso = now_iso_shanghai();
    tx.execute(
        "INSERT INTO local_fetch_logs (category, module_id, status, detail, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5)",
        params![category, module_id, status, detail, now_iso],
    )
    .map_err(|e| format!("写入同步日志失败：{}", e))?;
    // 仅保留最近 200 条记录，避免本机日志表膨胀
    tx.execute(
        "DELETE FROM local_fetch_logs
         WHERE id NOT IN (SELECT id FROM local_fetch_logs ORDER BY id DESC LIMIT 200)",
        [],
    )
    .map_err(|e| format!("裁剪同步日志失败：{}", e))?;
    Ok(())
}

pub fn list_sync_logs_on_conn(conn: &Connection, limit: i64) -> Result<Vec<SyncLogItem>, String> {
    let mut stmt = conn
        .prepare_cached(
            "SELECT id, category, module_id, status, detail, created_at
             FROM local_fetch_logs
             ORDER BY id DESC
             LIMIT ?1",
        )
        .map_err(|e| format!("准备查询同步记录语句失败：{}", e))?;
    let rows = stmt
        .query_map([limit.clamp(1, 200)], |r| {
            Ok(SyncLogItem {
                id: r.get(0)?,
                category: r.get(1)?,
                module_id: r.get(2)?,
                status: r.get(3)?,
                detail: r.get(4)?,
                created_at: r.get(5)?,
            })
        })
        .map_err(|e| format!("查询同步记录失败：{}", e))?;
    let mut out = Vec::new();
    for item in rows {
        out.push(item.map_err(|e| format!("解析同步记录失败：{}", e))?);
    }
    Ok(out)
}

pub fn load_cloud_preferences_on_conn(
    conn: &Connection,
) -> Result<CloudSyncScopePreferences, String> {
    let space = active_owner_space_id(conn)?;
    let raw: Option<String> = conn
        .query_row(
            "SELECT value_json FROM app_preferences
             WHERE owner_space_id = ?1 AND pref_key = ?2",
            params![&space, CLOUD_PREFS_KEY],
            |r| r.get(0),
        )
        .optional()
        .map_err(|e| format!("读取云端同步范围配置失败：{}", e))?;
    Ok(raw
        .as_deref()
        .and_then(|s| serde_json::from_str::<CloudSyncScopePreferences>(s).ok())
        .unwrap_or_default())
}

pub fn save_cloud_preferences_on_tx(
    tx: &Transaction<'_>,
    prefs: &CloudSyncScopePreferences,
) -> Result<(), String> {
    let space = active_owner_space_id(tx)?;
    let now_iso = now_iso_shanghai();
    let json =
        serde_json::to_string(prefs).map_err(|e| format!("序列化云同步范围配置失败：{}", e))?;
    tx.execute(
        "INSERT INTO app_preferences (owner_space_id, pref_key, value_json, revision, updated_at)
         VALUES (?1, ?2, ?3, 1, ?4)
         ON CONFLICT(owner_space_id, pref_key) DO UPDATE SET
             value_json = excluded.value_json,
             revision = app_preferences.revision + 1,
             updated_at = excluded.updated_at",
        params![&space, CLOUD_PREFS_KEY, json, now_iso],
    )
    .map_err(|e| format!("保存云同步范围配置失败：{}", e))?;
    Ok(())
}

pub fn load_snapshot_on_conn(conn: &Connection) -> Result<SyncCenterSnapshot, String> {
    let space = active_owner_space_id(conn)?;
    let policies = load_policies_on_conn(conn)?;
    let cloud_preferences = load_cloud_preferences_on_conn(conn)?;
    let logs = list_sync_logs_on_conn(conn, 80)?;

    let pending_outbox_count: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM sync_outbox
             WHERE owner_space_id = ?1 AND status IN ('pending', 'failed')",
            [&space],
            |r| r.get(0),
        )
        .unwrap_or(0);
    let open_conflict_count: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM sync_conflicts
             WHERE owner_space_id = ?1 AND status = 'open'",
            [&space],
            |r| r.get(0),
        )
        .unwrap_or(0);

    let sync_meta: Option<(i64, Option<String>, Option<String>, i64, i64)> = conn
        .query_row(
            "SELECT cloud_version, last_full_sync_at, last_progress_sync_at,
                    auto_sync_window_minute, campus_switch_paused
             FROM sync_state WHERE owner_space_id = ?1",
            [&space],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
        )
        .optional()
        .map_err(|e| format!("读取同步状态失败：{}", e))?;

    let (cloud_version, last_full_sync_at, last_progress_sync_at, window_min, campus_switch_paused) =
        sync_meta.unwrap_or((0, None, None, 30, 0));

    let clamped_min = window_min.clamp(10, 160);
    let hh = clamped_min / 60;
    let mm = clamped_min % 60;
    let auto_sync_window_label = format!("每日 {:02}:{:02}（北京时间错峰窗口）", hh, mm);

    Ok(SyncCenterSnapshot {
        policies,
        cloud_preferences,
        logs,
        pending_outbox_count: pending_outbox_count.max(0) as usize,
        open_conflict_count: open_conflict_count.max(0) as usize,
        auto_sync_window_label,
        cloud_version: cloud_version.max(0) as u64,
        last_full_sync_at,
        last_progress_sync_at,
        campus_switch_paused: campus_switch_paused != 0,
    })
}

pub fn compute_next_due_iso(
    frequency: &str,
    interval_minutes: Option<u32>,
    now: DateTime<FixedOffset>,
) -> Option<String> {
    match frequency {
        "interval" => {
            let mins = interval_minutes.unwrap_or(60).clamp(30, 360) as i64;
            let next = now + Duration::minutes(mins);
            Some(next.format("%Y-%m-%dT%H:%M:%S+08:00").to_string())
        }
        "daily_midnight" | "daily_first_login" | "daily_first_open" => {
            let tomorrow = now.date_naive() + Duration::days(1);
            let dt = tomorrow.and_time(NaiveTime::from_hms_opt(0, 0, 0).unwrap());
            Some(format!("{}+08:00", dt.format("%Y-%m-%dT%H:%M:%S")))
        }
        _ => None,
    }
}

/// 判断给定策略在指定触发事件下是否到期（兼容系统休眠/离线恢复后的补取）。
pub fn is_policy_due(
    policy: &LocalFetchPolicyView,
    trigger: &str,
    now: DateTime<FixedOffset>,
) -> bool {
    if !policy.enabled || !policy.supported {
        return false;
    }
    if trigger != "manual" && policy.last_status.as_deref() == Some("error") {
        if let Some(last) = policy.last_run_at.as_deref().and_then(|ts| DateTime::parse_from_rfc3339(ts).ok()) {
            if (now - last).num_minutes() < 10 {
                return false;
            }
            if matches!(policy.frequency.as_str(), "daily_first_open" | "daily_midnight") {
                return true;
            }
        }
    }
    let today_prefix = now.format("%Y-%m-%d").to_string();
    let ran_today = policy.last_run_at.as_deref().is_some_and(|ts| {
        ts.starts_with(&today_prefix)
            && policy
                .last_status
                .as_deref()
                .is_some_and(|status| status != "error")
    });
    let matches_login = match policy.provider_id.as_str() {
        "portal" => trigger == "portal_login",
        "chaoxing" => trigger == "chaoxing_login",
        "account" => trigger == "portal_login" || trigger == "chaoxing_login",
        _ => false,
    };

    match policy.frequency.as_str() {
        "off" => false,
        "manual" => trigger == "manual",
        "every_login" => matches_login || trigger == "manual",
        "daily_first_login" => {
            if trigger == "manual" {
                return true;
            }
            matches_login && !ran_today
        }
        "daily_first_open" | "daily_midnight" => {
            if trigger == "manual" || (policy.frequency == "daily_first_open"
                && trigger == "chaoxing_login" && policy.provider_id == "chaoxing") {
                return true;
            }
            !ran_today
        }
        "interval" => {
            if trigger == "manual" {
                return true;
            }
            if trigger == "chaoxing_login" && policy.provider_id == "chaoxing" {
                return true;
            }
            let interval_mins = policy.interval_minutes.unwrap_or(60).clamp(30, 360) as i64;
            match policy
                .last_run_at
                .as_deref()
                .and_then(|s| DateTime::parse_from_rfc3339(s).ok())
            {
                Some(last) => (now - last) >= Duration::minutes(interval_mins),
                None => true,
            }
        }
        _ => false,
    }
}

pub fn ensure_space_sync_state(tx: &Transaction<'_>) -> Result<String, String> {
    let space = active_owner_space_id(tx)?;
    ensure_sync_state_row(tx, &space)?;
    Ok(space)
}
