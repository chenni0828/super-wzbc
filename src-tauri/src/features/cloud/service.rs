use crate::features::cloud::client::{CloudHttpClient, CoreApiError};
use crate::features::cloud::models::{
    BackupPointView, CloudAnnouncementView, CloudLoginInput, CloudQuotaView,
    AutoCloudSyncReport, CloudRegisterInput, CloudRegisterResult, CloudRuntimeConfig,
    CloudSessionView, CloudStatusOverview, CloudSyncNowInput, CloudSyncResult, ExecuteRestoreInput,
    ExecuteRestoreResult, McpGrantView, OfficialBankView, ResolveConflictInput, RestorePreview,
    OfficialBankDownload, SensitiveScanFinding, SyncConflictView, UpdateMcpGrantInput,
};
use crate::features::cloud::packager::{
    apply_restore_bundle_on_tx, assert_no_forbidden_payload_fields,
    build_full_whitelist_bundle_on_conn, build_mcp_snapshot_on_conn,
    create_pre_restore_safety_snapshot, decode_and_verify_backup, pack_gzip_payload_with_limit,
    scan_free_text_sensitive_findings,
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
use base64::Engine;
use flate2::read::GzDecoder;
use std::io::Read;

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
              + (SELECT COUNT(*) FROM schedule_courses WHERE owner_space_id = 'local' AND deleted_at IS NULL)
              + (SELECT COUNT(*) FROM schedule_unscheduled_courses WHERE owner_space_id = 'local')
              + (SELECT COUNT(*) FROM exam_items WHERE owner_space_id = 'local')
              + (SELECT COUNT(*) FROM task_items WHERE owner_space_id = 'local')",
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
            let client = match CloudHttpClient::new() {
                Ok(client) => client,
                Err(error) => return ApiResponse::internal_error(error),
            };
            let school_id = &active_school_manifest().school_id;
            let path = format!("/sync/head?schoolId={}", school_id);
            match client.call_core_api(&overview.runtime_config, Method::GET, &path, Some(&secret), None).await {
                Ok(head_data) => hydrate_overview_from_head(&mut overview, &head_data),
                Err(error) => return ApiResponse::err(error.code, error.message),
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
    drop(versions);

    let mut status_resp = get_status(state, false).await;
    if let Some(ref mut overview) = status_resp.data {
        hydrate_overview_from_head(overview, &head_data);
    }
    status_resp.message = "云账号登录成功".to_string();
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

pub async fn sync_now(
    state: &AppState,
    input: CloudSyncNowInput,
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
                    Ok((
                        cfg,
                        session,
                        space,
                        device_id,
                        sync_meta.0.max(0) as u64,
                        sync_meta.1,
                        payload,
                        None,
                        Vec::<SensitiveScanFinding>::new(),
                        event_ids,
                        prefs,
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
        local_version,
        last_payload_hash,
        payload_val,
        mcp_snap,
        findings,
        event_ids,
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
    if !prefs.cloud_sync_enabled {
        return ApiResponse::validation_error("请先在“自动获取与同步”中开启云端同步总开关");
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
    if head_data["profile"]["userId"].as_str() != Some(session.user_id.as_str()) {
        return ApiResponse::session_expired("云端会话与本机账号不匹配，请重新登录");
    }
    let max_chunk_bytes = head_data["quota"]["maxChunkBytes"]
        .as_u64()
        .map(|value| value as usize)
        .unwrap_or(crate::features::cloud::packager::MAX_SYNC_CHUNK_BYTES)
        .clamp(65_536, crate::features::cloud::packager::MAX_SYNC_CHUNK_BYTES);
    let remote_head_version = head_data["head"]["headVersion"]
        .as_u64()
        .unwrap_or(0);
    let mut effective_version = local_version;
    let mut payload_val = payload_val;
    let mut mcp_snap = mcp_snap;
    let mut findings = findings;
    if prefs.question_bank && remote_head_version > effective_version {
        effective_version = match pull_remote_progress(
            state,
            &client,
            &cfg,
            &secret,
            &session.school_id,
            &space,
            effective_version,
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
                    let findings = scan_free_text_sensitive_findings(&bundle);
                    let payload = serde_json::to_value(&bundle).map_err(|e| e.to_string())?;
                    let mcp = build_mcp_snapshot_on_conn(conn, &rebuild_prefs)?;
                    Ok((payload, Some(mcp), findings))
                })
                .await;
            match rebuilt {
                Ok((payload, mcp, next_findings)) => {
                    payload_val = payload;
                    mcp_snap = mcp;
                    findings = next_findings;
                }
                Err(err) => return ApiResponse::internal_error(err),
            }
        }
    }

    if lane == "progress_events" && event_ids.is_empty() {
        if remote_head_version > effective_version {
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
                head_version: effective_version,
                content_sha256: String::new(),
                byte_length: 0,
                sensitive_warnings: findings,
                synced_at: now_iso_shanghai(),
            }),
        };
    }

    let (gzip_b64, content_sha256, byte_length, content_fingerprint) =
        match pack_gzip_payload_with_limit(&payload_val, max_chunk_bytes) {
            Ok(v) => v,
            Err(e) => return ApiResponse::validation_error(e),
        };

    // 相同内容指纹本地短路：相同课表/题库连续刷新十次零新增上传、零 Appwrite 请求
    if lane == "full_backup"
        && effective_version == remote_head_version
        && last_payload_hash.as_deref() == Some(content_fingerprint.as_str())
    {
        return ApiResponse::ok(
            CloudSyncResult {
                lane: lane.to_string(),
                skipped: true,
                head_version: effective_version,
                content_sha256: content_fingerprint,
                byte_length: 0,
                sensitive_warnings: Vec::new(),
                synced_at: now_iso_shanghai(),
            },
            "业务数据与上次同步完全一致，已跳过上传（未消耗个人额度）",
        );
    }

    let batch_id = format!(
        "b_{}_{}_{}",
        lane,
        effective_version,
        &content_sha256[..12]
    );

    // 落盘一条待传队列记录（崩溃或弱网时可按原 batchId 幂等重试）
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
                "INSERT OR REPLACE INTO sync_outbox (
                     op_id, owner_space_id, lane, entity_type, entity_id, op_type,
                     base_revision, payload_json, status, batch_id, retry_count, created_at, updated_at
                 ) VALUES (?1, ?2, ?3, 'snapshot', ?1, 'commit', ?4, '{}', 'sending', ?1, 0, ?5, ?5)",
                params![outbox_batch, outbox_space, outbox_lane, effective_version as i64, now],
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
        "kind": lane,
        "baseVersion": effective_version,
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
            let next_version = receipt["headVersion"].as_u64().unwrap_or(effective_version + 1);
            let skipped = receipt["skipped"].as_bool().unwrap_or(false);
            let now_iso = now_iso_shanghai();
            let fp_store = content_fingerprint.clone();
            let space_store = space.clone();
            let batch_store = batch_id.clone();
            let lane_store = lane.to_string();
            // 仅确认本次实际打包的事件，避免误标上传过程中新增或被排除的学习记录。
            let event_ids_store = if lane == "full_backup" {
                payload_val["learningEvents"].as_array().into_iter().flatten()
                    .filter_map(|event| event["eventId"].as_str().map(str::to_owned))
                    .collect()
            } else {
                event_ids
            };

            if let Err(err) = state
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
                    }
                    tx.execute(
                        "UPDATE qb_learning_events SET synced_batch_id = ?1
                         WHERE owner_space_id = ?2 AND synced_batch_id IS NULL
                           AND event_id IN (SELECT value FROM json_each(?3))",
                        params![&batch_store, &space_store, json!(event_ids_store).to_string()],
                    ).map_err(|e| e.to_string())?;
                    tx.execute("DELETE FROM sync_outbox WHERE owner_space_id = ?1 AND lane = ?2
                                AND (batch_id = ?3 OR (status = 'failed' AND base_revision <= ?4))",
                               params![&space_store, outbox_lane, &batch_store, effective_version as i64])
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

    let conflict_info = match state
        .db
        .read({
            let cid = input.conflict_id.clone();
            move |conn| {
                conn.query_row(
                    "SELECT owner_space_id, remote_json FROM sync_conflicts
                     WHERE conflict_id = ?1 AND owner_space_id = ?2 AND status = 'open'",
                    params![cid, active_owner_space_id(conn)?],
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
        if remote_file_id.is_none() {
            return ApiResponse::backup_invalid("该冲突没有可恢复的云端备份，请重新拉取");
        }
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
            if let Some(sv) = server_version.filter(|_| input.resolution == "keep_local") {
                ensure_sync_state_row(tx, &space)?;
                tx.execute(
                    "UPDATE sync_state SET cloud_version = ?1, last_payload_hash = NULL, updated_at = ?2 WHERE owner_space_id = ?3",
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

pub(super) async fn download_backup_payload(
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

pub async fn download_official_bank(
    state: &AppState,
    item_id: String,
    file_id: String,
) -> ApiResponse<OfficialBankDownload> {
    if !file_id.starts_with("official_") || file_id.len() > 36 {
        return ApiResponse::validation_error("官方题库文件标识无效");
    }
    let (encoded, expected_sha) = match download_backup_payload(state, &file_id).await {
        Ok(value) => value,
        Err(err) => return ApiResponse::err(err.code, err.message),
    };
    let raw = match base64::engine::general_purpose::STANDARD.decode(encoded.trim()) {
        Ok(bytes) => bytes,
        Err(err) => return ApiResponse::backup_invalid(format!("官方题库 Base64 解码失败：{err}")),
    };
    let actual_sha = super::packager::hex_sha256(&raw);
    if expected_sha.as_deref() != Some(actual_sha.as_str()) {
        return ApiResponse::backup_invalid("官方题库校验失败，请重新下载");
    }
    let plain = if raw.starts_with(&[0x1f, 0x8b]) {
        let mut decoder = GzDecoder::new(raw.as_slice());
        let mut out = Vec::new();
        if let Err(err) = decoder.by_ref().take(4 * 1024 * 1024 + 1).read_to_end(&mut out) {
            return ApiResponse::backup_invalid(format!("官方题库解压失败：{err}"));
        }
        if out.len() > 4 * 1024 * 1024 {
            return ApiResponse::backup_invalid("官方题库解压后超过 4 MB 安全上限");
        }
        out
    } else {
        raw
    };
    if plain.len() > 4 * 1024 * 1024 {
        return ApiResponse::backup_invalid("官方题库内容超过 4 MB 安全上限");
    }
    let content = match String::from_utf8(plain) {
        Ok(value) => value,
        Err(_) => return ApiResponse::backup_invalid("官方题库不是有效 UTF-8 文本"),
    };
    ApiResponse::ok(
        OfficialBankDownload {
            item_id,
            content_sha256: expected_sha.unwrap_or_default(),
            content,
        },
        "官方题库已下载，可确认导入本地题库",
    )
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

    // 以所选备份本身的版本为基线，保留其后各批学习事件供下次拉取。
    let status = get_status(state, true).await;
    let Some(overview) = status.data else {
        return ApiResponse::err(status.code, status.message);
    };
    let Some(backup) = overview.backups.iter().find(|b| b.file_id == input.file_id) else {
        return ApiResponse::backup_invalid("无法核对所选云端备份，请刷新备份列表");
    };
    let version = backup.version;
    let space = overview.active_owner_space_id;
    let (b64, sha) = match download_backup_payload(state, &input.file_id).await {
        Ok(v) => v,
        Err(err) => return ApiResponse::err(err.code, err.message),
    };

    if sha.as_deref() != Some(backup.content_sha256.as_str()) {
        return ApiResponse::backup_invalid("下载内容与备份清单校验值不一致");
    }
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
            if active_owner_space_id(tx)? != space {
                return Err("恢复期间账号已切换".to_string());
            }
            let res = apply_restore_bundle_on_tx(tx, &bundle, &mode_owned, safety_path)?;
            ensure_sync_state_row(tx, &space)?;
            tx.execute("UPDATE sync_state SET cloud_version = ?1, last_payload_hash = NULL,
                        updated_at = ?2 WHERE owner_space_id = ?3",
                       params![version as i64, now_iso_shanghai(), &space])
                .map_err(|e| format!("保存恢复版本失败：{e}"))?;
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

/// 关闭某类校园数据的云端备份，并推送不含该类别的洁净快照到云端最新版本。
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
                ignore_sensitive_warnings: false,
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

pub async fn run_due_cloud_syncs(state: &AppState) -> ApiResponse<AutoCloudSyncReport> {
    let now = now_shanghai();
    let mut report = AutoCloudSyncReport {
        checked_at: now.to_rfc3339(),
        ..Default::default()
    };
    if load_session_secret(state).is_none() {
        report.skipped_reasons.push("尚未登录云账号".to_string());
        return ApiResponse::ok(report, "云端自动同步未执行");
    }
    let info = state
        .db
        .read(|conn| {
            let space = active_owner_space_id(conn)?;
            let prefs = load_cloud_preferences_on_conn(conn)?;
            let pending: i64 = conn
                .query_row(
                    "SELECT COUNT(*) FROM qb_learning_events
                     WHERE owner_space_id = ?1 AND synced_batch_id IS NULL",
                    [&space],
                    |row| row.get(0),
                )
                .unwrap_or(0);
            let sync_state: Option<(Option<String>, Option<String>, i64)> = conn
                .query_row(
                    "SELECT last_full_sync_at, last_progress_sync_at,
                            auto_sync_window_minute
                     FROM sync_state WHERE owner_space_id = ?1",
                    [&space],
                    |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
                )
                .optional()
                .map_err(|e| e.to_string())?;
            let (last_full, last_progress, window_minute) =
                sync_state.unwrap_or((None, None, 30));
            Ok((prefs, pending.max(0) as usize, last_full, last_progress, window_minute))
        })
        .await;
    let (prefs, pending_events, last_full, last_progress, window_minute) = match info {
        Ok(value) => value,
        Err(err) => return ApiResponse::internal_error(err),
    };
    if !prefs.cloud_sync_enabled {
        report
            .skipped_reasons
            .push("云端同步总开关未开启".to_string());
        return ApiResponse::ok(report, "云端自动同步未执行");
    }

    let today = now.format("%Y-%m-%d").to_string();
    let in_window =
        (window_minute.clamp(10, 160)..=160).contains(&(now.hour() as i64 * 60 + now.minute() as i64));
    let full_synced_today = last_full
        .as_deref()
        .is_some_and(|value| value.starts_with(&today));
    let full_due = prefs.auto_nightly_sync && in_window && !full_synced_today;

    if full_due {
        let result = sync_now(
            state,
            CloudSyncNowInput {
                lane: "full_backup".to_string(),
                ignore_sensitive_warnings: false,
            },
        )
        .await;
        if result.ok && result.data.as_ref().is_some_and(|value| !value.skipped) {
            report.full_executed = true;
            report.messages.push(result.message);
        } else {
            report
                .skipped_reasons
                .push(format!("自动完整备份未执行：{}", result.message));
        }
    } else if prefs.auto_nightly_sync {
        report
            .skipped_reasons
            .push("完整备份尚未到今日错峰窗口或已经完成".to_string());
    }

    let progress_interval_ok = last_progress
        .as_deref()
        .and_then(|value| chrono::DateTime::parse_from_rfc3339(value).ok())
        .map(|last| now.signed_duration_since(last).num_minutes() >= 10)
        .unwrap_or(true);
    let progress_due = prefs.auto_progress_sync
        && prefs.question_bank
        && pending_events > 0
        && progress_interval_ok
        && !report.full_executed;
    if progress_due {
        let result = sync_now(
            state,
            CloudSyncNowInput {
                lane: "progress_events".to_string(),
                ignore_sensitive_warnings: true,
            },
        )
        .await;
        if result.ok && result.data.as_ref().is_some_and(|value| !value.skipped) {
            report.progress_executed = true;
            report.messages.push(result.message);
        } else {
            report
                .skipped_reasons
                .push(format!("自动进度同步未执行：{}", result.message));
        }
    } else if prefs.auto_progress_sync && pending_events == 0 {
        report
            .skipped_reasons
            .push("没有待同步学习事件".to_string());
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
