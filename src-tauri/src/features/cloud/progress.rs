use super::client::{CloudHttpClient, CoreApiError};
use super::models::CloudRuntimeConfig;
use crate::features::question_bank::models::{
    BankReplayConfig, LearningEvent, LearningEventType, PracticeResult, WrongReason,
};
use crate::shared::db::{active_owner_space_id, ensure_sync_state_row};
use crate::shared::storage::AppState;
use crate::shared::time::now_iso_shanghai;
use base64::Engine;
use flate2::read::GzDecoder;
use reqwest::Method;
use rusqlite::{params, Connection};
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
        let bank_id = event["bankId"]
            .as_str()
            .filter(|value| !value.trim().is_empty())
            .ok_or_else(|| "学习事件缺少 bankId".to_string())?;
        let question_id = event["questionId"]
            .as_str()
            .filter(|value| !value.trim().is_empty())
            .ok_or_else(|| "学习事件缺少 questionId".to_string())?;
        let event_type = match event["eventType"].as_str() {
            Some("answer" | "attempt") => "answer",
            Some("revoke") => "revoke",
            Some("favorite_set") => "favorite_set",
            Some("wrong_dismiss") => "wrong_dismiss",
            Some("bank_progress_reset") => "bank_progress_reset",
            _ => return Err("学习事件类型不受支持".to_string()),
        };
        let occurred_at = event["occurredAt"]
            .as_str()
            .filter(|value| chrono::DateTime::parse_from_rfc3339(value).is_ok())
            .ok_or_else(|| "学习事件时间格式无效".to_string())?;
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
                bank_id,
                question_id,
                event_type,
                event["targetEventId"].as_str(),
                event["sourceMode"].as_str(),
                event["rating"].as_i64(),
                event["result"].as_str(),
                event["boolValue"].as_bool().map(|value| if value { 1i64 } else { 0i64 }),
                occurred_at,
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

    let mut events = Vec::new();
    {
        let mut stmt = conn
            .prepare(
                "SELECT event_id, bank_id, question_id, event_type, target_event_id,
                        source_mode, rating, result, bool_value, device_id, occurred_at
                 FROM qb_learning_events
                 WHERE owner_space_id = ?1
                 ORDER BY occurred_at ASC, event_id ASC",
            )
            .map_err(|err| err.to_string())?;
        let rows = stmt
            .query_map([&space], |row| {
                let event_type_raw: String = row.get(3)?;
                let event_type = match event_type_raw.as_str() {
                    "answer" => Some(LearningEventType::Attempt),
                    "attempt" => Some(LearningEventType::Attempt),
                    "revoke" => Some(LearningEventType::Revoke),
                    "favorite_set" => Some(LearningEventType::FavoriteSet),
                    "wrong_dismiss" => Some(LearningEventType::WrongDismiss),
                    "bank_progress_reset" => Some(LearningEventType::BankProgressReset),
                    _ => None,
                };
                let Some(event_type) = event_type else {
                    return Ok(None);
                };
                let result_raw: Option<String> = row.get(7)?;
                let result = result_raw
                    .as_deref()
                    .and_then(PracticeResult::from_db);
                let is_favorite = row
                    .get::<_, Option<i64>>(8)?
                    .map(|value| value != 0);
                let reset_scope = if event_type == LearningEventType::BankProgressReset {
                    Some(
                        if row.get::<_, Option<i64>>(8)?.unwrap_or(0) != 0 {
                            "wrong_only"
                        } else {
                            "all"
                        }
                        .to_string(),
                    )
                } else {
                    None
                };
                Ok(Some(LearningEvent {
                    event_id: row.get(0)?,
                    bank_id: row.get(1)?,
                    question_id: row.get(2)?,
                    event_type,
                    target_event_id: row.get(4)?,
                    source_mode: row.get(5)?,
                    rating: row
                        .get::<_, Option<i64>>(6)?
                        .map(|value| value.clamp(0, u8::MAX as i64) as u8),
                    result,
                    is_correct: result.map(|value| value == PracticeResult::Correct),
                    is_in_session_retry: false,
                    favorite_value: if event_type == LearningEventType::FavoriteSet {
                        is_favorite
                    } else {
                        None
                    },
                    reset_scope,
                    device_id: row.get(9)?,
                    client_ts: row.get(10)?,
                    server_seq: None,
                }))
            })
            .map_err(|err| err.to_string())?;
        for row in rows {
            if let Some(event) = row.map_err(|err| err.to_string())? {
                events.push(event);
            }
        }
    }

    let mut projected = superwzbc_qb_core::replay::replay_learning_events(
        &events,
        &bank_map,
        &now_iso_shanghai(),
    );
    // 若最后一次作答也已撤销，重放不会产生这一题。清掉备份中残留的旧状态，
    // 保留没有事件记录的旧版题目状态。
    let revoked: HashSet<&str> = events.iter()
        .filter(|event| event.event_type == LearningEventType::Revoke)
        .filter_map(|event| event.target_event_id.as_deref())
        .collect();
    for event in &events {
        if revoked.contains(event.event_id.as_str()) {
            if let Some(id) = event.question_id.as_deref().filter(|id| *id != "*") {
                projected.entry(id.to_owned()).or_default();
            }
        }
    }
    for (question_id, state) in projected {
        let bank_id: Option<String> = conn
            .query_row(
                "SELECT bank_id FROM qb_questions WHERE id = ?1 AND owner_space_id = ?2",
                params![&question_id, &space],
                |row| row.get(0),
            )
            .ok();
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
        return Err(CoreApiError { code: crate::shared::ApiCode::VersionConflict,
            message: "云端备份已更新，请刷新后重试".into(), data: None });
    }
    let entries = listed["entries"].as_array()
        .ok_or_else(|| CoreApiError::internal("云端学习事件列表无效"))?;
    let mut next_version = base_version;
    let mut payloads = Vec::new();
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
        let download_path = format!(
            "/sync/download/{}?schoolId={}",
            file_id, school_id
        );
        let downloaded = client
            .call_core_api(cfg, Method::GET, &download_path, Some(secret), None)
            .await?;
        let encoded = downloaded["payloadGzipBase64"]
            .as_str()
            .ok_or_else(|| CoreApiError::internal("云端学习事件包为空"))?;
        let hash = entry["contentSha256"].as_str().filter(|v| !v.is_empty())
            .ok_or_else(|| CoreApiError::internal("云端学习事件缺少校验值"))?;
        let payload = decode_progress_payload(encoded, Some(hash))?;
        if payload["kind"] != "progress_events" || payload["schoolId"] != school_id
            || !payload["events"].is_array() {
            return Err(CoreApiError::internal("学习事件包格式或学校不匹配"));
        }
        payloads.push((version, batch_id, payload));
        next_version = version;
    }
    if listed["headVersion"].as_u64() != Some(next_version) {
        return Err(CoreApiError::internal("云端学习事件列表不完整，已停止合并"));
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
) -> Result<u64, CoreApiError> {
    let payloads = fetch_progress(client, cfg, secret, school_id, base_version).await?;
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
            if let Some(index) = &index {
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
