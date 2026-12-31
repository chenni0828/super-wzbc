use crate::features::cloud::client::{CloudHttpClient, CoreApiError};
use super::delta;
use crate::features::cloud::models::{
    BackupPointView, CloudSyncBundle, CloudLoginInput, CloudQuotaView,
    AutoCloudSyncReport, CloudRegisterInput, CloudRegisterResult, CloudRuntimeConfig,
    CloudSessionView, CloudStatusOverview, CloudSyncNowInput, CloudSyncResult, ExecuteRestoreInput,
    ExecuteRestoreResult, McpGrantView, OfficialBankView, ResolveConflictInput, RestorePreview,
    OfficialBankDownload, SensitiveScanFinding, SyncConflictView, UpdateMcpGrantInput,
};
use crate::features::cloud::packager::{
    apply_restore_bundle_with_options_on_tx, assert_no_forbidden_payload_fields,
    build_full_whitelist_bundle_on_conn, build_mcp_snapshot_on_conn,
    create_pre_restore_safety_snapshot, decode_and_verify_backup, pack_gzip_payload_with_limit,
    scan_free_text_sensitive_findings, scan_sensitive_rows,
};
use crate::features::cloud::progress::pull_remote_progress;
use crate::features::sync_center::repository::{
    append_sync_log_on_tx, load_cloud_preferences_on_conn, save_cloud_preferences_on_tx,
};
use crate::shared::db::{
    active_owner_space_id, ensure_sync_state_row, local_device_id, switch_owner_space_on_tx,
    DEFAULT_OWNER_SPACE_ID,
};
use crate::shared::school::active_school_manifest;
use crate::shared::storage::AppState;
use crate::shared::time::{now_iso_shanghai, now_shanghai};
use crate::shared::vault::StoredCookie;
use crate::shared::{ApiCode, ApiResponse};
use chrono::Timelike;
use reqwest::Method;
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};
use std::sync::Mutex;
use std::time::{Duration, Instant};

const CLOUD_RUNTIME_CONFIG_PREF_KEY: &str = "cloud.runtime_config";
const CLOUD_SESSION_VAULT_SCOPE: &str = "cloud_appwrite_session";

pub fn load_runtime_config_on_conn(conn: &Connection) -> CloudRuntimeConfig {
    let m = &active_school_manifest().cloud;
    let defaults = CloudRuntimeConfig {
        appwrite_endpoint: m.appwrite_endpoint.clone(),
        appwrite_project_id: m.appwrite_project_id.clone(),
        core_api_url: m.core_api_url.clone(),
        mcp_url: m.mcp_url.clone(),
        web_app_url: m.web_app_url.clone(),
    };
    let stored: Option<String> = conn
        .query_row(
            "SELECT value_json FROM app_preferences
             WHERE owner_space_id = ?1 AND pref_key = ?2",
            params![DEFAULT_OWNER_SPACE_ID, CLOUD_RUNTIME_CONFIG_PREF_KEY],
            |r| r.get(0),
        )
        .optional()
        .ok()
        .flatten();
    let Some(raw) = stored else {
        return defaults;
    };
    let Ok(ov) = serde_json::from_str::<CloudRuntimeConfig>(&raw) else {
        return defaults;
    };
    CloudRuntimeConfig {
        appwrite_endpoint: non_empty_or(ov.appwrite_endpoint, defaults.appwrite_endpoint),
        appwrite_project_id: non_empty_or(ov.appwrite_project_id, defaults.appwrite_project_id),
        core_api_url: non_empty_or(ov.core_api_url, defaults.core_api_url),
        mcp_url: non_empty_or(ov.mcp_url, defaults.mcp_url),
        web_app_url: non_empty_or(ov.web_app_url, defaults.web_app_url),
    }
}

fn non_empty_or(primary: String, fallback: String) -> String {
    if primary.trim().is_empty() {
        fallback
    } else {
        primary.trim().to_string()
    }
}

fn is_runtime_configured(cfg: &CloudRuntimeConfig) -> bool {
    !cfg.appwrite_endpoint.trim().is_empty()
        && !cfg.appwrite_project_id.trim().is_empty()
        && !cfg.core_api_url.trim().is_empty()
}

fn load_session_secret(state: &AppState) -> Option<String> {
    state
        .vault
        .load_cookies(CLOUD_SESSION_VAULT_SCOPE)
        .ok()
        .and_then(|list| list.into_iter().find(|c| c.name == "appwrite_session"))
        .map(|c| c.value)
        .filter(|v| !v.is_empty())
}

fn save_session_secret(state: &AppState, secret: &str) -> Result<(), String> {
    let cookie = StoredCookie {
        name: "appwrite_session".to_string(),
        value: secret.to_string(),
        domain: "appwrite.local".to_string(),
        path: "/".to_string(),
        secure: true,
        http_only: true,
    };
    state
        .vault
        .save_cookies(CLOUD_SESSION_VAULT_SCOPE, &[cookie])
}

fn load_local_session_on_conn(conn: &Connection) -> Result<Option<CloudSessionView>, String> {
    conn.query_row(
        "SELECT user_id, email, display_name, school_id, owner_space_id, role, mfa_enabled, last_verified_at
         FROM cloud_sessions WHERE id = 1",
        [],
        |r| {
            Ok(CloudSessionView {
                user_id: r.get(0)?,
                email: r.get(1)?,
                display_name: r.get(2)?,
                school_id: r.get(3)?,
                owner_space_id: r.get(4)?,
                role: r.get(5)?,
                mfa_enabled: r.get::<_, i64>(6)? != 0,
                last_verified_at: r.get(7)?,
            })
        },
    )
    .optional()
    .map_err(|e| format!("读取本地云账号会话失败：{}", e))
}

fn has_local_data(conn: &Connection, space: &str) -> Result<bool, String> {
    conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM qb_banks WHERE owner_space_id=?1)
             OR EXISTS(SELECT 1 FROM qb_questions WHERE owner_space_id=?1)
             OR EXISTS(SELECT 1 FROM qb_learning_events WHERE owner_space_id=?1)
             OR EXISTS(SELECT 1 FROM qb_exam_sessions WHERE owner_space_id=?1)
             OR EXISTS(SELECT 1 FROM qb_practice_sessions WHERE owner_space_id=?1)
             OR EXISTS(SELECT 1 FROM countdown_items WHERE owner_space_id=?1)
             OR EXISTS(SELECT 1 FROM schedule_terms WHERE owner_space_id=?1)
             OR EXISTS(SELECT 1 FROM schedule_courses WHERE owner_space_id=?1)
             OR EXISTS(SELECT 1 FROM schedule_unscheduled_courses WHERE owner_space_id=?1)
             OR EXISTS(SELECT 1 FROM schedule_hidden_courses WHERE owner_space_id=?1)
             OR EXISTS(SELECT 1 FROM schedule_settings WHERE owner_space_id=?1)
             OR EXISTS(SELECT 1 FROM exam_terms WHERE owner_space_id=?1)
             OR EXISTS(SELECT 1 FROM exam_items WHERE owner_space_id=?1)
             OR EXISTS(SELECT 1 FROM task_items WHERE owner_space_id=?1)
             OR EXISTS(SELECT 1 FROM task_ignored_tasks WHERE owner_space_id=?1)
             OR EXISTS(SELECT 1 FROM task_ignored_courses WHERE owner_space_id=?1)
             OR EXISTS(SELECT 1 FROM campus_snapshots WHERE owner_space_id=?1)
             OR EXISTS(SELECT 1 FROM app_preferences
                 WHERE owner_space_id=?1 AND pref_key NOT LIKE 'cloud.%' AND pref_key <> ?2)",
        params![space, crate::features::sync_center::repository::CLOUD_PREFS_KEY], |r| r.get(0)
    ).map_err(|e| e.to_string())
}

fn has_claimable_guest_data(conn: &Connection) -> Result<bool, String> {
    conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM qb_banks WHERE owner_space_id='local')
             OR EXISTS(SELECT 1 FROM countdown_items WHERE owner_space_id='local')
             OR EXISTS(SELECT 1 FROM schedule_courses WHERE owner_space_id='local')
             OR EXISTS(SELECT 1 FROM schedule_unscheduled_courses WHERE owner_space_id='local')
             OR EXISTS(SELECT 1 FROM exam_items WHERE owner_space_id='local')
             OR EXISTS(SELECT 1 FROM task_items WHERE owner_space_id='local')
             OR EXISTS(SELECT 1 FROM app_preferences
                 WHERE owner_space_id='local' AND pref_key IN ('navigationMobileV1', 'navigationDesktopV1'))",
        [], |r| r.get(0)
    ).map_err(|e| e.to_string())
}

fn load_eligible_progress_events_on_conn(
    conn: &Connection,
    space: &str,
    saved_index: Option<&delta::RecordIndex>,
    limit: usize,
) -> Result<(Vec<Value>, Vec<String>, usize), String> {
    let mut stmt = conn
        .prepare(
            "SELECT event_id, device_id, bank_id, question_id, event_type,
                    target_event_id, source_mode, rating, result, bool_value, occurred_at
             FROM qb_learning_events
             WHERE owner_space_id = ?1 AND synced_batch_id IS NULL
             ORDER BY occurred_at ASC, event_id ASC",
        )
        .map_err(|e| e.to_string())?;
    let mut events = Vec::new();
    let mut event_ids = Vec::new();
    let mut deferred_count = 0usize;
    let rows = stmt
        .query_map([space], |r| {
            let id = r.get::<_, String>(0)?;
            let device_id = r.get::<_, String>(1)?;
            let bank_id = r.get::<_, String>(2)?;
            let question_id = r.get::<_, String>(3)?;
            let event_type = r.get::<_, String>(4)?;
            let target_event_id = r.get::<_, Option<String>>(5)?;
            let source_mode = r.get::<_, Option<String>>(6)?;
            let rating = r.get::<_, Option<i64>>(7)?;
            let result = r.get::<_, Option<String>>(8)?;
            let bool_value = r.get::<_, Option<i64>>(9)?.map(|v| v != 0);
            let occurred_at = r.get::<_, String>(10)?;
            Ok((
                id,
                device_id,
                bank_id,
                question_id,
                event_type,
                target_event_id,
                source_mode,
                rating,
                result,
                bool_value,
                occurred_at,
            ))
        })
        .map_err(|e| e.to_string())?;

    for row in rows {
        let (
            id,
            device_id,
            bank_id,
            question_id,
            event_type,
            target_event_id,
            source_mode,
            rating,
            result,
            bool_value,
            occurred_at,
        ) = row.map_err(|e| e.to_string())?;

        if let Some(index) = saved_index {
            if !delta::event_has_synced_question(index, &bank_id, &question_id, &event_type) {
                deferred_count += 1;
                continue;
            }
        }
        event_ids.push(id.clone());
        events.push(json!({
            "eventId": id,
            "deviceId": device_id,
            "bankId": bank_id,
            "questionId": question_id,
            "eventType": event_type,
            "targetEventId": target_event_id,
            "sourceMode": source_mode,
            "rating": rating,
            "result": result,
            "boolValue": bool_value,
            "occurredAt": occurred_at,
        }));
        if event_ids.len() >= limit {
            break;
        }
    }
    Ok((events, event_ids, deferred_count))
}

fn filter_synced_progress(
    index: &delta::RecordIndex,
    payload_val: &mut Value,
    event_ids: &mut Vec<String>,
) {
    let mut allowed = std::collections::HashSet::new();
    if let Some(events) = payload_val["events"].as_array_mut() {
        events.retain(|ev| {
            let ok = delta::event_has_synced_question(
                index,
                ev["bankId"].as_str().unwrap_or(""),
                ev["questionId"].as_str().unwrap_or(""),
                ev["eventType"].as_str().unwrap_or(""),
            );
            if ok {
                if let Some(id) = ev["eventId"].as_str() {
                    allowed.insert(id.to_owned());
                }
            }
            ok
        });
    }
    event_ids.retain(|id| allowed.contains(id));
}

pub async fn get_status(state: &AppState, refresh_remote: bool) -> ApiResponse<CloudStatusOverview> {
    read_overview(state, refresh_remote).await
}

