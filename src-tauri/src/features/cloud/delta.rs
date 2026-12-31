//! 每个账号只保留已确认记录的摘要。cloud.* 为本机元数据，不随应用偏好上传。
use super::packager::hex_sha256;
use crate::shared::time::now_iso_shanghai;
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::sync::OnceLock;

const INDEX_KEY: &str = "cloud.record_index.v1";
pub(super) type RecordIndex = BTreeMap<String, BTreeMap<String, String>>;

fn fields() -> &'static BTreeMap<String, Vec<String>> {
    static FIELDS: OnceLock<BTreeMap<String, Vec<String>>> = OnceLock::new();
    FIELDS.get_or_init(|| {
        serde_json::from_str(include_str!("../../../../packages/sync-core/recordKeys.json"))
            .expect("同步记录主键定义无效")
    })
}

pub(super) fn load(conn: &Connection, space: &str) -> Result<Option<RecordIndex>, String> {
    let raw: Option<String> = conn.query_row(
        "SELECT value_json FROM app_preferences WHERE owner_space_id=?1 AND pref_key=?2",
        params![space, INDEX_KEY], |r| r.get(0)
    ).optional().map_err(|e| e.to_string())?;
    raw.map(|s| serde_json::from_str(&s).map_err(|e| format!("读取记录摘要失败：{e}"))).transpose()
}

pub(super) fn save(conn: &Connection, space: &str, index: &RecordIndex) -> Result<(), String> {
    conn.execute(
        "INSERT INTO app_preferences(owner_space_id, pref_key, value_json, updated_at)
         VALUES (?1, ?2, ?3, ?4) ON CONFLICT(owner_space_id, pref_key) DO UPDATE SET
         value_json=excluded.value_json, updated_at=excluded.updated_at",
        params![space, INDEX_KEY, serde_json::to_string(index).map_err(|e| e.to_string())?, now_iso_shanghai()]
    ).map_err(|e| e.to_string())?;
    Ok(())
}

// 历史快照缺少的新记录不是用户删除。回到未核对状态，连同旧回执一起作废。
pub(super) fn reset_after_rollback(tx: &rusqlite::Transaction<'_>, space: &str) -> Result<(), String> {
    let now = now_iso_shanghai();
    tx.execute("UPDATE sync_state SET cloud_version=0, last_payload_hash=NULL,
                last_full_sync_at=NULL, last_progress_sync_at=NULL, updated_at=?2 WHERE owner_space_id=?1",
        params![space, now]).map_err(|e| e.to_string())?;
    tx.execute("DELETE FROM app_preferences WHERE owner_space_id=?1 AND pref_key=?2",
        params![space, INDEX_KEY]).map_err(|e| e.to_string())?;
    tx.execute("DELETE FROM sync_outbox WHERE owner_space_id=?1 AND entity_type='snapshot'",
        [space]).map_err(|e| e.to_string())?;
    tx.execute("UPDATE sync_conflicts SET status='resolved', resolution='historical_restore', resolved_at=?2
                WHERE owner_space_id=?1 AND entity_type='cloud_snapshot' AND status='open'",
        params![space, now]).map_err(|e| e.to_string())?;
    Ok(())
}

