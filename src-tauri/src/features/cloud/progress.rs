use super::client::{CloudHttpClient, CoreApiError};
use super::models::CloudRuntimeConfig;
use crate::features::question_bank::models::{BankReplayConfig, WrongReason};
use crate::features::question_bank::repository::study_history;
use crate::shared::db::{active_owner_space_id, ensure_sync_state_row};
use crate::shared::storage::AppState;
use crate::shared::time::now_iso_shanghai;
use base64::Engine;
use flate2::read::GzDecoder;
use reqwest::Method;
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::io::Read;

const MAX_PROGRESS_DOWNLOAD_BYTES: u64 = 16 * 1024 * 1024;

fn decode_progress_payload(
    raw_base64: &str,
    expected_sha256: Option<&str>,
) -> Result<Value, CoreApiError> {
    let compact = raw_base64.trim();
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(compact)
        .map_err(|err| CoreApiError::internal(format!("解码云端学习事件失败：{err}")))?;
    if let Some(expected) = expected_sha256.filter(|value| !value.is_empty()) {
        let actual: String = Sha256::digest(&bytes)
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect();
        if actual != expected {
            return Err(CoreApiError {
                code: crate::shared::ApiCode::BackupInvalid,
                message: "云端学习事件 SHA-256 校验失败".to_string(),
                data: None,
            });
        }
    }
    let plain = if bytes.starts_with(&[0x1f, 0x8b]) {
        let mut decoder = GzDecoder::new(bytes.as_slice());
        let mut out = Vec::new();
        decoder
            .by_ref()
            .take(MAX_PROGRESS_DOWNLOAD_BYTES + 1)
            .read_to_end(&mut out)
            .map_err(|err| CoreApiError::internal(format!("解压云端学习事件失败：{err}")))?;
        if out.len() as u64 > MAX_PROGRESS_DOWNLOAD_BYTES {
            return Err(CoreApiError {
                code: crate::shared::ApiCode::BackupInvalid,
                message: "云端学习事件解压后超过 16 MB 安全上限".to_string(),
                data: None,
            });
        }
        out
    } else {
        bytes
    };
    serde_json::from_slice(&plain)
        .map_err(|err| CoreApiError::internal(format!("解析云端学习事件 JSON 失败：{err}")))
}

fn insert_remote_events(
    conn: &Connection,
    school_id: &str,
    batch_id: &str,
    payload: &Value,
) -> Result<HashSet<String>, String> {
    if payload["kind"].as_str() != Some("progress_events")
        || payload["schoolId"].as_str() != Some(school_id)
    {
        return Err("学习事件包类型或学校不匹配".to_string());
    }
    let events = payload["events"]
        .as_array()
        .ok_or_else(|| "学习事件包缺少 events 列表".to_string())?;
    let space = active_owner_space_id(conn)?;
    let mut inserted_ids = HashSet::new();
    let remote_batch = format!("remote:{batch_id}");
    for event in events {
        let event_id = event["eventId"]
            .as_str()
            .filter(|value| !value.trim().is_empty())
            .ok_or_else(|| "学习事件缺少 eventId".to_string())?;
        conn.execute(
            "INSERT INTO qb_learning_events (
                 event_id, owner_space_id, device_id, bank_id, question_id,
                 event_type, target_event_id, source_mode, rating, result,
                 bool_value, occurred_at, synced_batch_id
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)
             ON CONFLICT(event_id) DO NOTHING",
            params![
                event_id,
                &space,
                event["deviceId"].as_str().unwrap_or("cloud"),
                event["bankId"].as_str(),
                event["questionId"].as_str(),
                event["eventType"].as_str(),
                event["targetEventId"].as_str(),
                event["sourceMode"].as_str(),
                event["rating"].as_i64(),
                event["result"].as_str(),
                event["boolValue"].as_bool().map(|value| if value { 1i64 } else { 0i64 }),
                event["occurredAt"].as_str(),
                &remote_batch,
            ],
        )
        .map_err(|err| format!("保存云端学习事件失败：{err}"))?;
        let matched = conn.execute(
            "UPDATE qb_learning_events
             SET synced_batch_id = COALESCE(synced_batch_id, ?1)
             WHERE event_id = ?2 AND owner_space_id = ?3",
            params![&remote_batch, event_id, &space],
        )
        .map_err(|err| format!("标记云端学习事件失败：{err}"))?;
        if matched != 1 {
            return Err("学习事件与其他数据空间冲突，已停止合并".into());
        }
        inserted_ids.insert(event_id.to_string());
    }
    Ok(inserted_ids)
}