async fn read_local_overview_base(
    state: &AppState,
    include_pending_count: bool,
) -> Result<CloudStatusOverview, String> {
    state
        .db
        .read(move |conn| {
            let cfg = load_runtime_config_on_conn(conn);
            let space = active_owner_space_id(conn)?;
            let device_id = local_device_id(conn)?;
            let session = load_local_session_on_conn(conn)?;
            let has_unclaimed = space != DEFAULT_OWNER_SPACE_ID && has_claimable_guest_data(conn)?;
            let has_local_data = has_local_data(conn, &space)?;
            let prefs = load_cloud_preferences_on_conn(conn)?;
            let local_version: i64 = conn
                .query_row(
                    "SELECT cloud_version FROM sync_state WHERE owner_space_id = ?1",
                    [&space],
                    |r| r.get(0),
                )
                .unwrap_or(0);
            let (pending_outbox, sync_plan) = if include_pending_count && session.is_some() {
                let (count, plan) = super::review::sync_plan(conn, &space, &prefs)?;
                (count, Some(plan))
            } else {
                (0, None)
            };
            let open_conflicts: i64 = conn
                .query_row(
                    "SELECT COUNT(*) FROM sync_conflicts WHERE owner_space_id = ?1 AND status = 'open'",
                    [&space],
                    |r| r.get(0),
                )
                .unwrap_or(0);
            Ok(CloudStatusOverview {
                configured: is_runtime_configured(&cfg),
                runtime_config: cfg,
                active_owner_space_id: space,
                device_id,
                session,
                has_unclaimed_local_data: has_unclaimed,
                has_local_data,
                sync_preferences: prefs,
                local_cloud_version: local_version.max(0) as u64,
                remote_cloud_version: None,
                remote_updated_at: None,
                quota: None,
                backups: Vec::new(),
                official_banks: Vec::new(),
                pending_outbox_count: pending_outbox,
                sync_plan,
                open_conflict_count: open_conflicts.max(0) as usize,
            })
        })
        .await
}

async fn read_overview(state: &AppState, refresh_remote: bool) -> ApiResponse<CloudStatusOverview> {
    let mut overview = match read_local_overview_base(state, true).await {
        Ok(v) => v,
        Err(e) => return ApiResponse::internal_error(e),
    };
    if refresh_remote && overview.configured {
        if let (Some(session), Some(secret)) = (&overview.session, load_session_secret(state)) {
            let client = match CloudHttpClient::new() {
                Ok(client) => client,
                Err(error) => return ApiResponse::internal_error(error),
            };
            let school_id = &active_school_manifest().school_id;
            let path = format!("/sync/head?schoolId={}", school_id);
            match client.call_core_api(&overview.runtime_config, Method::GET, &path, Some(&secret), None).await {
                Ok(data) if data["profile"]["userId"].as_str() == Some(&session.user_id)
                    && data["profile"]["schoolId"].as_str() == Some(school_id) =>
                {
                    if let Err(e) = apply_verified_head(state, &mut overview, &data, true).await {
                        return ApiResponse::internal_error(e);
                    }
                }
                Ok(_) => return ApiResponse::session_expired("账号状态已变化，请重新登录"),
                Err(error) => return ApiResponse::err(error.code, error.message),
            }
        }
    }

    ApiResponse::ok(overview, "已获取云服务状态")
}

/// 恢复、预览和冲突解决仅需同步头与恢复点清单，复用同一 HTTP 客户端并走轻量 `view=sync` 路由。
async fn read_sync_overview_with_client(
    state: &AppState,
    client: &CloudHttpClient,
) -> ApiResponse<CloudStatusOverview> {
    let mut overview = match read_local_overview_base(state, false).await {
        Ok(v) => v,
        Err(e) => return ApiResponse::internal_error(e),
    };
    if overview.configured {
        if let (Some(session), Some(secret)) = (&overview.session, load_session_secret(state)) {
            let school_id = &active_school_manifest().school_id;
            let path = format!("/sync/head?view=sync&schoolId={}", school_id);
            match client
                .call_core_api(&overview.runtime_config, Method::GET, &path, Some(&secret), None)
                .await
            {
                Ok(data)
                    if data["profile"]["userId"].as_str() == Some(&session.user_id)
                        && data["profile"]["schoolId"].as_str() == Some(school_id) =>
                {
                    if let Err(e) = apply_verified_head(state, &mut overview, &data, false).await {
                        return ApiResponse::internal_error(e);
                    }
                }
                Ok(_) => return ApiResponse::session_expired("账号状态已变化，请重新登录"),
                Err(error) => return ApiResponse::err(error.code, error.message),
            }
        }
    }
    ApiResponse::ok(overview, "已获取云端恢复点状态")
}

async fn reconcile_backup(
    state: &AppState, space: &str, device: &str, local: u64, head: &Value,
) -> Result<Option<delta::RecordIndex>, String> {
    let latest = &head["backupRefs"][0];
    let Some(batch) = latest["batchId"].as_str() else { return Ok(None); };
    if latest["version"].as_u64() != Some(local + 1)
        || latest["deviceId"].as_str() != Some(device)
        || head["headVersion"].as_u64().is_none_or(|v| v <= local) {
        return Ok(None);
    }
    let space = space.to_owned();
    let batch = batch.to_owned();
    let committed_at = latest["createdAt"].as_str()
        .and_then(|at| chrono::DateTime::parse_from_rfc3339(at).ok())
        .map(|time| time.with_timezone(now_shanghai().offset()).to_rfc3339())
        .unwrap_or_else(now_iso_shanghai);
    state.db.write_tx(move |tx| {
        if active_owner_space_id(tx)? != space {
            return Err("账号已切换，请重新检查同步状态".into());
        }
        delta::recover_commit(tx, &space, local, &batch, &committed_at)
    }).await
}

async fn apply_verified_head(
    state: &AppState,
    overview: &mut CloudStatusOverview,
    data: &Value,
    recompute_pending: bool,
) -> Result<(), String> {
    hydrate_overview_from_head(overview, data);
    let space = &overview.active_owner_space_id;
    let Some(_) = reconcile_backup(state, space, &overview.device_id, overview.local_cloud_version, &data["head"]).await?
    else { return Ok(()); };
    overview.local_cloud_version += 1;
    if recompute_pending {
        let space = space.clone();
        let prefs = overview.sync_preferences.clone();
        let (count, plan) = state.db.read(move |conn| {
            super::review::sync_plan(conn, &space, &prefs)
        }).await?;
        overview.pending_outbox_count = count;
        overview.sync_plan = Some(plan);
    }
    Ok(())
}

fn hydrate_overview_from_head(overview: &mut CloudStatusOverview, data: &Value) {
    if let Some(head) = data.get("head").filter(|v| v.is_object()) {
        overview.remote_cloud_version = head["headVersion"].as_u64();
        overview.remote_updated_at = head["updatedAt"].as_str().map(str::to_owned);
        if let Some(arr) = head["backupRefs"].as_array() {
            overview.backups = arr
                .iter()
                .filter_map(|b| {
                    Some(BackupPointView {
                        backup_id: b["backupId"].as_str()?.to_string(),
                        upload_kind: b["uploadKind"].as_str().map(str::to_owned),
                        upload_bytes: b["uploadBytes"].as_u64(),
                        version: b["version"].as_u64().unwrap_or(0),
                        file_id: b["fileId"].as_str()?.to_string(),
                        content_sha256: b["contentSha256"].as_str().unwrap_or("").to_string(),
                        byte_length: b["byteLength"].as_u64().unwrap_or(0),
                        created_at: b["createdAt"].as_str().unwrap_or("").to_string(),
                        device_id: b["deviceId"].as_str().unwrap_or("").to_string(),
                    })
                })
                .collect();
        }
    } else if data.get("head").is_some_and(Value::is_null) {
        overview.remote_cloud_version = Some(0);
    }

    if let Some(q) = data.get("quota").filter(|v| v.is_object()) {
        overview.quota = Some(CloudQuotaView {
            date_key: q["dateKey"].as_str().unwrap_or("").to_string(),
            full_used: q["fullUsed"].as_u64().unwrap_or(0) as u32,
            full_limit: q["fullLimit"].as_u64().map(|v| v as u32),
            progress_used: q["progressUsed"].as_u64().unwrap_or(0) as u32,
            progress_limit: q["progressLimit"].as_u64().map(|v| v as u32),
            write_paused: q["writePaused"].as_bool().unwrap_or(false),
            global_level: q["globalLevel"].as_str().unwrap_or("normal").to_string(),
            max_chunk_bytes: q["maxChunkBytes"].as_u64().unwrap_or(2 * 1024 * 1024),
            backup_retention_count: q["backupRetentionCount"].as_u64().unwrap_or(2) as u32,
        });
    }

    if let Some(banks) = data["officialBanks"].as_array() {
        overview.official_banks = banks
            .iter()
            .filter_map(|b| {
                Some(OfficialBankView {
                    item_id: b["itemId"].as_str()?.to_string(),
                    title: b["title"].as_str()?.to_string(),
                    summary: b["summary"].as_str().unwrap_or("").to_string(),
                    file_id: b["fileId"].as_str().map(ToString::to_string),
                    content_sha256: b["contentSha256"].as_str().map(ToString::to_string),
                    updated_at: b["updatedAt"].as_str().unwrap_or("").to_string(),
                })
            })
            .collect();
    }
}

pub async fn save_runtime_config(
    state: &AppState,
    config: CloudRuntimeConfig,
) -> ApiResponse<CloudStatusOverview> {
    let serialized = match serde_json::to_string(&config) {
        Ok(s) => s,
        Err(e) => return ApiResponse::validation_error(format!("云服务配置格式无效：{}", e)),
    };
    if let Err(e) = state
        .db
        .write_tx(move |tx| {
            let now = now_iso_shanghai();
            tx.execute(
                "INSERT INTO app_preferences (owner_space_id, pref_key, value_json, revision, updated_at)
                 VALUES (?1, ?2, ?3, 1, ?4)
                 ON CONFLICT(owner_space_id, pref_key) DO UPDATE SET
                     value_json = excluded.value_json,
                     revision = app_preferences.revision + 1,
                     updated_at = excluded.updated_at",
                params![DEFAULT_OWNER_SPACE_ID, CLOUD_RUNTIME_CONFIG_PREF_KEY, serialized, now],
            )
            .map_err(|e| format!("保存云服务节点配置失败：{}", e))?;
            Ok(())
        })
        .await
    {
        return ApiResponse::internal_error(e);
    }
    get_status(state, true).await
}

pub async fn register_with_invite(
    state: &AppState,
    input: CloudRegisterInput,
) -> ApiResponse<CloudRegisterResult> {
    if input.invite_code.trim().len() < 4 || !input.email.contains('@') || input.password.len() < 8 {
        return ApiResponse::validation_error("请填写有效邀请码、邮箱以及至少 8 位密码");
    }
    let cfg = match state.db.read(|conn| Ok(load_runtime_config_on_conn(conn))).await {
        Ok(c) => c,
        Err(e) => return ApiResponse::internal_error(e),
    };
    let client = match CloudHttpClient::new() {
        Ok(c) => c,
        Err(e) => return ApiResponse::internal_error(e),
    };

    let mut body = json!({
        "inviteCode": input.invite_code.trim(),
        "email": input.email.trim(),
        "password": input.password,
    });
    if let Some(name) = input.display_name.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        body["displayName"] = Value::String(name.to_string());
    }

    match client
        .call_core_api(&cfg, Method::POST, "/auth/register", None, Some(&body))
        .await
    {
        Ok(data) => ApiResponse::ok(
            CloudRegisterResult {
                user_id: data["userId"].as_str().unwrap_or_default().to_string(),
                email: data["email"].as_str().unwrap_or_default().to_string(),
                school_id: data["schoolId"].as_str().unwrap_or_default().to_string(),
            },
            "注册成功",
        ),
        Err(err) => ApiResponse::err(err.code, err.message),
    }
}

