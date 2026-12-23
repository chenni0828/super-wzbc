use crate::features::cloud::client::{CloudHttpClient, CoreApiError};
use crate::features::cloud::models::{
    BackupPointView, CloudAnnouncementView, CloudLoginInput, CloudQuotaView,
    CloudRecoveryResetInput, CloudRegisterInput, CloudRegisterResult, CloudRuntimeConfig,
    CloudSessionView, CloudStatusOverview, CloudSyncNowInput, CloudSyncResult, ExecuteRestoreInput,
    ExecuteRestoreResult, McpGrantView, OfficialBankView, ResolveConflictInput, RestorePreview,
    SensitiveScanFinding, SyncConflictView, UpdateMcpGrantInput,
};
use crate::features::cloud::packager::{
    apply_restore_bundle_on_tx, assert_no_forbidden_payload_fields,
    build_full_whitelist_bundle_on_conn, build_mcp_snapshot_on_conn,
    create_pre_restore_safety_snapshot, decode_and_verify_backup, pack_gzip_payload,
    scan_free_text_sensitive_findings,
};
use crate::features::sync_center::repository::{
    append_sync_log_on_tx, load_cloud_preferences_on_conn, save_cloud_preferences_on_tx,
};
use crate::shared::db::{
    active_owner_space_id, ensure_sync_state_row, local_device_id, switch_owner_space_on_tx,
    DEFAULT_OWNER_SPACE_ID,
};
use crate::shared::school::active_school_manifest;
use crate::shared::storage::AppState;
use crate::shared::time::now_iso_shanghai;
use crate::shared::vault::StoredCookie;
use crate::shared::{ApiCode, ApiResponse};
use reqwest::Method;
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};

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

fn has_unclaimed_local_data_on_conn(conn: &Connection, active_space: &str) -> bool {
    if active_space == DEFAULT_OWNER_SPACE_ID {
        return false;
    }
    let count: i64 = conn
        .query_row(
            "SELECT
                (SELECT COUNT(*) FROM qb_banks WHERE owner_space_id = 'local' AND deleted_at IS NULL)
              + (SELECT COUNT(*) FROM countdown_items WHERE owner_space_id = 'local' AND deleted_at IS NULL)
              + (SELECT COUNT(*) FROM schedule_courses WHERE owner_space_id = 'local' AND deleted_at IS NULL)",
            [],
            |r| r.get(0),
        )
        .unwrap_or(0);
    count > 0
}

pub async fn get_status(state: &AppState, refresh_remote: bool) -> ApiResponse<CloudStatusOverview> {
    let base = match state
        .db
        .read(|conn| {
            let cfg = load_runtime_config_on_conn(conn);
            let space = active_owner_space_id(conn)?;
            let device_id = local_device_id(conn)?;
            let session = load_local_session_on_conn(conn)?;
            let has_unclaimed = has_unclaimed_local_data_on_conn(conn, &space);
            let local_version: i64 = conn
                .query_row(
                    "SELECT cloud_version FROM sync_state WHERE owner_space_id = ?1",
                    [&space],
                    |r| r.get(0),
                )
                .unwrap_or(0);
            let pending_outbox: i64 = conn
                .query_row(
                    "SELECT COUNT(*) FROM sync_outbox WHERE owner_space_id = ?1 AND status IN ('pending', 'failed')",
                    [&space],
                    |r| r.get(0),
                )
                .unwrap_or(0);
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
                local_cloud_version: local_version.max(0) as u64,
                remote_cloud_version: None,
                quota: None,
                backups: Vec::new(),
                announcements: Vec::new(),
                official_banks: Vec::new(),
                pending_outbox_count: pending_outbox.max(0) as usize,
                open_conflict_count: open_conflicts.max(0) as usize,
            })
        })
        .await
    {
        Ok(v) => v,
        Err(e) => return ApiResponse::internal_error(e),
    };

    let mut overview = base;
    if refresh_remote && overview.configured {
        if let (Some(_session), Some(secret)) = (&overview.session, load_session_secret(state)) {
            if let Ok(client) = CloudHttpClient::new() {
                let school_id = &active_school_manifest().school_id;
                let path = format!("/sync/head?schoolId={}", school_id);
                if let Ok(head_data) = client
                    .call_core_api(&overview.runtime_config, Method::GET, &path, Some(&secret), None)
                    .await
                {
                    hydrate_overview_from_head(&mut overview, &head_data);
                }
            }
        }
    }

    ApiResponse::ok(overview, "已获取云服务状态")
}