pub fn replay_states_on_conn(conn: &Connection) -> Result<(), String> {
    let space = active_owner_space_id(conn)?;
    let mut bank_map = HashMap::new();
    {
        let mut stmt = conn
            .prepare(
                "SELECT id, name, wrong_auto_resolve_streak, target_exam_date
                 FROM qb_banks WHERE owner_space_id = ?1",
            )
            .map_err(|err| err.to_string())?;
        let rows = stmt
            .query_map([&space], |row| {
                let id: String = row.get(0)?;
                let name: String = row.get(1)?;
                let streak: i64 = row.get(2)?;
                let target: Option<String> = row.get(3)?;
                Ok((
                    id.clone(),
                    BankReplayConfig {
                        bank_id: id,
                        bank_name: name,
                        wrong_auto_resolve_streak: streak.max(0) as u32,
                        target_exam_date: target,
                    },
                ))
            })
            .map_err(|err| err.to_string())?;
        for row in rows {
            let (id, config) = row.map_err(|err| err.to_string())?;
            bank_map.insert(id, config);
        }
    }

    let now = now_iso_shanghai();
    let events = study_history::load_events(conn, &space, None)?;
    let snapshots = study_history::snapshots(conn, &space, None, &now)?;
    let projected = superwzbc_qb_core::replay::replay_with_snapshots(
        &events, &bank_map, &now, snapshots,
    );
    for (question_id, state) in projected {
        let bank_id: Option<String> = conn
            .query_row(
                "SELECT bank_id FROM qb_questions WHERE id = ?1 AND owner_space_id = ?2",
                params![&question_id, &space],
                |row| row.get(0),
            )
            .optional()
            .map_err(|err| format!("查询学习事件所属题库失败：{err}"))?;
        let Some(bank_id) = bank_id else {
            continue;
        };
        conn.execute(
            "INSERT INTO qb_question_states (
                 question_id, owner_space_id, bank_id, attempts_count, correct_count,
                 wrong_count, consecutive_correct, is_wrong, is_favorite,
                 last_result, last_answered_at, srs_stage, srs_ease,
                 srs_interval_minutes, srs_due_at, wrong_reason
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16)
             ON CONFLICT(question_id) DO UPDATE SET
                 owner_space_id = excluded.owner_space_id,
                 bank_id = excluded.bank_id,
                 attempts_count = excluded.attempts_count,
                 correct_count = excluded.correct_count,
                 wrong_count = excluded.wrong_count,
                 consecutive_correct = excluded.consecutive_correct,
                 is_wrong = excluded.is_wrong,
                 is_favorite = excluded.is_favorite,
                 last_result = excluded.last_result,
                 last_answered_at = excluded.last_answered_at,
                 srs_stage = excluded.srs_stage,
                 srs_ease = excluded.srs_ease,
                 srs_interval_minutes = excluded.srs_interval_minutes,
                 srs_due_at = excluded.srs_due_at,
                 wrong_reason = excluded.wrong_reason",
            params![
                &question_id,
                &space,
                &bank_id,
                state.attempts_count as i64,
                state.correct_count as i64,
                state.wrong_count as i64,
                state.consecutive_correct as i64,
                if state.is_wrong { 1i64 } else { 0i64 },
                if state.is_favorite { 1i64 } else { 0i64 },
                state.last_result,
                state.last_answered_at,
                state.srs_stage as i64,
                state.srs_ease,
                state.srs_interval_minutes,
                state.srs_due_at,
                state.wrong_reason.map(WrongReason::as_db_str),
            ],
        )
        .map_err(|err| format!("投影远端学习状态失败：{err}"))?;
    }
    Ok(())
}