pub async fn login(state: &AppState, input: CloudLoginInput) -> ApiResponse<CloudStatusOverview> {
    if !input.email.contains('@') || input.password.len() < 8 {
        return ApiResponse::validation_error("请输入正确的邮箱与密码");
    }
    let cfg = match state.db.read(|conn| Ok(load_runtime_config_on_conn(conn))).await {
        Ok(c) => c,
        Err(e) => return ApiResponse::internal_error(e),
    };
    if !is_runtime_configured(&cfg) {
        return ApiResponse::validation_error("请先在云服务设置中配置 Appwrite Endpoint、Project ID 与 Core API 地址");
    }
    let client = match CloudHttpClient::new() {
        Ok(c) => c,
        Err(e) => return ApiResponse::internal_error(e),
    };

    let session = match client
        .appwrite_email_login(&cfg, &input.email, &input.password, input.otp.as_deref(), input.recovery)
        .await
    {
        Ok(s) => s,
        Err(err) => return ApiResponse::err(err.code, err.message),
    };

    let school_id = active_school_manifest().school_id.clone();
    let head_path = format!("/sync/head?schoolId={}", school_id);
    let head_data = match client
        .call_core_api(&cfg, Method::GET, &head_path, Some(&session.session_secret), None)
        .await
    {
        Ok(d) => d,
        Err(err) => {
            client
                .delete_appwrite_current_session(&cfg, &session.session_secret)
                .await;
            return ApiResponse::err(err.code, err.message);
        }
    };

    let profile = &head_data["profile"];
    let user_id = profile["userId"]
        .as_str()
        .filter(|s| !s.is_empty())
        .unwrap_or_default()
        .to_string();
    let email = profile["email"]
        .as_str()
        .unwrap_or(input.email.trim())
        .to_string();
    let display_name = profile["displayName"].as_str().map(ToString::to_string);
    let resolved_school = profile["schoolId"]
        .as_str()
        .unwrap_or_default()
        .to_string();
    let role = if profile["isAdmin"].as_bool().unwrap_or(false) {
        "admin".to_string()
    } else {
        "user".to_string()
    };
    let owner_space_id = format!("user:{}", user_id);
    if user_id != session.user_id || resolved_school != school_id {
        client.delete_appwrite_current_session(&cfg, &session.session_secret).await;
        return ApiResponse::session_expired("云端返回的账号或学校不匹配，请重新登录");
    }
    let previous_secret = load_session_secret(state);
    if let Err(e) = save_session_secret(state, &session.session_secret) {
        client.delete_appwrite_current_session(&cfg, &session.session_secret).await;
        return ApiResponse::internal_error(e);
    }
    let mut versions = state.sessions.lock().await;

    if let Err(e) = state
        .db
        .write_tx(move |tx| {
            let now = now_iso_shanghai();
            tx.execute(
                "INSERT INTO cloud_sessions (
                     id, user_id, email, display_name, school_id, owner_space_id, role,
                     mfa_enabled, last_verified_at, updated_at
                 ) VALUES (1, ?1, ?2, ?3, ?4, ?5, ?6, ?8, ?7, ?7)
                 ON CONFLICT(id) DO UPDATE SET
                     user_id = excluded.user_id,
                     email = excluded.email,
                     display_name = excluded.display_name,
                     school_id = excluded.school_id,
                     owner_space_id = excluded.owner_space_id,
                     role = excluded.role,
                     mfa_enabled = excluded.mfa_enabled,
                     last_verified_at = excluded.last_verified_at,
                     updated_at = excluded.updated_at",
                params![
                    user_id,
                    email,
                    display_name,
                    resolved_school,
                    owner_space_id,
                    role,
                    now,
                    session.mfa_enabled
                ],
            )
            .map_err(|e| format!("保存云账号会话失败：{}", e))?;
            switch_owner_space_on_tx(tx, &owner_space_id)?;
            append_sync_log_on_tx(tx, "cloud_sync", "cloud_auth", "ok", "云账号登录成功，已切换至独立数据空间")?;
            Ok(())
        })
        .await
    {
        drop(versions);
        if let Some(old) = previous_secret {
            let _ = save_session_secret(state, &old);
        } else {
            let _ = state.vault.clear_cookies(CLOUD_SESSION_VAULT_SCOPE);
        }
        client.delete_appwrite_current_session(&cfg, &session.session_secret).await;
        return ApiResponse::internal_error(e);
    }
    versions.portal = versions.portal.saturating_add(1);
    versions.chaoxing = versions.chaoxing.saturating_add(1);
    versions.verified_courses = None;
    drop(versions);

    let mut status_resp = get_status(state, false).await;
    status_resp.message = "云账号登录成功".to_string();
    if let Some(ref mut overview) = status_resp.data {
        if let Err(e) = apply_verified_head(state, overview, &head_data, true).await {
            return ApiResponse::internal_error(e);
        }
        if can_receive_progress(overview) && progress_ahead(overview) {
            match receive_progress(state, &client, overview).await {
                Ok(version) => {
                    overview.local_cloud_version = version;
                    if let Ok(fresh) = read_local_overview_base(state, true).await {
                        overview.pending_outbox_count = fresh.pending_outbox_count;
                        overview.sync_plan = fresh.sync_plan;
                    }
                    status_resp.message = "登录成功，已接收其他设备的学习进度".into();
                }
                Err(_) => status_resp.message = "登录成功，学习进度暂未接收，可在云服务重试".into(),
            }
        }
    }
    status_resp
}

pub async fn logout(state: &AppState) -> ApiResponse<CloudStatusOverview> {
    let cfg = state
        .db
        .read(|conn| Ok(load_runtime_config_on_conn(conn)))
        .await
        .unwrap_or_default();
    if let Some(secret) = load_session_secret(state) {
        if let Ok(client) = CloudHttpClient::new() {
            client.delete_appwrite_current_session(&cfg, &secret).await;
        }
    }
    let _ = state.vault.clear_cookies(CLOUD_SESSION_VAULT_SCOPE);
    if let Ok(mut cache) = PREVIEW_FILE.lock() {
        cache.take();
    }
    super::review::clear_previews();

    let mut versions = state.sessions.lock().await;
    if let Err(e) = state
        .db
        .write_tx(|tx| {
            tx.execute("DELETE FROM cloud_sessions", [])
                .map_err(|e| format!("清理云账号会话失败：{}", e))?;
            switch_owner_space_on_tx(tx, DEFAULT_OWNER_SPACE_ID)?;
            append_sync_log_on_tx(
                tx,
                "cloud_sync",
                "cloud_auth",
                "ok",
                "已退出云账号，待同步队列已冻结并切回本机访客空间",
            )?;
            Ok(())
        })
        .await
    {
        return ApiResponse::internal_error(e);
    }

    versions.portal = versions.portal.saturating_add(1);
    versions.chaoxing = versions.chaoxing.saturating_add(1);
    versions.verified_courses = None;
    drop(versions);
    let mut resp = get_status(state, false).await;
    resp.message = "已安全退出云账号（本机校园登录状态不受影响）".to_string();
    resp
}

/// 首次登录后由用户显式确认，将访客空间 `'local'` 中的洁净 Layer B 数据认领并归属到当前云账号空间。
pub async fn claim_local_data(state: &AppState) -> ApiResponse<CloudStatusOverview> {
    if let Err(e) = state
        .db
        .write_tx(|tx| {
            let space = active_owner_space_id(tx)?;
            if space == DEFAULT_OWNER_SPACE_ID {
                return Err("请先登录云账号后再认领本机数据".to_string());
            }
            // 考试安排以空间和学期关联父表。两张表迁移完成后再统一校验复合外键。
            tx.pragma_update(None, "defer_foreign_keys", true)
                .map_err(|e| format!("准备迁移考试安排失败：{e}"))?;
            // 只移动即将迁移且目标空间没有同编号记录的本机任务链接。
            tx.execute(
                "UPDATE OR IGNORE task_local_actions AS a SET owner_space_id = ?1
                 WHERE a.owner_space_id = 'local'
                   AND EXISTS (SELECT 1 FROM task_items t WHERE t.owner_space_id = 'local'
                       AND t.origin='live' AND t.sync_scope=a.sync_scope AND t.task_id=a.task_id)
                   AND NOT EXISTS (SELECT 1 FROM task_items t WHERE t.owner_space_id=?1
                       AND t.sync_scope=a.sync_scope AND t.task_id=a.task_id)",
                [&space],
            ).map_err(|e| format!("迁移本机待办链接失败：{e}"))?;
            let tables = [
                "qb_banks",
                "qb_questions",
                "qb_bank_exam_links",
                "qb_learning_events",
                "qb_question_states",
                "qb_exam_sessions",
                "qb_practice_sessions",
                "qb_review_logs",
                "countdown_items",
                "schedule_settings",
                "schedule_period_times",
                "schedule_terms",
                "schedule_courses",
                "schedule_unscheduled_courses",
                "schedule_hidden_courses",
                "schedule_pending_diffs",
                "schedule_attempts",
                "exam_items",
                "exam_terms",
                "task_sync_meta",
                "task_items",
                "task_ignored_tasks",
                "task_ignored_courses",
                "campus_snapshots",
            ];
            tx.execute(
                "UPDATE countdown_items SET is_pinned = 0
                 WHERE owner_space_id='local' AND is_pinned!=0
                   AND EXISTS (SELECT 1 FROM countdown_items
                     WHERE owner_space_id=?1 AND deleted_at IS NULL AND is_pinned!=0)",
                [&space],
            ).map_err(|e| format!("合并置顶倒计时失败：{e}"))?;
            for table in tables {
                let sql = format!(
                    "UPDATE OR IGNORE {} SET owner_space_id = ?1 WHERE owner_space_id = 'local'",
                    table
                );
                tx.execute(&sql, [&space])
                    .map_err(|e| format!("迁移本机数据表 {} 失败：{}", table, e))?;
            }
            tx.execute(
                "UPDATE OR IGNORE app_preferences
                 SET owner_space_id = ?1
                 WHERE owner_space_id = 'local'
                   AND pref_key NOT LIKE 'cloud.%'
                   AND pref_key != 'sync.cloud_scope_prefs'",
                [&space],
            )
            .map_err(|e| format!("迁移本机应用偏好失败：{e}"))?;
            append_sync_log_on_tx(
                tx,
                "cloud_sync",
                "claim_local",
                "ok",
                "已将本机访客数据安全认领到当前云账号空间",
            )?;
            Ok(())
        })
        .await
    {
        return ApiResponse::validation_error(e);
    }
    let mut resp = get_status(state, true).await;
    resp.message = "已认领本机数据到当前云账号".to_string();
    resp
}

pub async fn scan_sensitive_text(state: &AppState) -> ApiResponse<Vec<SensitiveScanFinding>> {
    match state
        .db
        .read(|conn| {
            let prefs = load_cloud_preferences_on_conn(conn)?;
            let bundle = build_full_whitelist_bundle_on_conn(conn, &prefs)?;
            Ok(scan_free_text_sensitive_findings(&bundle))
        })
        .await
    {
        Ok(findings) => ApiResponse::ok(findings, "已完成上传前自由文本敏感信息检测"),
        Err(e) => ApiResponse::internal_error(e),
    }
}

fn skipped_sync(lane: &str, version: u64, message: &str) -> ApiResponse<CloudSyncResult> {
    ApiResponse::ok(CloudSyncResult {
        lane: lane.to_string(), skipped: true, head_version: version, content_sha256: String::new(),
        byte_length: 0, sensitive_warnings: Vec::new(), synced_at: now_iso_shanghai(),
    }, message)
}

fn can_receive_progress(overview: &CloudStatusOverview) -> bool {
    overview.configured && overview.session.is_some() && overview.local_cloud_version > 0
        && overview.sync_preferences.cloud_sync_enabled && overview.sync_preferences.question_bank
        && overview.open_conflict_count == 0
}

fn progress_ahead(overview: &CloudStatusOverview) -> bool {
    overview.remote_cloud_version.is_some_and(|v| v > overview.local_cloud_version)
        && overview.backups.iter().map(|b| b.version).max()
            .is_some_and(|v| v > 0 && v <= overview.local_cloud_version)
}

async fn receive_progress(
    state: &AppState, client: &CloudHttpClient, overview: &CloudStatusOverview,
) -> Result<u64, CoreApiError> {
    let secret = load_session_secret(state).ok_or_else(|| CoreApiError::internal("请重新登录"))?;
    pull_remote_progress(
        state, client, &overview.runtime_config, &secret, &active_school_manifest().school_id,
        &overview.active_owner_space_id, overview.local_cloud_version,
        overview.remote_cloud_version.ok_or_else(|| CoreApiError::internal("无法确认云端版本"))?,
    ).await
}

// 启动和回到前台只合并连续的进度批次，绝不发起上传或替换题库。
async fn pull_progress_only(state: &AppState) -> ApiResponse<CloudSyncResult> {
    let local = match read_local_overview_base(state, false).await {
        Ok(value) => value,
        Err(e) => return ApiResponse::internal_error(e),
    };
    if !can_receive_progress(&local) {
        return skipped_sync("pull_progress", local.local_cloud_version, "未开启进度同步或需先核对差异");
    }
    let client = match CloudHttpClient::new() {
        Ok(client) => client,
        Err(error) => return ApiResponse::internal_error(error),
    };
    let status = read_sync_overview_with_client(state, &client).await;
    let Some(overview) = status.data else {
        return ApiResponse::err(status.code, status.message);
    };
    if !progress_ahead(&overview) {
        if overview.remote_cloud_version.is_some_and(|v| v != overview.local_cloud_version) {
            return ApiResponse::err(ApiCode::VersionConflict, "云端备份已变化，请先核对差异");
        }
        return skipped_sync("pull_progress", overview.local_cloud_version, "学习进度已是最新");
    }
    match receive_progress(state, &client, &overview).await {
        Ok(version) => ApiResponse::ok(CloudSyncResult {
            lane: "pull_progress".into(), skipped: false, head_version: version,
            content_sha256: String::new(), byte_length: 0, sensitive_warnings: Vec::new(),
            synced_at: now_iso_shanghai(),
        }, "已接收其他设备的学习进度，未消耗上传额度"),
        Err(error) => ApiResponse::err(error.code, error.message),
    }
}