// 普通同步在请求前只暂存已打包内容的摘要。云端恢复点指向同一批次才补记回执。
pub(super) fn recover_commit(
    tx: &rusqlite::Transaction<'_>, space: &str, base: u64, batch: &str, committed_at: &str,
) -> Result<Option<RecordIndex>, String> {
    let base = i64::try_from(base).map_err(|_| "本机同步版本超出范围")?;
    let next = base.checked_add(1).ok_or("无法确认同步版本")?;
    let pending: Option<String> = tx.query_row(
        "SELECT payload_json FROM sync_outbox WHERE owner_space_id=?1 AND lane='full_backup'
         AND entity_type='snapshot' AND base_revision=?2 AND batch_id=?3 AND status IN ('pending','failed','sending')
         AND EXISTS(SELECT 1 FROM sync_state WHERE owner_space_id=?1 AND cloud_version=?2)",
        params![space, base, batch], |r| r.get(0),
    ).optional().map_err(|e| e.to_string())?;
    let Some(raw) = pending else { return Ok(None); };
    let (index, fingerprint, includes_events): (RecordIndex, Option<String>, bool) =
        serde_json::from_str(&raw).map_err(|e| format!("本机上次提交的记录摘要无效：{e}"))?;
    save(tx, space, &index)?;
    tx.execute(
        "UPDATE sync_state SET cloud_version=?1, last_full_sync_at=?2, last_payload_hash=?3,
         updated_at=?4 WHERE owner_space_id=?5",
        params![next, committed_at, fingerprint, now_iso_shanghai(), space],
    ).map_err(|e| e.to_string())?;
    if includes_events {
        if let Some(events) = index.get("learningEvents") {
            tx.execute(
                "UPDATE qb_learning_events SET synced_batch_id=?1
                 WHERE owner_space_id=?2 AND synced_batch_id IS NULL
                 AND event_id IN (SELECT json_extract(key, '$[0]') FROM json_each(?3))",
                params![batch, space, json!(events).to_string()],
            ).map_err(|e| e.to_string())?;
        }
    }
    tx.execute(
        "DELETE FROM sync_outbox WHERE owner_space_id=?1 AND lane='full_backup'
         AND entity_type='snapshot' AND base_revision<=?2",
        params![space, base],
    ).map_err(|e| e.to_string())?;
    clear_confirmed_progress(tx, space)?;
    Ok(Some(index))
}

// 学习事件以本机表为准。回执丢失后，拉取同批事件或普通同步也能确认这些事件。
pub(super) fn clear_confirmed_progress(conn: &Connection, space: &str) -> Result<(), String> {
    conn.execute(
        "DELETE FROM sync_outbox WHERE owner_space_id=?1 AND lane='learning_progress'
         AND entity_type='snapshot' AND status IN ('pending','failed','sending')
         AND NOT EXISTS (SELECT 1 FROM qb_learning_events WHERE owner_space_id=?1 AND synced_batch_id IS NULL)",
        [space],
    ).map_err(|e| e.to_string())?;
    Ok(())
}

pub(super) fn digest(value: &Value) -> String {
    hex_sha256(value.to_string().as_bytes())
}

pub(super) fn fingerprint(payload: &Value) -> String {
    let mut stable = payload.clone();
    if let Some(obj) = stable.as_object_mut() {
        obj.remove("exportedAt");
    }
    digest(&stable)
}

pub(super) fn retain_present(index: &mut RecordIndex, present: &RecordIndex) {
    for (path, hashes) in index {
        hashes.retain(|id, _| present.get(path).is_some_and(|rows| rows.contains_key(id)));
    }
}

pub(super) fn remember_events(index: &mut RecordIndex, events: &[Value]) {
    let ids = index.entry("learningEvents".into()).or_default();
    for event in events {
        if let Some(id) = event["eventId"].as_str() {
            ids.insert(json!([id]).to_string(), digest(&event["eventId"]));
        }
    }
}

pub(super) fn event_has_synced_question(
    index: &RecordIndex, bank_id: &str, question_id: &str, event_type: &str,
) -> bool {
    let has_bank = index.get("banks")
        .is_some_and(|rows| rows.contains_key(&json!([bank_id]).to_string()));
    if !has_bank {
        return false;
    }
    if event_type == "bank_progress_reset" && question_id == "*" {
        return true;
    }
    index.get("questions")
        .is_some_and(|rows| rows.contains_key(&json!([question_id]).to_string()))
}