async fn download_and_decode_progress_entry(
    client: &CloudHttpClient,
    cfg: &CloudRuntimeConfig,
    secret: &str,
    school_id: &str,
    version: u64,
    batch_id: String,
    file_id: &str,
    hash: &str,
) -> Result<(u64, String, Value), CoreApiError> {
    let download_path = format!("/sync/download/{}?schoolId={}", file_id, school_id);
    let downloaded = client
        .call_core_api(cfg, Method::GET, &download_path, Some(secret), None)
        .await?;
    let encoded = downloaded["payloadGzipBase64"]
        .as_str()
        .ok_or_else(|| CoreApiError::internal("云端学习事件包为空"))?;
    let mut payload = decode_progress_payload(encoded, Some(hash))?;
    if payload["kind"] != "progress_events"
        || payload["schoolId"] != school_id
        || payload.get("schemaVersion").is_some_and(|v| v != 1)
    {
        return Err(CoreApiError::internal("学习事件包格式、版本或学校不匹配"));
    }
    // 预览、恢复与直接接收进度共用校验，避免预览通过后才发现无法写入。
    let events = payload["events"].as_array_mut()
        .ok_or_else(|| CoreApiError::internal("云端学习进度列表无效"))?;
    for event in events {
        super::restore::normalize_event_type(event);
        if !["eventId", "bankId", "questionId"].iter()
            .all(|key| event[*key].as_str().is_some_and(|s| !s.trim().is_empty()))
            || !matches!(event["eventType"].as_str(),
                Some("answer" | "revoke" | "favorite_set" | "wrong_dismiss" | "bank_progress_reset"))
            || !event["occurredAt"].as_str().is_some_and(|s| chrono::DateTime::parse_from_rfc3339(s).is_ok())
        {
            return Err(CoreApiError::internal("云端学习进度记录无效"));
        }
    }
    Ok((version, batch_id, payload))
}

pub(super) async fn fetch_progress(
    client: &CloudHttpClient,
    cfg: &CloudRuntimeConfig,
    secret: &str,
    school_id: &str,
    base_version: u64,
) -> Result<Vec<(u64, String, Value)>, CoreApiError> {
    let list_path = format!(
        "/sync/progress?schoolId={}&afterVersion={}",
        school_id, base_version
    );
    let listed = client
        .call_core_api(cfg, Method::GET, &list_path, Some(secret), None)
        .await?;
    if listed["fullRestoreRequired"].as_bool() == Some(true) {
        return Err(CoreApiError {
            code: crate::shared::ApiCode::VersionConflict,
            message: "云端备份已更新，请刷新后重试".into(),
            data: None,
        });
    }
    let entries = listed["entries"]
        .as_array()
        .ok_or_else(|| CoreApiError::internal("云端学习事件列表无效"))?;
    let mut next_version = base_version;
    let mut planned = Vec::with_capacity(entries.len());
    for entry in entries {
        let version = entry["version"].as_u64().unwrap_or(0);
        if version != next_version.saturating_add(1) {
            return Err(CoreApiError::internal("云端学习事件版本不连续，已停止合并"));
        }
        let file_id = match entry["fileId"].as_str().filter(|value| !value.is_empty()) {
            Some(value) => value,
            None => return Err(CoreApiError::internal("云端学习事件缺少文件标识")),
        };
        let batch_id = entry["batchId"].as_str().unwrap_or("remote").to_string();
        let hash = entry["contentSha256"]
            .as_str()
            .filter(|v| !v.is_empty())
            .ok_or_else(|| CoreApiError::internal("云端学习事件缺少校验值"))?;
        planned.push((version, batch_id, file_id, hash));
        next_version = version;
    }
    if listed["headVersion"].as_u64() != Some(next_version) {
        return Err(CoreApiError::internal("云端学习事件列表不完整，已停止合并"));
    }

    let mut payloads = Vec::with_capacity(planned.len());
    for chunk in planned.chunks(4) {
        match chunk {
            [(v0, b0, f0, h0)] => {
                payloads.push(
                    download_and_decode_progress_entry(
                        client,
                        cfg,
                        secret,
                        school_id,
                        *v0,
                        b0.clone(),
                        f0,
                        h0,
                    )
                    .await?,
                );
            }
            [(v0, b0, f0, h0), (v1, b1, f1, h1)] => {
                let (r0, r1) = tokio::try_join!(
                    download_and_decode_progress_entry(client, cfg, secret, school_id, *v0, b0.clone(), f0, h0),
                    download_and_decode_progress_entry(client, cfg, secret, school_id, *v1, b1.clone(), f1, h1),
                )?;
                payloads.extend([r0, r1]);
            }
            [(v0, b0, f0, h0), (v1, b1, f1, h1), (v2, b2, f2, h2)] => {
                let (r0, r1, r2) = tokio::try_join!(
                    download_and_decode_progress_entry(client, cfg, secret, school_id, *v0, b0.clone(), f0, h0),
                    download_and_decode_progress_entry(client, cfg, secret, school_id, *v1, b1.clone(), f1, h1),
                    download_and_decode_progress_entry(client, cfg, secret, school_id, *v2, b2.clone(), f2, h2),
                )?;
                payloads.extend([r0, r1, r2]);
            }
            [(v0, b0, f0, h0), (v1, b1, f1, h1), (v2, b2, f2, h2), (v3, b3, f3, h3)] => {
                let (r0, r1, r2, r3) = tokio::try_join!(
                    download_and_decode_progress_entry(client, cfg, secret, school_id, *v0, b0.clone(), f0, h0),
                    download_and_decode_progress_entry(client, cfg, secret, school_id, *v1, b1.clone(), f1, h1),
                    download_and_decode_progress_entry(client, cfg, secret, school_id, *v2, b2.clone(), f2, h2),
                    download_and_decode_progress_entry(client, cfg, secret, school_id, *v3, b3.clone(), f3, h3),
                )?;
                payloads.extend([r0, r1, r2, r3]);
            }
            _ => unreachable!("chunk size is bounded to 1..=4"),
        }
    }
    Ok(payloads)
}