fn hydrate_overview_from_head(overview: &mut CloudStatusOverview, data: &Value) {
    if let Some(head) = data.get("head").filter(|v| v.is_object()) {
        overview.remote_cloud_version = head["headVersion"].as_u64();
        if let Some(arr) = head["backupRefs"].as_array() {
            overview.backups = arr
                .iter()
                .filter_map(|b| {
                    Some(BackupPointView {
                        backup_id: b["backupId"].as_str()?.to_string(),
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
    } else {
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

    if let Some(anns) = data["announcements"].as_array() {
        overview.announcements = anns
            .iter()
            .filter_map(|a| {
                Some(CloudAnnouncementView {
                    item_id: a["itemId"].as_str()?.to_string(),
                    title: a["title"].as_str()?.to_string(),
                    summary: a["summary"].as_str().unwrap_or("").to_string(),
                    updated_at: a["updatedAt"].as_str().unwrap_or("").to_string(),
                })
            })
            .collect();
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
                recovery_code: data["recoveryCode"].as_str().unwrap_or_default().to_string(),
            },
            "注册成功，请务必复制并保存一次性恢复码",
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
        .appwrite_email_login(&cfg, &input.email, &input.password)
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

    if let Err(e) = save_session_secret(state, &session.session_secret) {
        return ApiResponse::internal_error(e);
    }

    let profile = &head_data["profile"];
    let user_id = profile["userId"]
        .as_str()
        .filter(|s| !s.is_empty())
        .unwrap_or(&session.user_id)
        .to_string();
    let email = profile["email"]
        .as_str()
        .unwrap_or(input.email.trim())
        .to_string();
    let display_name = profile["displayName"].as_str().map(ToString::to_string);
    let resolved_school = profile["schoolId"]
        .as_str()
        .unwrap_or(&school_id)
        .to_string();
    let role = if profile["isAdmin"].as_bool().unwrap_or(false) {
        "admin".to_string()
    } else {
        "user".to_string()
    };
    let owner_space_id = format!("user:{}", user_id);

    if let Err(e) = state
        .db
        .write_tx(move |tx| {
            let now = now_iso_shanghai();
            tx.execute(
                "INSERT INTO cloud_sessions (
                     id, user_id, email, display_name, school_id, owner_space_id, role,
                     mfa_enabled, last_verified_at, updated_at
                 ) VALUES (1, ?1, ?2, ?3, ?4, ?5, ?6, 0, ?7, ?7)
                 ON CONFLICT(id) DO UPDATE SET
                     user_id = excluded.user_id,
                     email = excluded.email,
                     display_name = excluded.display_name,
                     school_id = excluded.school_id,
                     owner_space_id = excluded.owner_space_id,
                     role = excluded.role,
                     last_verified_at = excluded.last_verified_at,
                     updated_at = excluded.updated_at",
                params![
                    user_id,
                    email,
                    display_name,
                    resolved_school,
                    owner_space_id,
                    role,
                    now
                ],
            )
            .map_err(|e| format!("保存云账号会话失败：{}", e))?;
            switch_owner_space_on_tx(tx, &owner_space_id)?;
            append_sync_log_on_tx(tx, "cloud_sync", "cloud_auth", "ok", "云账号登录成功，已切换至独立数据空间")?;
            Ok(())
        })
        .await
    {
        return ApiResponse::internal_error(e);
    }

    let mut status_resp = get_status(state, false).await;
    if let Some(ref mut overview) = status_resp.data {
        hydrate_overview_from_head(overview, &head_data);
    }
    status_resp.message = "云账号登录成功".to_string();
    status_resp
}

pub async fn recover_password(
    state: &AppState,
    input: CloudRecoveryResetInput,
) -> ApiResponse<Value> {
    let cfg = match state.db.read(|conn| Ok(load_runtime_config_on_conn(conn))).await {
        Ok(c) => c,
        Err(e) => return ApiResponse::internal_error(e),
    };
    let client = match CloudHttpClient::new() {
        Ok(c) => c,
        Err(e) => return ApiResponse::internal_error(e),
    };
    let body = json!({
        "email": input.email.trim(),
        "recoveryCode": input.recovery_code.trim(),
        "newPassword": input.new_password,
    });
    match client
        .call_core_api(&cfg, Method::POST, "/auth/recover-password", None, Some(&body))
        .await
    {
        Ok(data) => ApiResponse::ok(data, "密码已重置，请保存新的恢复码并重新登录"),
        Err(err) => ApiResponse::err(err.code, err.message),
    }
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
            let tables = [
                "qb_banks",
                "qb_questions",
                "qb_bank_exam_links",
                "qb_learning_events",
                "qb_question_states",
                "qb_exam_sessions",
                "countdown_items",
                "schedule_terms",
                "schedule_courses",
                "schedule_unscheduled_courses",
                "schedule_hidden_courses",
                "exam_terms",
                "exam_items",
                "task_sync_meta",
                "task_items",
                "task_ignored_tasks",
                "task_ignored_courses",
                "campus_snapshots",
            ];
            for table in tables {
                let sql = format!(
                    "UPDATE OR IGNORE {} SET owner_space_id = ?1 WHERE owner_space_id = 'local'",
                    table
                );
                tx.execute(&sql, [&space])
                    .map_err(|e| format!("迁移本机数据表 {} 失败：{}", table, e))?;
            }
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

pub async fn sync_now(
    state: &AppState,
    input: CloudSyncNowInput,
) -> ApiResponse<CloudSyncResult> {
    let lane = if input.lane == "progress_events" {
        "progress_events"
    } else {
        "full_backup"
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
                let sync_meta: (i64, Option<String>) = conn
                    .query_row(
                        "SELECT cloud_version, last_payload_hash FROM sync_state WHERE owner_space_id = ?1",
                        [&space],
                        |r| Ok((r.get(0)?, r.get(1)?)),
                    )
                    .unwrap_or((0, None));

                if lane == "progress_events" {
                    let mut stmt = conn
                        .prepare(
                            "SELECT event_id, device_id, bank_id, question_id, event_type,
                                    target_event_id, source_mode, rating, result, bool_value, occurred_at
                             FROM qb_learning_events
                             WHERE owner_space_id = ?1 AND synced_batch_id IS NULL
                             ORDER BY occurred_at ASC, event_id ASC LIMIT 500",
                        )
                        .map_err(|e| e.to_string())?;
                    let mut events = Vec::new();
                    let mut event_ids = Vec::new();
                    for r in stmt
                        .query_map([&space], |r| {
                            let id = r.get::<_, String>(0)?;
                            Ok((
                                id.clone(),
                                json!({
                                    "eventId": id,
                                    "deviceId": r.get::<_, String>(1)?,
                                    "bankId": r.get::<_, String>(2)?,
                                    "questionId": r.get::<_, String>(3)?,
                                    "eventType": r.get::<_, String>(4)?,
                                    "targetEventId": r.get::<_, Option<String>>(5)?,
                                    "sourceMode": r.get::<_, Option<String>>(6)?,
                                    "rating": r.get::<_, Option<i64>>(7)?,
                                    "result": r.get::<_, Option<String>>(8)?,
                                    "boolValue": r.get::<_, Option<i64>>(9)?.map(|v| v != 0),
                                    "occurredAt": r.get::<_, String>(10)?,
                                }),
                            ))
                        })
                        .map_err(|e| e.to_string())?
                    {
                        let (eid, val) = r.map_err(|e| e.to_string())?;
                        event_ids.push(eid);
                        events.push(val);
                    }
                    let payload = json!({
                        "kind": "progress_events",
                        "schemaVersion": 1,
                        "schoolId": active_school_manifest().school_id,
                        "deviceId": device_id,
                        "events": events,
                    });
                    assert_no_forbidden_payload_fields(&payload, "$progress")?;
                    let mcp_snap = build_mcp_snapshot_on_conn(conn, &prefs)?;
                    Ok((
                        cfg,
                        session,
                        space,
                        device_id,
                        sync_meta.0.max(0) as u64,
                        sync_meta.1,
                        payload,
                        Some(mcp_snap),
                        Vec::<SensitiveScanFinding>::new(),
                        event_ids,
                    ))
                } else {
                    let bundle = build_full_whitelist_bundle_on_conn(conn, &prefs)?;
                    let findings = scan_free_text_sensitive_findings(&bundle);
                    let payload = serde_json::to_value(&bundle).map_err(|e| e.to_string())?;
                    let mcp_snap = build_mcp_snapshot_on_conn(conn, &prefs)?;
                    Ok((
                        cfg,
                        session,
                        space,
                        device_id,
                        sync_meta.0.max(0) as u64,
                        sync_meta.1,
                        payload,
                        Some(mcp_snap),
                        findings,
                        Vec::<String>::new(),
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
        local_version,
        last_payload_hash,
        payload_val,
        mcp_snap,
        findings,
        event_ids,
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

    if lane == "progress_events" && event_ids.is_empty() {
        return ApiResponse::ok(
            CloudSyncResult {
                lane: lane.to_string(),
                skipped: true,
                head_version: local_version,
                content_sha256: last_payload_hash.unwrap_or_default(),
                byte_length: 0,
                sensitive_warnings: Vec::new(),
                synced_at: now_iso_shanghai(),
            },
            "暂无新的学习记录需要上传（未消耗额度）",
        );
    }

    if lane == "full_backup" && !input.ignore_sensitive_warnings && !findings.is_empty() {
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
                head_version: local_version,
                content_sha256: String::new(),
                byte_length: 0,
                sensitive_warnings: findings,
                synced_at: now_iso_shanghai(),
            }),
        };
    }

    let (gzip_b64, content_sha256, byte_length, content_fingerprint) =
        match pack_gzip_payload(&payload_val) {
            Ok(v) => v,
            Err(e) => return ApiResponse::validation_error(e),
        };

    // 相同内容指纹本地短路：相同课表/题库连续刷新十次零新增上传、零 Appwrite 请求
    if lane == "full_backup" && last_payload_hash.as_deref() == Some(content_fingerprint.as_str()) {
        return ApiResponse::ok(
            CloudSyncResult {
                lane: lane.to_string(),
                skipped: true,
                head_version: local_version,
                content_sha256: content_fingerprint,
                byte_length: 0,
                sensitive_warnings: Vec::new(),
                synced_at: now_iso_shanghai(),
            },
            "业务数据与上次同步完全一致，已跳过上传（未消耗个人额度）",
        );
    }

    let batch_id = format!("b_{}_{}", lane, &content_sha256[..16]);
    let client = match CloudHttpClient::new() {
        Ok(c) => c,
        Err(e) => return ApiResponse::internal_error(e),
    };

    // 落盘一条待传队列记录（崩溃或弱网时可按原 batchId 幂等重试）
    let outbox_space = space.clone();
    let outbox_batch = batch_id.clone();
    let outbox_lane = if lane == "progress_events" {
        "learning_progress"
    } else {
        "full_backup"
    };
    let _ = state
        .db
        .write_tx(move |tx| {
            let now = now_iso_shanghai();
            tx.execute(
                "INSERT OR REPLACE INTO sync_outbox (
                     op_id, owner_space_id, lane, entity_type, entity_id, op_type,
                     base_revision, payload_json, status, batch_id, retry_count, created_at, updated_at
                 ) VALUES (?1, ?2, ?3, 'snapshot', ?1, 'commit', ?4, '{}', 'sending', ?1, 0, ?5, ?5)",
                params![outbox_batch, outbox_space, outbox_lane, local_version as i64, now],
            )
            .map_err(|e| e.to_string())?;
            Ok(())
        })
        .await;

    let mut commit_req = json!({
        "batchId": batch_id,
        "deviceId": device_id,
        "schoolId": session.school_id,
        "kind": lane,
        "baseVersion": local_version,
        "contentSha256": content_sha256,
        "byteLength": byte_length,
        "chunkRefs": [],
        "payloadGzipBase64": gzip_b64,
    });
    if let Some(snap) = mcp_snap {
        commit_req["mcpSnapshot"] = snap;
    }

    match client
        .call_core_api(&cfg, Method::POST, "/sync/commit", Some(&secret), Some(&commit_req))
        .await
    {
        Ok(receipt) => {
            let next_version = receipt["headVersion"].as_u64().unwrap_or(local_version + 1);
            let skipped = receipt["skipped"].as_bool().unwrap_or(false);
            let now_iso = now_iso_shanghai();
            let fp_store = content_fingerprint.clone();
            let space_store = space.clone();
            let batch_store = batch_id.clone();
            let lane_store = lane.to_string();
            let event_ids_store = event_ids.clone();

            let _ = state
                .db
                .write_tx(move |tx| {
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
                        for eid in &event_ids_store {
                            let _ = tx.execute(
                                "UPDATE qb_learning_events SET synced_batch_id = ?1 WHERE event_id = ?2",
                                params![&batch_store, eid],
                            );
                        }
                    }
                    tx.execute("DELETE FROM sync_outbox WHERE batch_id = ?1", [&batch_store])
                        .map_err(|e| e.to_string())?;
                    append_sync_log_on_tx(
                        tx,
                        "cloud_sync",
                        &lane_store,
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
                .await;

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
                    "云端同步成功"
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
                            .unwrap_or(local_version + 1);
                        let remote_file = err_data
                            .as_ref()
                            .and_then(|d| d["manifestFileId"].as_str())
                            .unwrap_or("");
                        let cid = format!("conf_{}_{}", server_v, &batch_fail[..12]);
                        let _ = tx.execute(
                            "INSERT OR IGNORE INTO sync_conflicts (
                                 conflict_id, owner_space_id, entity_type, entity_id, field_name,
                                 base_json, local_json, remote_json, status, created_at
                             ) VALUES (?1, ?2, 'cloud_snapshot', ?3, 'head_version', ?4, ?5, ?6, 'open', ?7)",
                            params![
                                cid,
                                &space_fail,
                                &lane_fail,
                                json!({ "baseVersion": local_version }).to_string(),
                                json!({ "localVersion": local_version, "batchId": batch_fail }).to_string(),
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

    let conflict_info = match state
        .db
        .read({
            let cid = input.conflict_id.clone();
            move |conn| {
                conn.query_row(
                    "SELECT owner_space_id, remote_json FROM sync_conflicts WHERE conflict_id = ?1",
                    [&cid],
                    |r| Ok((r.get::<_, String>(0)?, r.get::<_, Option<String>>(1)?)),
                )
                .optional()
                .map_err(|e| e.to_string())
            }
        })
        .await
    {
        Ok(Some(v)) => v,
        Ok(None) => return ApiResponse::validation_error("未找到对应的冲突记录"),
        Err(e) => return ApiResponse::internal_error(e),
    };

    let (space, remote_json_opt) = conflict_info;
    let remote_val = remote_json_opt
        .as_deref()
        .and_then(|s| serde_json::from_str::<Value>(s).ok())
        .unwrap_or(Value::Null);
    let server_version = remote_val["serverVersion"].as_u64();
    let remote_file_id = remote_val["manifestFileId"]
        .as_str()
        .filter(|s| !s.is_empty())
        .map(ToString::to_string);

    // 若选择采用云端或保留双份，且存在云端快照文件，先按对应模式拉取恢复
    if matches!(input.resolution.as_str(), "keep_remote" | "keep_both") {
        if let Some(fid) = remote_file_id {
            let mode = if input.resolution == "keep_remote" {
                "overwrite"
            } else {
                "copy"
            };
            let restore_res = execute_restore(
                state,
                ExecuteRestoreInput {
                    file_id: fid,
                    mode: mode.to_string(),
                    confirmed_overwrite: mode == "overwrite",
                },
            )
            .await;
            if !restore_res.ok {
                return ApiResponse::err(restore_res.code, restore_res.message);
            }
        }
    }

    if let Err(e) = state
        .db
        .write_tx(move |tx| {
            let now = now_iso_shanghai();
            tx.execute(
                "UPDATE sync_conflicts
                 SET status = 'resolved', resolution = ?1, resolved_at = ?2
                 WHERE conflict_id = ?3",
                params![input.resolution, &now, input.conflict_id],
            )
            .map_err(|e| format!("更新冲突状态失败：{}", e))?;
            if let Some(sv) = server_version {
                ensure_sync_state_row(tx, &space)?;
                tx.execute(
                    "UPDATE sync_state SET cloud_version = ?1, updated_at = ?2 WHERE owner_space_id = ?3",
                    params![sv as i64, &now, &space],
                )
                .map_err(|e| e.to_string())?;
            }
            append_sync_log_on_tx(
                tx,
                "cloud_sync",
                "conflict_resolve",
                "ok",
                &format!("已解决冲突（策略：{}）", input.resolution),
            )?;
            Ok(())
        })
        .await
    {
        return ApiResponse::internal_error(e);
    }

    let mut resp = list_conflicts(state).await;
    resp.message = "已处理该同步冲突".to_string();
    resp
}

async fn download_backup_payload(
    state: &AppState,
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
    let client = CloudHttpClient::new().map_err(CoreApiError::internal)?;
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

pub async fn preview_restore(state: &AppState, file_id: String) -> ApiResponse<RestorePreview> {
    let (b64, sha) = match download_backup_payload(state, &file_id).await {
        Ok(v) => v,
        Err(err) => return ApiResponse::err(err.code, err.message),
    };
    match decode_and_verify_backup(&file_id, &b64, sha.as_deref()) {
        Ok((_bundle, preview)) => ApiResponse::ok(preview, "备份完整性校验通过，请确认恢复方式"),
        Err(e) => ApiResponse::backup_invalid(e),
    }
}

pub async fn execute_restore(
    state: &AppState,
    input: ExecuteRestoreInput,
) -> ApiResponse<ExecuteRestoreResult> {
    let mode = if input.mode == "overwrite" {
        if !input.confirmed_overwrite {
            return ApiResponse::validation_error("覆盖恢复需要二次确认，防止误覆盖本机现有数据");
        }
        "overwrite"
    } else {
        "copy"
    };

    let (b64, sha) = match download_backup_payload(state, &input.file_id).await {
        Ok(v) => v,
        Err(err) => return ApiResponse::err(err.code, err.message),
    };

    let (bundle, preview) = match decode_and_verify_backup(&input.file_id, &b64, sha.as_deref()) {
        Ok(v) => v,
        Err(e) => return ApiResponse::backup_invalid(e),
    };

    if !preview.school_matches {
        return ApiResponse::school_mismatch(format!(
            "备份归属学校（{}）与当前应用（{}）不一致，已阻止恢复",
            preview.school_id,
            active_school_manifest().school_id
        ));
    }

    let safety_path = match create_pre_restore_safety_snapshot(state.db.path()) {
        Ok(p) => p,
        Err(e) => return ApiResponse::internal_error(e),
    };

    let mode_owned = mode.to_string();
    match state
        .db
        .write_tx(move |tx| {
            let res = apply_restore_bundle_on_tx(tx, &bundle, &mode_owned, safety_path)?;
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
        Ok(res) => ApiResponse::ok(res, "云端备份已安全恢复，本机校园登录态未受影响"),
        Err(e) => ApiResponse::backup_invalid(e),
    }
}

/// 关闭某类校园数据的云端备份并触发一次无该类别的洁净快照覆盖，清除云端历史校园副本。
pub async fn clear_campus_cloud_category(
    state: &AppState,
    category: String,
) -> ApiResponse<CloudSyncResult> {
    let valid = matches!(
        category.as_str(),
        "schedule" | "exams" | "tasks" | "electricity_summary" | "library_seat_summary"
    );
    if !valid {
        return ApiResponse::validation_error("未知的校园数据分类");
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
            save_cloud_preferences_on_tx(tx, &prefs)?;
            // 清除上次指纹，确保下次同步会推送移除该类别后的洁净快照
            let space = active_owner_space_id(tx)?;
            tx.execute(
                "UPDATE sync_state SET last_payload_hash = NULL WHERE owner_space_id = ?1",
                [&space],
            )
            .map_err(|e| e.to_string())?;
            Ok(())
        })
        .await
    {
        return ApiResponse::internal_error(e);
    }

    if load_session_secret(state).is_some() {
        sync_now(
            state,
            CloudSyncNowInput {
                lane: "full_backup".to_string(),
                ignore_sensitive_warnings: true,
            },
        )
        .await
    } else {
        ApiResponse::ok(
            CloudSyncResult {
                lane: "full_backup".to_string(),
                skipped: true,
                head_version: 0,
                content_sha256: String::new(),
                byte_length: 0,
                sensitive_warnings: Vec::new(),
                synced_at: now_iso_shanghai(),
            },
            "已关闭该项校园数据同步（登录后同步时将一并清理云端副本）",
        )
    }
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