pub async fn sync_now(
    state: &AppState,
    input: CloudSyncNowInput,
) -> ApiResponse<CloudSyncResult> {
    if input.lane == "pull_progress" {
        return pull_progress_only(state).await;
    }
    submit_changes(state, input, false, None).await
}

async fn submit_changes(
    state: &AppState,
    input: CloudSyncNowInput,
    automatic: bool,
    clear: Option<&'static str>,
) -> ApiResponse<CloudSyncResult> {
    let lane = match input.lane.as_str() {
        "progress_events" => "progress_events",
        "full_backup" => "full_backup",
        _ => return ApiResponse::validation_error("未知的云端同步类型"),
    };

    let Some(secret) = load_session_secret(state) else {
        return ApiResponse::unauthenticated("请先登录云账号后再执行云端同步");
    };

    let prep = state
        .db
        .read({
            let lane = lane.to_string();
            move |conn| {
                let cfg = load_runtime_config_on_conn(conn);
                let session = load_local_session_on_conn(conn)?;
                let space = active_owner_space_id(conn)?;
                let device_id = local_device_id(conn)?;
                let prefs = load_cloud_preferences_on_conn(conn)?;
                let sync_meta: (i64, Option<String>, bool) = conn
                    .query_row(
                        "SELECT cloud_version, last_payload_hash,
                            EXISTS(SELECT 1 FROM sync_outbox WHERE owner_space_id=?1 AND lane='full_backup'
                                AND entity_type='snapshot' AND status IN ('pending','failed','sending'))
                         FROM sync_state WHERE owner_space_id = ?1",
                        [&space],
                        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
                    )
                    .map_err(|e| e.to_string())?;
                let saved_index = delta::load(conn, &space)?;

                if lane == "progress_events" {
                    let (events, event_ids, deferred_count) = load_eligible_progress_events_on_conn(
                        conn,
                        &space,
                        saved_index.as_ref(),
                        500,
                    )?;
                    let payload = json!({
                        "kind": "progress_events",
                        "schemaVersion": 1,
                        "schoolId": active_school_manifest().school_id,
                        "deviceId": device_id,
                        "events": events,
                    });
                    assert_no_forbidden_payload_fields(&payload, "$progress")?;
                    Ok((
                        cfg,
                        session,
                        space,
                        device_id,
                        sync_meta.0.max(0) as u64,
                        sync_meta.1,
                        sync_meta.2,
                        saved_index,
                        payload,
                        None,
                        event_ids,
                        deferred_count,
                        prefs,
                    ))
                } else {
                    let bundle = build_full_whitelist_bundle_on_conn(conn, &prefs)?;
                    let payload = serde_json::to_value(&bundle).map_err(|e| e.to_string())?;
                    let mcp_snap = if sync_meta.0 == 0 { Some(build_mcp_snapshot_on_conn(conn, &prefs)?) } else { None };
                    Ok((
                        cfg,
                        session,
                        space,
                        device_id,
                        sync_meta.0.max(0) as u64,
                        sync_meta.1,
                        sync_meta.2,
                        saved_index,
                        payload,
                        mcp_snap,
                        Vec::<String>::new(),
                        0usize,
                        prefs,
                    ))
                }
            }
        })
        .await;

    let (
        cfg,
        session_opt,
        space,
        device_id,
        mut local_version,
        last_payload_hash,
        pending_commit,
        mut saved_index,
        payload_val,
        mcp_snap,
        mut event_ids,
        mut deferred_progress_count,
        prefs,
    ) = match prep {
        Ok(v) => v,
        Err(e) => return ApiResponse::internal_error(e),
    };

    let Some(session) = session_opt else {
        return ApiResponse::unauthenticated("请先登录云账号");
    };
    if !is_runtime_configured(&cfg) {
        return ApiResponse::validation_error("尚未配置云服务节点地址");
    }
    if session.owner_space_id != space {
        return ApiResponse::session_expired("当前云账号与数据空间不匹配，请重新登录");
    }
    if lane == "progress_events" && !prefs.question_bank {
        return ApiResponse::validation_error("已关闭题库与学习进度同步");
    }
    if !prefs.cloud_sync_enabled && clear.is_none() {
        return ApiResponse::validation_error("请先在“自动获取与同步”中开启云端同步总开关");
    }

    if lane == "progress_events" && !pending_commit && local_version > 0 {
        let Some(index) = &saved_index else {
            return if automatic {
                skipped_sync(lane, local_version, "更新后请先手动执行一次普通同步")
            } else {
                ApiResponse::validation_error("请先执行一次普通同步以确认云端题库基线")
            };
        };
        if event_ids.is_empty() && deferred_progress_count > 0 {
            return if automatic {
                skipped_sync(
                    lane,
                    local_version,
                    &format!(
                        "有 {} 条新增题库/题目的学习记录等待普通同步一并上传",
                        deferred_progress_count
                    ),
                )
            } else {
                ApiResponse::validation_error(format!(
                    "有 {} 条新增题库或题目的学习记录尚未同步到云端，请先执行一次普通同步，再单独同步学习进度",
                    deferred_progress_count
                ))
            };
        }
        let has_eligible = payload_val["events"].as_array().into_iter().flatten().any(|ev| {
            delta::event_has_synced_question(
                index,
                ev["bankId"].as_str().unwrap_or(""),
                ev["questionId"].as_str().unwrap_or(""),
                ev["eventType"].as_str().unwrap_or(""),
            )
        });
        if !event_ids.is_empty() && !has_eligible {
            return if automatic {
                skipped_sync(lane, local_version, "新增题库或题目尚未同步，等待普通同步一并上传")
            } else {
                ApiResponse::validation_error("新增的题库或题目尚未同步到云端，请先执行一次普通同步，再单独同步学习进度")
            };
        }
    }
    if automatic {
        if local_version == 0 {
            return skipped_sync(lane, 0, "请先手动上传或恢复已有备份");
        }
        if lane == "full_backup" {
            let Some(index) = &saved_index else {
                return skipped_sync(lane, local_version, "更新后请先手动核对云端版本");
            };
            if !pending_commit {
                let unchanged = last_payload_hash.as_deref() == Some(delta::fingerprint(&payload_val).as_str());
                if unchanged || match delta::changes(&payload_val, index.clone(), None, prefs.exams) {
                    Ok((_, patch)) => patch.is_none(),
                    Err(e) => return ApiResponse::validation_error(e),
                } {
                    return skipped_sync(lane, local_version, "本机没有新改动");
                }
            }
        }
        if lane == "progress_events" && event_ids.is_empty() {
            return skipped_sync(lane, local_version, "没有新的学习进度");
        }
    }
    let client = match CloudHttpClient::new() {
        Ok(client) => client,
        Err(err) => return ApiResponse::internal_error(err),
    };
    let head_path = format!("/sync/head?view=sync&schoolId={}", session.school_id);
    let head_data = match client
        .call_core_api(&cfg, Method::GET, &head_path, Some(&secret), None)
        .await
    {
        Ok(data) => data,
        Err(err) => return ApiResponse::err(err.code, err.message),
    };
    if head_data["profile"]["userId"].as_str() != Some(session.user_id.as_str())
        || head_data["profile"]["schoolId"].as_str() != Some(session.school_id.as_str()) {
        return ApiResponse::session_expired("云端会话与本机账号不匹配，请重新登录");
    }
    let max_chunk_bytes = head_data["quota"]["maxChunkBytes"]
        .as_u64()
        .map(|value| value as usize)
        .unwrap_or(crate::features::cloud::packager::MAX_SYNC_CHUNK_BYTES)
        .clamp(65_536, crate::features::cloud::packager::MAX_SYNC_CHUNK_BYTES);
    let remote_head_version = match head_data["head"]["headVersion"].as_u64() {
        Some(version) => version,
        None if head_data.get("head").is_some_and(Value::is_null) => 0,
        _ => return ApiResponse::internal_error("无法确认云端版本，已保留本机数据"),
    };
    let latest = head_data["head"]["backupRefs"].as_array().and_then(|items| items.first());
    let initial = latest.is_none() && (head_data["head"].is_null()
        || head_data["head"]["backupRefs"].is_array());
    let supports_prefs_merge = head_data["preferencesMergeVersion"]
        .as_u64()
        .is_some_and(|v| v >= 1);
    if head_data["recordDeltaVersion"].as_u64() != Some(1) {
        return ApiResponse::validation_error("云服务尚未支持增量同步，已保留本机改动");
    }
    if initial && (automatic || clear.is_some() || lane == "progress_events") {
        return ApiResponse::validation_error("请先手动完成首次全量上传");
    }
    if initial && !super::packager::has_upload_content(&payload_val) {
        return ApiResponse::validation_error("当前同步范围内没有可上传的数据，请先迁入游客数据或添加内容");
    }
    if initial && remote_head_version > 0 && !prefs.question_bank {
        return ApiResponse::validation_error("云端有早期学习进度，请开启题库同步后再合并");
    }
    if !initial && latest.is_none() {
        return ApiResponse::backup_invalid("云端已有进度但缺少恢复点，请先核对数据");
    }
    let prepared_version = local_version;
    match reconcile_backup(state, &space, &device_id, local_version, &head_data["head"]).await {
        Ok(Some(index)) => {
            saved_index = Some(index);
            local_version += 1;
        }
        Ok(None) => {}
        Err(e) => return ApiResponse::internal_error(e),
    }
    if !initial && local_version == 0 {
        return ApiResponse::err(ApiCode::VersionConflict, "云端已有备份，请先从云端恢复或核对差异");
    }
    if remote_head_version < local_version {
        return ApiResponse::err(ApiCode::VersionConflict, "云端版本比本机记录的版本更早，已停止上传");
    }
    let mut effective_version = local_version;
    let mut payload_val = payload_val;
    if remote_head_version > effective_version && (initial || (prefs.question_bank
        && latest.and_then(|b| b["version"].as_u64()).is_some_and(|v| v <= effective_version))) {
        effective_version = match pull_remote_progress(
            state,
            &client,
            &cfg,
            &secret,
            &session.school_id,
            &space,
            effective_version,
            remote_head_version,
        )
        .await
        {
            Ok(version) => version,
            Err(err) => return ApiResponse::err(err.code, err.message),
        };
        if lane == "full_backup" && effective_version > local_version {
            let rebuild_prefs = prefs.clone();
            let rebuilt = state
                .db
                .read(move |conn| {
                    let bundle = build_full_whitelist_bundle_on_conn(conn, &rebuild_prefs)?;
                    let payload = serde_json::to_value(&bundle).map_err(|e| e.to_string())?;
                    Ok((payload, delta::load(conn, &active_owner_space_id(conn)?)?))
                })
                .await;
            match rebuilt {
                Ok((payload, index)) => {
                    payload_val = payload;
                    saved_index = index;
                }
                Err(err) => return ApiResponse::internal_error(err),
            }
        }
    }

    // 补记回执或拉取其他设备的事件后，用最新索引重新流式筛选可同步的学习事件，避免队列饥饿。
    if lane == "progress_events" && prepared_version < effective_version && remote_head_version == effective_version {
        let current = space.clone();
        let reloaded = state
            .db
            .read(move |conn| {
                let index = delta::load(conn, &current)?;
                let (events, ids, deferred) =
                    load_eligible_progress_events_on_conn(conn, &current, index.as_ref(), 500)?;
                Ok((index, events, ids, deferred))
            })
            .await;
        match reloaded {
            Ok((index, events, ids, deferred)) => {
                saved_index = index;
                event_ids = ids;
                deferred_progress_count = deferred;
                payload_val["events"] = Value::Array(events);
            }
            Err(e) => return ApiResponse::internal_error(e),
        }
    }
    if lane == "progress_events" && remote_head_version == effective_version {
        if event_ids.is_empty() && deferred_progress_count > 0 {
            return if automatic {
                skipped_sync(
                    lane,
                    effective_version,
                    &format!(
                        "有 {} 条新增题库/题目的学习记录等待普通同步一并上传",
                        deferred_progress_count
                    ),
                )
            } else {
                ApiResponse::validation_error(format!(
                    "有 {} 条新增题库或题目的学习记录尚未同步到云端，请先执行一次普通同步，再单独同步学习进度",
                    deferred_progress_count
                ))
            };
        }
        if !event_ids.is_empty() {
            let Some(index) = &saved_index else {
                return if automatic {
                    skipped_sync(lane, effective_version, "更新后请先手动执行一次普通同步")
                } else {
                    ApiResponse::validation_error("请先执行一次普通同步以确认云端题库基线")
                };
            };
            filter_synced_progress(index, &mut payload_val, &mut event_ids);
            if event_ids.is_empty() {
                return if automatic {
                    skipped_sync(lane, effective_version, "新增题库或题目尚未同步，等待普通同步一并上传")
                } else {
                    ApiResponse::validation_error("新增的题库或题目尚未同步到云端，请先执行一次普通同步，再单独同步学习进度")
                };
            }
        }
    }
    if remote_head_version != effective_version || (lane == "progress_events" && event_ids.is_empty()) {
        if remote_head_version != effective_version {
            let conflict_space = space.clone();
            let conflict_lane = lane.to_string();
            let remote_file = head_data["head"]["backupRefs"]
                .as_array()
                .and_then(|items| items.first())
                .and_then(|item| item["fileId"].as_str())
                .unwrap_or("")
                .to_string();
            let _ = state
                .db
                .write_tx(move |tx| {
                    let now = now_iso_shanghai();
                    let conflict_id = format!("conf_{conflict_space}_{remote_head_version}_{effective_version}");
                    tx.execute(
                        "INSERT OR IGNORE INTO sync_conflicts (
                             conflict_id, owner_space_id, entity_type, entity_id,
                             field_name, base_json, local_json, remote_json,
                             status, created_at
                         ) VALUES (?1, ?2, 'cloud_snapshot', ?3,
                                   'head_version', ?4, ?5, ?6, 'open', ?7)",
                        params![
                            conflict_id,
                            conflict_space,
                            conflict_lane,
                            json!({ "baseVersion": effective_version }).to_string(),
                            json!({ "localVersion": effective_version }).to_string(),
                            json!({
                                "serverVersion": remote_head_version,
                                "manifestFileId": remote_file
                            })
                            .to_string(),
                            now,
                        ],
                    )
                    .map_err(|e| e.to_string())?;
                    Ok(())
                })
                .await;
            return ApiResponse::err(
                ApiCode::VersionConflict,
                "云端已有更新的完整备份，请先解决同步冲突",
            );
        }
        return ApiResponse::ok(
            CloudSyncResult {
                lane: lane.to_string(),
                skipped: true,
                head_version: effective_version,
                content_sha256: last_payload_hash.unwrap_or_default(),
                byte_length: 0,
                sensitive_warnings: Vec::new(),
                synced_at: now_iso_shanghai(),
            },
            "暂无新的本地学习记录需要上传（未消耗额度）",
        );
    }

    let mut next_index = saved_index;
    let mut wire_kind = lane;
    let mut changed_payload = None;
    let fingerprint = delta::fingerprint(&payload_val);
    if lane == "full_backup" {
        // 旧客户端只存了整包摘要。升级后首次手动同步时至多读取一次同版本恢复点。
        if !initial && next_index.is_none() {
            let Some(file) = latest else {
                return ApiResponse::backup_invalid("云端备份不可用");
            };
            let Some(id) = file["fileId"].as_str() else {
                return ApiResponse::backup_invalid("缺少恢复点编号");
            };
            let (encoded, sha) = match download_backup_payload(state, id).await {
                Ok(v) => v,
                Err(err) => return ApiResponse::err(err.code, err.message),
            };
            if sha.as_deref() != file["contentSha256"].as_str() {
                return ApiResponse::backup_invalid("备份校验值与云端清单不一致");
            }
            let baseline = match decode_and_verify_backup(id, &encoded, sha.as_deref()) {
                Ok((bundle, preview)) if preview.school_matches => json!(bundle),
                _ => return ApiResponse::backup_invalid("无法核对旧版恢复点，已保留本机数据"),
            };
            next_index = match delta::changes(&baseline, Default::default(), None, true) {
                Ok((mut index, _)) => {
                    // 旧版没有逐条回执，不能把本机缺席的记录一律当成删除。
                    let present = match delta::changes(&payload_val, Default::default(), None, prefs.exams) {
                        Ok((index, _)) => index,
                        Err(e) => return ApiResponse::validation_error(e),
                    };
                    delta::retain_present(&mut index, &present);
                    Some(index)
                },
                Err(e) => return ApiResponse::backup_invalid(e),
            };
        }
        let (index, patch) = match delta::changes(&payload_val,
            next_index.unwrap_or_default(), clear, prefs.exams) {
            Ok(value) => value,
            Err(e) => return ApiResponse::validation_error(e),
        };
        next_index = Some(index);
        if !initial {
            let Some(patch) = patch else {
                let current = space.clone();
                if let Err(e) = state.db.write_tx(move |tx| {
                    if active_owner_space_id(tx)? != current {
                        return Err("账号已经切换".to_string());
                    }
                    if let Some(index) = &next_index {
                        delta::save(tx, &current, index)?;
                    }
                    tx.execute("UPDATE sync_state SET last_payload_hash=?1 WHERE owner_space_id=?2",
                        params![fingerprint, &current]).map_err(|e| e.to_string())?;
                    tx.execute("DELETE FROM sync_outbox WHERE owner_space_id=?1 AND lane='full_backup'
                                AND entity_type='snapshot' AND status IN ('pending','failed','sending') AND base_revision<=?2",
                        params![&current, effective_version as i64]).map_err(|e| e.to_string())?;
                    delta::clear_confirmed_progress(tx, &current)?;
                    Ok(())
                }).await {
                    return ApiResponse::internal_error(e);
                }
                return skipped_sync(lane, effective_version, "没有需要上传的改动");
            };
            if patch["values"].get("preferences").is_some() && !supports_prefs_merge {
                return ApiResponse::validation_error(
                    "云服务尚未支持个性化设置按键合并，已保留本机改动，请待云服务升级后再同步",
                );
            }
            wire_kind = "record_delta";
            changed_payload = Some(patch);
        }
    } else if let (Some(index), Some(events)) = (&mut next_index, payload_val["events"].as_array()) {
        delta::remember_events(index, events);
    }

    let wire_payload = changed_payload.as_ref().unwrap_or(&payload_val);
    let records = if wire_kind == "record_delta" { &wire_payload["upsert"] } else { wire_payload };
    let findings = if lane == "full_backup" && !input.ignore_sensitive_warnings {
        scan_sensitive_rows(
            records["questions"].as_array().map(Vec::as_slice).unwrap_or_default(),
            records["countdowns"].as_array().map(Vec::as_slice).unwrap_or_default(),
        )
    } else { Vec::new() };
    if !findings.is_empty() {
        return ApiResponse {
            ok: false,
            code: ApiCode::ValidationError,
            message: format!(
                "上传前检测到 {} 处可能包含个人隐私信息的自由文本，请确认后再继续上传",
                findings.len()
            ),
            data: Some(CloudSyncResult {
                lane: lane.to_string(),
                skipped: true,
                head_version: effective_version,
                content_sha256: String::new(),
                byte_length: 0,
                sensitive_warnings: findings,
                synced_at: now_iso_shanghai(),
            }),
        };
    }

    let (gzip_b64, content_sha256, byte_length, _) =
        match pack_gzip_payload_with_limit(wire_payload, max_chunk_bytes) {
            Ok(v) => v,
            Err(e) => return ApiResponse::validation_error(e),
        };

    let identity = delta::digest(&json!([space, wire_kind, effective_version, content_sha256]));
    let batch_id = format!("b_{}", &identity[..32]);

    // 落盘一条待传队列记录（崩溃或弱网时可按原 batchId 幂等重试）
    let pending = if lane == "full_backup" {
        json!([next_index, clear.is_none().then_some(&fingerprint), clear.is_none() && prefs.question_bank]).to_string()
    } else {
        "{}".to_string()
    };
    let outbox_space = space.clone();
    let outbox_batch = batch_id.clone();
    let outbox_lane = if lane == "progress_events" {
        "learning_progress"
    } else {
        "full_backup"
    };
    if let Err(err) = state
        .db
        .write_tx(move |tx| {
            if active_owner_space_id(tx)? != outbox_space || load_cloud_preferences_on_conn(tx)? != prefs {
                return Err("账号或同步范围已经变更，请重新同步".to_string());
            }
            let now = now_iso_shanghai();
            tx.execute(
                "DELETE FROM sync_outbox WHERE owner_space_id=?1 AND lane=?2 AND entity_type='snapshot'
                 AND base_revision<=?3 AND status IN ('pending','failed','sending')",
                params![outbox_space, outbox_lane, effective_version as i64],
            ).map_err(|e| e.to_string())?;
            tx.execute(
                "INSERT OR REPLACE INTO sync_outbox (
                     op_id, owner_space_id, lane, entity_type, entity_id, op_type,
                     base_revision, payload_json, status, batch_id, retry_count, created_at, updated_at
                 ) VALUES (?1, ?2, ?3, 'snapshot', ?1, 'commit', ?4, ?6, 'sending', ?1, 0, ?5, ?5)",
                params![outbox_batch, outbox_space, outbox_lane, effective_version as i64, now, pending],
            )
            .map_err(|e| e.to_string())?;
            Ok(())
        })
        .await
    {
        return ApiResponse::internal_error(err);
    }

    let mut commit_req = json!({
        "batchId": batch_id,
        "deviceId": device_id,
        "schoolId": session.school_id,
        "kind": wire_kind,
        "recordDeltaVersion": 1,
        "baseVersion": effective_version,
        "contentSha256": content_sha256,
        "byteLength": byte_length,
        "chunkRefs": [],
        "payloadGzipBase64": gzip_b64,
    });
    if let Some(snap) = mcp_snap.filter(|_| initial) {
        commit_req["mcpSnapshot"] = snap;
    }

    match client
        .call_core_api(&cfg, Method::POST, "/sync/commit", Some(&secret), Some(&commit_req))
        .await
    {
        Ok(receipt) => {
            let skipped = receipt["skipped"].as_bool().unwrap_or(false);
            let next_version = effective_version + u64::from(!skipped);
            if receipt["headVersion"].as_u64() != Some(next_version) ||
                (!skipped && receipt["batchId"].as_str() != Some(&batch_id)) {
                return ApiResponse::internal_error("同步回执与本次提交不符，已保留本机改动");
            }
            let now_iso = now_iso_shanghai();
            let fp_store = clear.is_none().then_some(fingerprint);
            let space_store = space.clone();
            let batch_store = batch_id.clone();
            let lane_store = lane.to_string();
            let log_kind = wire_kind.to_string();
            // 仅确认本次实际打包的事件，避免误标上传过程中新增或被排除的学习记录。
            let event_ids_store = if clear.is_some() {
                Vec::new()
            } else if lane == "full_backup" {
                payload_val["learningEvents"].as_array().into_iter().flatten()
                    .filter_map(|event| event["eventId"].as_str().map(str::to_owned))
                    .collect()
            } else {
                event_ids
            };

            if let Err(err) = state
                .db
                .write_tx(move |tx| {
                    if active_owner_space_id(tx)? != space_store {
                        return Err("账号已经切换，未应用旧回执".to_string());
                    }
                    ensure_sync_state_row(tx, &space_store)?;
                    let now = now_iso_shanghai();
                    if lane_store == "full_backup" {
                        tx.execute(
                            "UPDATE sync_state
                             SET cloud_version = ?1, last_full_sync_at = ?2, last_payload_hash = ?3, updated_at = ?2
                             WHERE owner_space_id = ?4",
                            params![next_version as i64, &now, &fp_store, &space_store],
                        )
                        .map_err(|e| e.to_string())?;
                    } else {
                        tx.execute(
                            "UPDATE sync_state
                             SET cloud_version = ?1, last_progress_sync_at = ?2, updated_at = ?2
                             WHERE owner_space_id = ?3",
                            params![next_version as i64, &now, &space_store],
                        )
                        .map_err(|e| e.to_string())?;
                    }
                    tx.execute(
                        "UPDATE qb_learning_events SET synced_batch_id = ?1
                         WHERE owner_space_id = ?2 AND synced_batch_id IS NULL
                           AND event_id IN (SELECT value FROM json_each(?3))",
                        params![&batch_store, &space_store, json!(event_ids_store).to_string()],
                    ).map_err(|e| e.to_string())?;
                    if let Some(index) = &mut next_index {
                        if lane_store == "progress_events" {
                            super::packager::remember_progress_states(tx, &space_store, index, &event_ids_store)?;
                        }
                        delta::save(tx, &space_store, index)?;
                    }
                    delta::clear_confirmed_progress(tx, &space_store)?;
                    tx.execute("DELETE FROM sync_outbox WHERE owner_space_id = ?1 AND lane = ?2
                                AND entity_type='snapshot' AND (batch_id = ?3 OR (?5 AND status IN ('pending','failed','sending') AND base_revision <= ?4))",
                               params![&space_store, outbox_lane, &batch_store, effective_version as i64, clear.is_none()])
                        .map_err(|e| e.to_string())?;
                    append_sync_log_on_tx(
                        tx,
                        "cloud_sync",
                        &log_kind,
                        if skipped { "skipped" } else { "ok" },
                        &format!(
                            "{}（版本 v{}，{} 字节）",
                            if skipped { "云端无变化已跳过" } else { "云端同步成功" },
                            next_version,
                            byte_length
                        ),
                    )?;
                    Ok(())
                })
                .await
            {
                return ApiResponse::internal_error(format!("云端已提交，本机保存同步回执失败：{err}"));
            }

            ApiResponse::ok(
                CloudSyncResult {
                    lane: lane.to_string(),
                    skipped,
                    head_version: next_version,
                    content_sha256,
                    byte_length,
                    sensitive_warnings: Vec::new(),
                    synced_at: now_iso,
                },
                if skipped {
                    "云端数据无变化，已跳过上传"
                } else {
                    match wire_kind {
                        "full_backup" => "首次全量上传成功，未占用今日额度",
                        "record_delta" => "改动已同步到云端",
                        _ => "学习进度已同步",
                    }
                },
            )
        }
        Err(err) => {
            // 若命中版本冲突，记录一条待解决冲突以便用户在 UI 中逐项合并或覆盖
            let err_msg = err.message.clone();
            let err_code = err.code.clone();
            let err_data = err.data.clone();
            let space_fail = space.clone();
            let batch_fail = batch_id.clone();
            let lane_fail = lane.to_string();

            let _ = state
                .db
                .write_tx(move |tx| {
                    let now = now_iso_shanghai();
                    let _ = tx.execute(
                        "UPDATE sync_outbox SET status = 'failed', retry_count = retry_count + 1,
                         last_error = ?1, updated_at = ?2 WHERE batch_id = ?3",
                        params![&err_msg, &now, &batch_fail],
                    );
                    if err_code == ApiCode::VersionConflict {
                        let server_v = err_data
                            .as_ref()
                            .and_then(|d| d["serverVersion"].as_u64())
                            .unwrap_or(effective_version + 1);
                        let remote_file = err_data
                            .as_ref()
                            .and_then(|d| d["manifestFileId"].as_str())
                            .unwrap_or("");
                        let cid = format!("conf_{space_fail}_{server_v}_{effective_version}");
                        let _ = tx.execute(
                            "INSERT OR IGNORE INTO sync_conflicts (
                                 conflict_id, owner_space_id, entity_type, entity_id, field_name,
                                 base_json, local_json, remote_json, status, created_at
                             ) VALUES (?1, ?2, 'cloud_snapshot', ?3, 'head_version', ?4, ?5, ?6, 'open', ?7)",
                            params![
                                cid,
                                &space_fail,
                                &lane_fail,
                                json!({ "baseVersion": effective_version }).to_string(),
                                json!({ "localVersion": effective_version, "batchId": batch_fail }).to_string(),
                                json!({ "serverVersion": server_v, "manifestFileId": remote_file }).to_string(),
                                &now,
                            ],
                        );
                    }
                    let _ = append_sync_log_on_tx(tx, "cloud_sync", &lane_fail, "error", &err_msg);
                    Ok(())
                })
                .await;

            ApiResponse::err(err.code, err.message)
        }
    }
}