// 仅从上次成功快照中推导删除，未启用的分类缺席并不代表用户要求删除云端副本。
pub(super) fn changes(
    bundle: &Value, mut index: RecordIndex, clear: Option<&str>, include_links: bool,
) -> Result<(RecordIndex, Option<Value>), String> {
    let mut put = serde_json::Map::new();
    let mut remove = serde_json::Map::new();
    let mut values = serde_json::Map::new();
    let mut previous_states = None;
    for (path, keys) in fields() {
        let (root, child) = path.split_once('.').unwrap_or((path.as_str(), ""));
        if let Some(category) = clear {
            if root == category || (category == "exams" && path == "bankExamLinks") {
                index.remove(path);
            }
            continue;
        }
        let value = if child.is_empty() { &bundle[root] } else { &bundle[root][child] };
        if value.is_null() || (path == "bankExamLinks" && !include_links) {
            continue;
        }
        let old = index.entry(path.clone()).or_default();
        if path == "preferences" {
            let map = value
                .as_object()
                .ok_or_else(|| "无效的偏好设置 preferences".to_string())?;
            if old.len() == 1 {
                if let Some(legacy_hash) = old.get("[]").cloned() {
                    if digest(value) == legacy_hash {
                        let mut migrated = BTreeMap::new();
                        for (k, v) in map {
                            migrated.insert(k.clone(), digest(v));
                        }
                        *old = migrated;
                        continue;
                    }
                }
            }
            if map.is_empty() && old.is_empty() {
                continue;
            }
            old.remove("[]");
            let mut changed_prefs = serde_json::Map::new();
            for (k, v) in map {
                let hash = digest(v);
                if old.get(k) != Some(&hash) {
                    changed_prefs.insert(k.clone(), v.clone());
                    old.insert(k.clone(), hash);
                }
            }
            if !changed_prefs.is_empty() {
                values.insert(path.clone(), Value::Object(changed_prefs));
            }
            continue;
        }
        if keys.is_empty() {
            let hash = digest(value);
            if old.get("[]") != Some(&hash) {
                values.insert(path.clone(), value.clone());
                old.insert("[]".into(), hash);
            }
            continue;
        }
        if child.is_empty() && path != "countdowns" && bundle["questionBankIncluded"] == false {
            continue;
        }
        let mut next = BTreeMap::new();
        let mut updates = Vec::new();
        for row in value.as_array().ok_or_else(|| format!("无效的同步列表 {path}"))? {
            let mut ids = Vec::new();
            for key in keys {
                // 教务系统以空字符串表示全部考试类型，这也是该学期的有效查询范围。
                ids.push(row[key].as_str().filter(|s| !s.is_empty() || key == "examTypeId")
                    .ok_or_else(|| format!("记录缺少主键 {path}.{key}"))?);
            }
            let id = json!(ids).to_string();
            // 学习事件只追加，撤销也使用新的事件 ID。忽略各客户端可选字段的空值差异。
            let hash = match path.as_str() {
                "learningEvents" => digest(&row["eventId"]),
                // 未勾选考试时不传关联字段。空关联与省略字段在本机表示同一条倒计时。
                "countdowns" if row.get("sourceExamRef").is_some_and(Value::is_null) => {
                    let mut normalized = row.clone();
                    if let Some(item) = normalized.as_object_mut() {
                        item.remove("sourceExamRef");
                    }
                    digest(&normalized)
                }
                _ => digest(row),
            };
            if old.get(&id) != Some(&hash) {
                updates.push(row.clone());
            }
            if next.insert(id, hash).is_some() {
                return Err(format!("同步记录编号重复 {path}"));
            }
        }
        let deleted: Vec<_> = old.keys().filter(|id| !next.contains_key(*id)).collect();
        if !deleted.is_empty() {
            remove.insert(path.clone(), json!(deleted));
        }
        if !updates.is_empty() {
            put.insert(path.clone(), Value::Array(updates));
        }
        if path == "questionStates" {
            previous_states = Some(std::mem::replace(old, next));
        } else {
            *old = next;
        }
    }
    if let (Some(previous), Some(deferred)) = (previous_states, index.get("progressStates")) {
        let only_confirmed_states = remove.is_empty() && values.is_empty() && put.len() == 1
            && put.get("questionStates").and_then(Value::as_array).is_some_and(|rows| {
                rows.iter().all(|row| {
                    let key = json!([row["questionId"]]).to_string();
                    deferred.get(&key).is_some_and(|hash| index["questionStates"].get(&key) == Some(hash))
                })
            });
        if only_confirmed_states {
            put.clear();
            index.insert("questionStates".into(), previous);
        } else {
            index.remove("progressStates");
        }
    }
    let patch = if put.is_empty() && remove.is_empty() && values.is_empty() && clear.is_none() {
        None
    } else {
        Some(json!({
            "kind":"record_delta", "schemaVersion":1,
            "schoolId":bundle["schoolId"], "deviceId":bundle["deviceId"],
            "upsert":put, "remove":remove, "values":values,
            "clear":clear.into_iter().collect::<Vec<_>>(),
        }))
    };
    Ok((index, patch))
}