/// 批次完整后一起写入，确保事件、投影和同步版本同时生效。
pub async fn pull_remote_progress(
    state: &AppState,
    client: &CloudHttpClient,
    cfg: &CloudRuntimeConfig,
    secret: &str,
    school_id: &str,
    owner_space_id: &str,
    base_version: u64,
    expected_version: u64,
) -> Result<u64, CoreApiError> {
    let payloads = fetch_progress(client, cfg, secret, school_id, base_version).await?;
    if payloads.last().map_or(base_version, |p| p.0) != expected_version {
        return Err(CoreApiError::internal("云端学习进度已变化，请刷新后重试"));
    }
    let Some(next_version) = payloads.last().map(|p| p.0) else {
        return Ok(base_version);
    };
    let school_id = school_id.to_string();
    let space = owner_space_id.to_string();
    state
        .db
        .write_tx(move |tx| {
            if active_owner_space_id(tx)? != space {
                return Err("同步期间账号已切换".to_string());
            }
            let version: i64 = tx.query_row(
                "SELECT cloud_version FROM sync_state WHERE owner_space_id=?1",
                [&space], |row| row.get(0),
            ).map_err(|e| e.to_string())?;
            if version.max(0) as u64 != base_version {
                return Err("下载期间本机同步版本已变化，请重试".into());
            }
            let mut index = super::delta::load(tx, &space)?;
            let mut applied = HashSet::new();
            for (_, batch_id, payload) in payloads {
                let inserted = insert_remote_events(tx, &school_id, &batch_id, &payload)?;
                applied.extend(inserted);
                if let (Some(index), Some(events)) = (&mut index, payload["events"].as_array()) {
                    super::delta::remember_events(index, events);
                }
            }
            if !applied.is_empty() {
                replay_states_on_conn(tx)?;
            }
            if let Some(index) = &mut index {
                let confirmed: Vec<_> = applied.into_iter().collect();
                super::packager::remember_progress_states(tx, &space, index, &confirmed)?;
                super::delta::save(tx, &space, index)?;
            }
            super::delta::clear_confirmed_progress(tx, &space)?;
            ensure_sync_state_row(tx, &space)?;
            tx.execute(
                "UPDATE sync_state
                 SET cloud_version = CASE WHEN cloud_version < ?1 THEN ?1 ELSE cloud_version END,
                     updated_at = ?2
                 WHERE owner_space_id = ?3",
                params![next_version as i64, now_iso_shanghai(), &space],
            )
            .map_err(|err| err.to_string())?;
            Ok(())
        })
        .await
        .map_err(CoreApiError::internal)?;
    Ok(next_version)
}