pub async fn list_conflicts(state: &AppState) -> ApiResponse<Vec<SyncConflictView>> {
    match state
        .db
        .read(|conn| {
            let space = active_owner_space_id(conn)?;
            let mut stmt = conn
                .prepare(
                    "SELECT conflict_id, entity_type, entity_id, field_name,
                            base_json, local_json, remote_json, status, created_at
                     FROM sync_conflicts
                     WHERE owner_space_id = ?1 AND status = 'open'
                     ORDER BY created_at DESC",
                )
                .map_err(|e| e.to_string())?;
            let rows = stmt
                .query_map([&space], |r| {
                    Ok(SyncConflictView {
                        conflict_id: r.get(0)?,
                        entity_type: r.get(1)?,
                        entity_id: r.get(2)?,
                        field_name: r.get(3)?,
                        base_json: r.get(4)?,
                        local_json: r.get(5)?,
                        remote_json: r.get(6)?,
                        status: r.get(7)?,
                        created_at: r.get(8)?,
                    })
                })
                .map_err(|e| e.to_string())?;
            let mut out = Vec::new();
            for item in rows {
                out.push(item.map_err(|e| e.to_string())?);
            }
            Ok(out)
        })
        .await
    {
        Ok(list) => ApiResponse::ok(list, "已读取同步冲突列表"),
        Err(e) => ApiResponse::internal_error(e),
    }
}

pub async fn resolve_conflict(
    state: &AppState,
    input: ResolveConflictInput,
) -> ApiResponse<Vec<SyncConflictView>> {
    if !matches!(
        input.resolution.as_str(),
        "keep_local" | "keep_remote" | "keep_both"
    ) {
        return ApiResponse::validation_error("无效的冲突解决策略");
    }
    // 并发互斥由 commands::cloud_resolve_conflict 顶层统一持有 state.cloud_operation，严禁在此重入加锁。
    let overwrite = input.resolution == "keep_remote";

    let conflict_info = match state
        .db
        .read({
            let cid = input.conflict_id.clone();
            move |conn| {
                let space = active_owner_space_id(conn)?;
                let remote_json = conn
                    .query_row(
                        "SELECT remote_json FROM sync_conflicts
                         WHERE conflict_id = ?1 AND owner_space_id = ?2 AND status = 'open'",
                        params![cid, &space],
                        |r| r.get::<_, Option<String>>(0),
                    )
                    .optional()
                    .map_err(|e| e.to_string())?;
                let Some(remote_json) = remote_json else {
                    return Ok(None);
                };
                let fp = if overwrite {
                    compute_local_space_fingerprint_on_conn(conn, &space)?
                } else {
                    String::new()
                };
                Ok(Some((space, remote_json, fp)))
            }
        })
        .await
    {
        Ok(Some(v)) => v,
        Ok(None) => return ApiResponse::validation_error("未找到对应的冲突记录"),
        Err(e) => return ApiResponse::internal_error(e),
    };

    let (space, remote_json_opt, pre_download_fp) = conflict_info;
    let remote = remote_json_opt
        .as_deref()
        .and_then(|s| serde_json::from_str::<Value>(s).ok())
        .unwrap_or(Value::Null);
    let client = match CloudHttpClient::new() {
        Ok(client) => client,
        Err(error) => return ApiResponse::internal_error(error),
    };
    let status = read_sync_overview_with_client(state, &client).await;
    let Some(overview) = status.data else {
        return ApiResponse::err(status.code, status.message);
    };
    if overview.active_owner_space_id != space {
        return ApiResponse::session_expired("账号已切换，请重新核对冲突");
    }
    let (Some(backup), Some(version)) = (overview.backups.first(), overview.remote_cloud_version) else {
        return ApiResponse::backup_invalid("无法确认最新云端备份，已保留本机数据");
    };
    if remote["serverVersion"].as_u64() != Some(version)
        || remote["manifestFileId"].as_str() != Some(&backup.file_id) {
        let current = json!({"serverVersion":version, "manifestFileId":backup.file_id}).to_string();
        if let Err(e) = state.db.write_tx(move |tx| {
            tx.execute("UPDATE sync_conflicts SET remote_json=?1 WHERE conflict_id=?2
                        AND owner_space_id=?3 AND status='open'", params![current, input.conflict_id, space])
                .map_err(|e| e.to_string())?;
            Ok(())
        }).await {
            return ApiResponse::internal_error(e);
        }
        return ApiResponse::err(ApiCode::VersionConflict, "云端版本已变化，请重新核对后选择");
    }
    let bundle = match verified_bundle_with_client(state, &client, &overview, backup, version).await {
        Ok(value) => value,
        Err(e) => return ApiResponse::err(e.code, e.message),
    };
    let resolution = input.resolution;
    let db_path = state.db.path().map(std::path::Path::to_path_buf);
    if let Err(e) = state.db.write_tx(move |tx| {
        if active_owner_space_id(tx)? != space {
            return Err("账号已切换，请重新核对冲突".into());
        }
        if overwrite {
            let current_fp = compute_local_space_fingerprint_on_conn(tx, &space)?;
            if current_fp != pre_download_fp {
                return Err("VERSION_CONFLICT:处理冲突期间本机数据已变化，已取消覆盖，请重新核对后选择".into());
            }
        }
        let safety = if overwrite {
            create_pre_restore_safety_snapshot(db_path.as_deref())?
        } else {
            None
        };
        if resolution != "keep_local" {
            let mode = if overwrite { "overwrite" } else { "copy" };
            let sync_prefs = load_cloud_preferences_on_conn(tx)?;
            apply_restore_bundle_with_options_on_tx(
                tx,
                &bundle,
                mode,
                safety,
                sync_prefs.preferences,
            )?;
            if !bundle.learning_events.is_empty() {
                super::progress::replay_states_on_conn(tx)?;
            }
        }
        super::review::confirm_version(tx, &space, &bundle, version, &resolution, overwrite, &[])?;
        let label = match resolution.as_str() {
            "keep_local" => "保留本机",
            "keep_remote" => "采用云端",
            _ => "保留双份",
        };
        append_sync_log_on_tx(tx, "cloud_sync", "conflict_resolve", "ok",
            &format!("已解决同步冲突（{label}，云端 v{version}）"))?;
        Ok(())
    }).await {
        if let Some(msg) = e.strip_prefix("VERSION_CONFLICT:") {
            return ApiResponse::err(ApiCode::VersionConflict, msg.to_string());
        }
        return ApiResponse::internal_error(e);
    }

    let mut resp = list_conflicts(state).await;
    resp.message = "已处理该同步冲突".to_string();
    resp
}

pub(super) async fn download_backup_payload(
    state: &AppState,
    file_id: &str,
) -> Result<(String, Option<String>), CoreApiError> {
    let client = CloudHttpClient::new().map_err(CoreApiError::internal)?;
    download_backup_payload_with_client(state, &client, file_id).await
}

async fn download_backup_payload_with_client(
    state: &AppState,
    client: &CloudHttpClient,
    file_id: &str,
) -> Result<(String, Option<String>), CoreApiError> {
    let Some(secret) = load_session_secret(state) else {
        return Err(CoreApiError {
            code: ApiCode::Unauthenticated,
            message: "请先登录云账号后再下载备份".to_string(),
            data: None,
        });
    };
    let cfg = state
        .db
        .read(|conn| Ok(load_runtime_config_on_conn(conn)))
        .await
        .map_err(CoreApiError::internal)?;
    let school_id = &active_school_manifest().school_id;
    let path = format!("/sync/download/{}?schoolId={}", file_id, school_id);
    let data = client
        .call_core_api(&cfg, Method::GET, &path, Some(&secret), None)
        .await?;
    let b64 = data["payloadGzipBase64"]
        .as_str()
        .ok_or_else(|| CoreApiError {
            code: ApiCode::BackupInvalid,
            message: "云端备份内容为空".to_string(),
            data: None,
        })?
        .to_string();
    let sha = data["contentSha256"].as_str().map(ToString::to_string);
    Ok((b64, sha))
}

// 只缓存一次预览。执行前重新确认账号、恢复点与进度版本，避免重复下载已校验的批次。
struct PreviewFile {
    space: String,
    file_id: String,
    sha: String,
    backup_version: u64,
    effective_version: u64,
    encoded: String,
    appended: Vec<Value>,
    expires: Instant,
}

static PREVIEW_FILE: Mutex<Option<PreviewFile>> = Mutex::new(None);

pub(super) async fn verified_bundle(
    state: &AppState,
    overview: &CloudStatusOverview,
    backup: &BackupPointView,
    version: u64,
) -> Result<CloudSyncBundle, CoreApiError> {
    let client = CloudHttpClient::new().map_err(CoreApiError::internal)?;
    verified_bundle_with_client(state, &client, overview, backup, version).await
}

async fn verified_bundle_with_client(
    state: &AppState,
    client: &CloudHttpClient,
    overview: &CloudStatusOverview,
    backup: &BackupPointView,
    version: u64,
) -> Result<CloudSyncBundle, CoreApiError> {
    read_verified_backup(state, client, overview, backup, version, false)
        .await
        .map(|(bundle, _)| bundle)
}

async fn read_verified_backup(
    state: &AppState,
    client: &CloudHttpClient,
    overview: &CloudStatusOverview,
    backup: &BackupPointView,
    version: u64,
    cache_preview: bool,
) -> Result<(CloudSyncBundle, RestorePreview), CoreApiError> {
    if backup.version == 0 || backup.content_sha256.is_empty() || version < backup.version {
        return Err(CoreApiError::internal("云端恢复点信息不完整"));
    }
    let cached = PREVIEW_FILE.lock().ok().and_then(|mut cache| cache.take())
        .filter(|f| f.expires > Instant::now() && f.space == overview.active_owner_space_id
            && f.file_id == backup.file_id && f.sha == backup.content_sha256
            && f.backup_version == backup.version && f.effective_version == version);
    let (encoded, cached_events) = if let Some(file) = cached {
        (file.encoded, Some(file.appended))
    } else {
        let (data, sha) = download_backup_payload_with_client(state, client, &backup.file_id).await?;
        if sha.as_deref() != Some(&backup.content_sha256) {
            return Err(CoreApiError::internal("备份与云端清单校验值不一致"));
        }
        (data, None)
    };
    let (mut bundle, mut preview) = decode_and_verify_backup(
        &backup.file_id, &encoded, Some(&backup.content_sha256)
    ).map_err(|message| CoreApiError { code: ApiCode::BackupInvalid, message, data: None })?;
    if !preview.school_matches {
        return Err(CoreApiError::internal("备份学校或版本不匹配，已取消恢复"));
    }
    let base_count = bundle.learning_events.len();
    if let Some(events) = cached_events {
        bundle.learning_events.extend(events);
    } else if version > backup.version {
        let secret = load_session_secret(state).ok_or_else(|| CoreApiError::internal("请重新登录"))?;
        let batches = super::progress::fetch_progress(
            client, &overview.runtime_config, &secret, &bundle.school_id, backup.version,
        ).await?;
        if batches.last().map(|row| row.0) != Some(version) {
            return Err(CoreApiError::internal("云端学习进度已变化，请刷新后重试"));
        }
        let mut ids: std::collections::HashSet<String> = bundle.learning_events.iter()
            .filter_map(|e| e["eventId"].as_str().map(str::to_owned)).collect();
        for (_, _, payload) in batches {
            for event in payload["events"].as_array().into_iter().flatten() {
                let id = event["eventId"].as_str().filter(|s| !s.is_empty())
                    .ok_or_else(|| CoreApiError::internal("云端答题记录缺少编号"))?;
                if ids.insert(id.to_owned()) {
                    bundle.learning_events.push(event.clone());
                }
            }
        }
    }
    let has_study = !bundle.banks.is_empty() || !bundle.questions.is_empty()
        || !bundle.learning_events.is_empty() || !bundle.exam_sessions.is_empty()
        || !bundle.question_states.is_empty() || !bundle.exam_items.is_empty()
        || !bundle.bank_exam_links.is_empty();
    if bundle.question_bank_included == Some(false) && has_study {
        return Err(CoreApiError {
            code: ApiCode::BackupInvalid,
            message: "备份的题库范围和实际内容不一致".into(),
            data: None,
        });
    }
    preview.backup_version = Some(backup.version);
    preview.effective_version = Some(version);
    preview.appended_progress_event_count = Some(bundle.learning_events.len() - base_count);
    preview.includes_latest_progress = Some(version > backup.version);
    preview.learning_event_count = bundle.learning_events.len();
    if cache_preview {
        if let Ok(mut cache) = PREVIEW_FILE.lock() {
            *cache = Some(PreviewFile {
                space: overview.active_owner_space_id.clone(),
                file_id: backup.file_id.clone(),
                sha: backup.content_sha256.clone(),
                backup_version: backup.version,
                effective_version: version,
                encoded,
                appended: bundle.learning_events[base_count..].to_vec(),
                expires: Instant::now() + Duration::from_secs(600),
            });
        }
    }
    Ok((bundle, preview))
}

pub(super) fn compute_local_space_fingerprint_on_conn(
    conn: &Connection,
    space: &str,
) -> Result<String, String> {
    let all_prefs = crate::features::sync_center::models::CloudSyncScopePreferences {
        cloud_sync_enabled: true,
        auto_nightly_sync: false,
        auto_progress_sync: false,
        question_bank: true,
        schedule: true,
        exams: true,
        tasks: true,
        electricity_summary: true,
        library_seat_summary: true,
        preferences: true,
    };
    let bundle = build_full_whitelist_bundle_on_conn(conn, &all_prefs)?;
    let bundle_val = serde_json::to_value(&bundle).map_err(|e| e.to_string())?;
    let bundle_fp = delta::fingerprint(&bundle_val);
    let (practice_count, practice_latest): (i64, Option<String>) = conn
        .query_row(
            "SELECT COUNT(*), MAX(updated_at) FROM qb_practice_sessions WHERE owner_space_id = ?1",
            [space],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .map_err(|e| e.to_string())?;
    Ok(super::packager::hex_sha256(
        format!(
            "{}:{}:{}:{}",
            space,
            bundle_fp,
            practice_count,
            practice_latest.unwrap_or_default()
        )
        .as_bytes(),
    ))
}

pub async fn preview_restore(state: &AppState, file_id: String) -> ApiResponse<RestorePreview> {
    let local_fp = match state
        .db
        .read(|conn| {
            let space = active_owner_space_id(conn)?;
            compute_local_space_fingerprint_on_conn(conn, &space)
        })
        .await
    {
        Ok(fp) => Some(fp),
        Err(e) => return ApiResponse::internal_error(e),
    };
    let client = match CloudHttpClient::new() {
        Ok(client) => client,
        Err(error) => return ApiResponse::internal_error(error),
    };
    let status = read_sync_overview_with_client(state, &client).await;
    let Some(overview) = status.data else {
        return ApiResponse::err(status.code, status.message);
    };
    let Some(backup) = overview.backups.iter().find(|b| b.file_id == file_id) else {
        return ApiResponse::backup_invalid("恢复点已失效，请刷新备份列表");
    };
    let Some(head) = overview.remote_cloud_version.filter(|v| *v >= backup.version) else {
        return ApiResponse::backup_invalid("无法确认云端版本");
    };
    let latest = overview.backups.iter().max_by_key(|b| b.version);
    let is_latest = latest.is_some_and(|b| b.file_id == file_id);
    let version = if is_latest { head } else { backup.version };
    match read_verified_backup(state, &client, &overview, backup, version, true).await {
        Ok((_, mut preview)) => {
            preview.local_state_fingerprint = local_fp;
            preview.is_latest_backup = Some(is_latest);
            ApiResponse::ok(preview, "备份和学习进度已校验，请确认恢复方式")
        }
        Err(error) => ApiResponse::err(error.code, error.message),
    }
}

pub async fn download_official_bank(
    state: &AppState,
    item_id: String,
    file_id: String,
) -> ApiResponse<OfficialBankDownload> {
    let res = crate::features::question_bank::official_banks::download_official_bank(
        state,
        crate::features::question_bank::models::DownloadOfficialBankInput {
            item_id,
            file_id,
            expected_sha256: None,
            external_url: None,
        },
    )
    .await;
    ApiResponse {
        ok: res.ok,
        code: res.code,
        message: res.message,
        data: res.data.map(|payload| OfficialBankDownload {
            item_id: payload.item_id,
            content_sha256: payload.content_sha256,
            content: payload.content,
        }),
    }
}

pub async fn execute_restore(
    state: &AppState,
    input: ExecuteRestoreInput,
) -> ApiResponse<ExecuteRestoreResult> {
    let quick = input.mode == "latest";
    let mode = if input.mode == "overwrite" {
        if !input.confirmed_overwrite {
            return ApiResponse::validation_error("覆盖恢复需要二次确认，防止误覆盖本机现有数据");
        }
        "overwrite"
    } else if quick || input.mode == "copy" {
        "copy"
    } else {
        return ApiResponse::validation_error("未知的恢复方式");
    };

    // 并发互斥由 commands::cloud_execute_restore 顶层统一持有 state.cloud_operation，严禁在此重入加锁。
    let (pre_space, pre_download_fp) = match state
        .db
        .read({
            let need_fp = mode == "overwrite";
            move |conn| {
                let space = active_owner_space_id(conn)?;
                let fp = if need_fp {
                    compute_local_space_fingerprint_on_conn(conn, &space)?
                } else {
                    String::new()
                };
                Ok((space, fp))
            }
        })
        .await
    {
        Ok(v) => v,
        Err(e) => return ApiResponse::internal_error(e),
    };
    if mode == "overwrite" {
        if let Some(expected_fp) = input
            .expected_local_state_fingerprint
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            if expected_fp != pre_download_fp {
                return ApiResponse::err(
                    ApiCode::VersionConflict,
                    "预览后本机数据已发生变化，请重新预览确认后再覆盖恢复",
                );
            }
        }
    }

    let client = match CloudHttpClient::new() {
        Ok(client) => client,
        Err(error) => return ApiResponse::internal_error(error),
    };
    let status = read_sync_overview_with_client(state, &client).await;
    let Some(overview) = status.data else {
        return ApiResponse::err(status.code, status.message);
    };
    if overview.active_owner_space_id != pre_space {
        return ApiResponse::session_expired("恢复期间账号已切换，请重新预览");
    }
    let Some(backup) = overview.backups.iter().find(|b| b.file_id == input.file_id) else {
        return ApiResponse::backup_invalid("无法核对所选云端备份，请刷新备份列表");
    };
    let latest = overview.backups.iter().max_by_key(|item| item.version)
        .is_some_and(|item| item.file_id == input.file_id);
    if quick && (!latest || overview.has_local_data) {
        return ApiResponse::err(ApiCode::VersionConflict, "云端备份或本机数据已变更，请重新核对");
    }
    let version = if latest {
        let Some(version) = overview.remote_cloud_version else {
            return ApiResponse::backup_invalid("无法确认云端版本");
        };
        version
    } else { backup.version };
    if input.expected_effective_version.is_some_and(|v| v != version)
        || input.expected_latest_backup.is_some_and(|was_latest| was_latest != latest)
    {
        return ApiResponse::err(
            ApiCode::VersionConflict,
            "预览后云端备份或学习进度已更新，请重新预览确认后再恢复",
        );
    }
    let bundle = match verified_bundle_with_client(state, &client, &overview, backup, version).await {
        Ok(bundle) => bundle,
        Err(error) => return ApiResponse::err(error.code, error.message),
    };
    let space = overview.active_owner_space_id;
    let db_path = state.db.path().map(std::path::Path::to_path_buf);

    let mode_owned = mode.to_string();
    match state
        .db
        .write_tx(move |tx| {
            if active_owner_space_id(tx)? != space {
                return Err("恢复期间账号已切换".to_string());
            }
            let was_empty = !has_local_data(tx, &space)?;
            if quick && !was_empty {
                return Err("VERSION_CONFLICT:下载期间本机新增了数据，请先核对差异".into());
            }
            if mode_owned == "overwrite" {
                let current_fp = compute_local_space_fingerprint_on_conn(tx, &space)?;
                if current_fp != pre_download_fp {
                    return Err("VERSION_CONFLICT:下载期间本机数据已发生变化，已取消覆盖恢复，请重新预览确认".into());
                }
            }
            // 在恢复写事务持有写锁且完成本机指纹核对后再建安全快照，确保快照与被覆盖状态严格一致
            let safety_path = if mode_owned == "overwrite" {
                create_pre_restore_safety_snapshot(db_path.as_deref())?
            } else {
                None
            };
            let sync_prefs = load_cloud_preferences_on_conn(tx)?;
            let res = apply_restore_bundle_with_options_on_tx(
                tx,
                &bundle,
                &mode_owned,
                safety_path,
                sync_prefs.preferences,
            )?;
            if !bundle.learning_events.is_empty() {
                super::progress::replay_states_on_conn(tx)?;
            }
            // 导入本机副本不代表所有本机数据已同步。旧恢复点也不能冒充当前版本。
            if latest && (was_empty || mode_owned == "overwrite") {
                super::review::confirm_version(tx, &space, &bundle, version, &mode_owned, true, &[])?;
            } else if !latest && mode_owned == "overwrite" {
                delta::reset_after_rollback(tx, &space)?;
            }
            append_sync_log_on_tx(
                tx,
                "backup_restore",
                &mode_owned,
                "ok",
                &format!(
                    "恢复成功：{} 个题库、{} 道题目、{} 节课程（已通过完整性校验）",
                    res.restored_banks, res.restored_questions, res.restored_courses
                ),
            )?;
            Ok(res)
        })
        .await
    {
        Ok(res) if !latest && mode == "overwrite" =>
            ApiResponse::ok(res, "已恢复历史备份。上传已暂停，请先在云服务核对差异"),
        Ok(res) => ApiResponse::ok(res, "云端备份已安全恢复，本机校园登录态未受影响"),
        Err(e) => {
            if let Some(msg) = e.strip_prefix("VERSION_CONFLICT:") {
                ApiResponse::err(ApiCode::VersionConflict, msg.to_string())
            } else {
                ApiResponse::backup_invalid(e)
            }
        }
    }
}

/// 关闭后续上传，并明确声明要从最新云端副本移除的分类。
pub async fn clear_campus_cloud_category(
    state: &AppState,
    category: String,
) -> ApiResponse<CloudSyncResult> {
    let key = match category.as_str() {
        "schedule" => "schedule",
        "exams" => "exams",
        "tasks" => "tasks",
        "electricity_summary" => "electricitySummary",
        "library_seat_summary" => "librarySeatSummary",
        _ => return ApiResponse::validation_error("未知的校园数据分类"),
    };
    if load_session_secret(state).is_none() {
        return ApiResponse::unauthenticated("请先登录需要清理的云账号");
    }

    if let Err(e) = state
        .db
        .write_tx(move |tx| {
            let mut prefs = load_cloud_preferences_on_conn(tx)?;
            match category.as_str() {
                "schedule" => prefs.schedule = false,
                "exams" => prefs.exams = false,
                "tasks" => prefs.tasks = false,
                "electricity_summary" => prefs.electricity_summary = false,
                "library_seat_summary" => prefs.library_seat_summary = false,
                _ => {}
            }
            save_cloud_preferences_on_tx(tx, &prefs)
        })
        .await
    {
        return ApiResponse::internal_error(e);
    }

    let mut result = submit_changes(
        state,
        CloudSyncNowInput {
            lane: "full_backup".to_string(),
            ignore_sensitive_warnings: false,
        },
        false,
        Some(key),
    ).await;
    result.message = if result.ok {
        "已关闭此项同步，最新云端备份不再包含该分类".into()
    } else {
        format!("已关闭此项同步，云端清理尚未完成。{}", result.message)
    };
    result
}

async fn mark_checked(state: &AppState, key: &'static str, day: String) -> Result<(), String> {
    state.db.write_tx(move |tx| {
        tx.execute(
            "INSERT INTO app_preferences(owner_space_id,pref_key,value_json,updated_at)
             VALUES (?1,?2,?3,?4) ON CONFLICT(owner_space_id,pref_key) DO UPDATE SET
             value_json=excluded.value_json, updated_at=excluded.updated_at",
            params![active_owner_space_id(tx)?, key, json!(day).to_string(), now_iso_shanghai()],
        ).map_err(|e| e.to_string())?;
        Ok(())
    }).await
}

pub async fn run_due_cloud_syncs(state: &AppState) -> ApiResponse<AutoCloudSyncReport> {
    const NIGHT: &str = "cloud.nightly_checked";
    const LIMIT: &str = "cloud.progress_limit";
    let now = now_shanghai();
    let mut report = AutoCloudSyncReport {
        checked_at: now.to_rfc3339(),
        ..Default::default()
    };
    if load_session_secret(state).is_none() {
        return ApiResponse::ok(report, "请先登录云账号");
    }
    let today = now.format("%Y-%m-%d").to_string();
    let day = today.clone();
    let due = state.db.read(move |conn| {
        let space = active_owner_space_id(conn)?;
        let prefs = load_cloud_preferences_on_conn(conn)?;
        if !prefs.cloud_sync_enabled || (!prefs.auto_nightly_sync && !prefs.auto_progress_sync) {
            return Ok((false, false));
        }
        let meta: Option<(Option<String>, Option<String>, i64)> = conn.query_row(
            "SELECT last_full_sync_at, last_progress_sync_at, auto_sync_window_minute
             FROM sync_state WHERE owner_space_id=?1 AND cloud_version>0
             AND NOT EXISTS (SELECT 1 FROM sync_conflicts WHERE owner_space_id=?1 AND status='open')",
            [&space], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?))
        ).optional().map_err(|e| e.to_string())?;
        let Some((last_full, last_progress, minute)) = meta else { return Ok((false, false)); };
        let marked = |key| conn.query_row("SELECT EXISTS(SELECT 1 FROM app_preferences
            WHERE owner_space_id=?1 AND pref_key=?2 AND value_json=?3)",
            params![space, key, json!(day).to_string()], |r| r.get::<_, bool>(0)
        ).map_err(|e| e.to_string());
        let in_window = (minute.clamp(10, 160)..=160)
            .contains(&(now.hour() as i64 * 60 + now.minute() as i64));
        let ordinary = prefs.auto_nightly_sync && in_window
            && !last_full.is_some_and(|s| s.starts_with(&day)) && !marked(NIGHT)?;
        let progress = if prefs.auto_progress_sync && prefs.question_bank
            && last_progress.as_deref().and_then(|s| chrono::DateTime::parse_from_rfc3339(s).ok())
                .is_none_or(|last| now.signed_duration_since(last).num_minutes() >= 10)
            && !marked(LIMIT)? {
            let has_pending_commit: bool = conn.query_row(
                "SELECT EXISTS(SELECT 1 FROM sync_outbox WHERE owner_space_id=?1 AND lane='full_backup'
                 AND entity_type='snapshot' AND status IN ('pending','failed','sending'))",
                [&space], |r| r.get(0)
            ).map_err(|e| e.to_string())?;
            let saved_index = delta::load(conn, &space)?;
            let mut stmt = conn.prepare(
                "SELECT bank_id, question_id, event_type FROM qb_learning_events
                 WHERE owner_space_id=?1 AND synced_batch_id IS NULL"
            ).map_err(|e| e.to_string())?;
            let mut eligible = false;
            for row in stmt.query_map([&space], |r| Ok((
                r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, String>(2)?,
            ))).map_err(|e| e.to_string())? {
                let (bid, qid, et) = row.map_err(|e| e.to_string())?;
                if has_pending_commit || saved_index.as_ref()
                    .is_some_and(|idx| delta::event_has_synced_question(idx, &bid, &qid, &et)) {
                    eligible = true;
                    break;
                }
            }
            eligible
        } else { false };
        Ok((ordinary, progress))
    }).await;
    let (ordinary, progress) = match due {
        Ok(v) => v,
        Err(err) => return ApiResponse::internal_error(err),
    };
    for (lane, should_run) in [("full_backup", ordinary), ("progress_events", progress)] {
        if !should_run || report.full_executed || report.retry_after_seconds > 0 { continue; }
        let is_progress = lane == "progress_events";
        let result = submit_changes(state, CloudSyncNowInput {
            lane: lane.to_string(), ignore_sensitive_warnings: is_progress,
        }, true, None).await;
        let exhausted = result.code == ApiCode::QuotaExceeded;
        if exhausted || (!is_progress && (result.ok || result.code == ApiCode::ValidationError)) {
            if let Err(error) = mark_checked(state, if is_progress { LIMIT } else { NIGHT }, today.clone()).await {
                return ApiResponse::internal_error(error);
            }
        }
        if result.ok && result.data.as_ref().is_some_and(|v| !v.skipped) {
            report.full_executed = !is_progress;
            report.progress_executed = is_progress;
            report.messages.push(result.message);
        } else {
            if !result.ok && !exhausted {
                report.retry_after_seconds = 600;
            }
            report.skipped_reasons.push(result.message);
        }
    }
    let message = if report.full_executed || report.progress_executed {
        "已完成到期云端同步"
    } else {
        "当前没有到期的云端同步"
    };
    ApiResponse::ok(report, message)
}

pub async fn get_mcp_grants(state: &AppState) -> ApiResponse<McpGrantView> {
    let Some(secret) = load_session_secret(state) else {
        return ApiResponse::unauthenticated("请先登录云账号以管理 AI MCP 授权");
    };
    let cfg = match state.db.read(|conn| Ok(load_runtime_config_on_conn(conn))).await {
        Ok(c) => c,
        Err(e) => return ApiResponse::internal_error(e),
    };
    let client = match CloudHttpClient::new() {
        Ok(c) => c,
        Err(e) => return ApiResponse::internal_error(e),
    };

    match client
        .call_core_api(&cfg, Method::GET, "/mcp/grants", Some(&secret), None)
        .await
    {
        Ok(v) => match serde_json::from_value::<McpGrantView>(v) {
            Ok(g) => ApiResponse::ok(g, "已获取 MCP 授权状态"),
            Err(e) => ApiResponse::internal_error(format!("解析 MCP 授权结构失败：{}", e)),
        },
        Err(err) => ApiResponse::err(err.code, err.message),
    }
}

pub async fn update_mcp_grants(
    state: &AppState,
    input: UpdateMcpGrantInput,
) -> ApiResponse<McpGrantView> {
    let Some(secret) = load_session_secret(state) else {
        return ApiResponse::unauthenticated("请先登录云账号以更新 MCP 授权");
    };
    let cfg = match state.db.read(|conn| Ok(load_runtime_config_on_conn(conn))).await {
        Ok(c) => c,
        Err(e) => return ApiResponse::internal_error(e),
    };
    let client = match CloudHttpClient::new() {
        Ok(c) => c,
        Err(e) => return ApiResponse::internal_error(e),
    };
    let mut payload = serde_json::Map::new();
    if let Some(v) = input.allow_study {
        payload.insert("allowStudy".to_string(), Value::Bool(v));
    }
    if let Some(v) = input.allow_schedule {
        payload.insert("allowSchedule".to_string(), Value::Bool(v));
    }
    if let Some(v) = input.allow_exams {
        payload.insert("allowExams".to_string(), Value::Bool(v));
    }
    if let Some(v) = input.allow_tasks {
        payload.insert("allowTasks".to_string(), Value::Bool(v));
    }
    if let Some(v) = input.allow_countdowns {
        payload.insert("allowCountdowns".to_string(), Value::Bool(v));
    }
    if let Some(v) = input.revoke_all_tokens_now {
        payload.insert("revokeAllTokensNow".to_string(), Value::Bool(v));
    }
    let body = Value::Object(payload);

    match client
        .call_core_api(&cfg, Method::PUT, "/mcp/grants", Some(&secret), Some(&body))
        .await
    {
        Ok(v) => match serde_json::from_value::<McpGrantView>(v) {
            Ok(g) => ApiResponse::ok(
                g,
                if input.revoke_all_tokens_now.unwrap_or(false) {
                    "已立即撤销全部 AI 客户端访问令牌"
                } else {
                    "已更新 MCP 工具访问权限"
                },
            ),
            Err(e) => ApiResponse::internal_error(format!("解析 MCP 授权结构失败：{}", e)),
        },
        Err(err) => ApiResponse::err(err.code, err.message),
    }
}

pub async fn delete_cloud_account(state: &AppState) -> ApiResponse<CloudStatusOverview> {
    let Some(secret) = load_session_secret(state) else {
        return ApiResponse::unauthenticated("请先登录云账号");
    };
    let cfg = match state.db.read(|conn| Ok(load_runtime_config_on_conn(conn))).await {
        Ok(c) => c,
        Err(e) => return ApiResponse::internal_error(e),
    };
    let client = match CloudHttpClient::new() {
        Ok(c) => c,
        Err(e) => return ApiResponse::internal_error(e),
    };
    if let Err(err) = client
        .call_core_api(&cfg, Method::DELETE, "/account/me", Some(&secret), None)
        .await
    {
        return ApiResponse::err(err.code, err.message);
    }
    let mut resp = logout(state).await;
    resp.message = "已注销云账号，撤销全部会话与 MCP 授权，并清理云端私人数据".to_string();
    resp
}
