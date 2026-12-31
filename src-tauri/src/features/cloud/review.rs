use super::models::{
    CloudLoginReviewApplyInput, CloudLogoutInput, CloudLogoutPreview, CloudSpaceDataSummary,
    LoginMergeDecision, LoginReviewField, LoginReviewItem, LoginReviewPreview,
};
use super::packager::{
    apply_restore_bundle_on_tx, build_full_whitelist_bundle_for_space_on_conn,
    hex_sha256, CLOUD_BUNDLE_SCHEMA_VERSION,
};
use super::{delta, service};
use crate::features::navigation::models::{NAV_DESKTOP_PREF_KEY, NAV_MOBILE_PREF_KEY};
use crate::features::navigation::repository::{
    format_pinned_summary, is_local_only_pref_key, is_navigation_pref_key,
    is_valid_navigation_pref_value, navigation_pref_title, parse_navigation_pref_value,
};
use crate::features::sync_center::models::CloudSyncScopePreferences;
use crate::features::sync_center::repository::load_cloud_preferences_on_conn;
use crate::shared::db::ensure_sync_state_row;
use crate::shared::school::active_school_manifest;
use crate::shared::storage::AppState;
use crate::shared::time::now_iso_shanghai;
use crate::shared::ApiResponse;
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};
use std::collections::{BTreeSet, HashMap, HashSet};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

const PREVIEW_TTL_SECONDS: u64 = 600;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ReviewMode {
    GuestOnly,
    AccountOnly,
    Unified,
}

impl ReviewMode {
    pub fn resolve(mode: Option<&str>, guest_only: Option<bool>) -> Self {
        match mode.map(str::trim) {
            Some("unified") => Self::Unified,
            Some("account_only") => Self::AccountOnly,
            Some("guest_only") => Self::GuestOnly,
            _ => {
                if guest_only.unwrap_or(true) {
                    Self::GuestOnly
                } else {
                    Self::AccountOnly
                }
            }
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::GuestOnly => "guest_only",
            Self::AccountOnly => "account_only",
            Self::Unified => "unified",
        }
    }
}

#[derive(Clone)]
pub struct PreparedReview {
    pub user_id: String,
    pub owner_space_id: String,
    pub mode: ReviewMode,
    pub remote_head_version: u64,
    pub remote_file_id: Option<String>,
    pub guest_only: bool,
    local_bundle: super::models::CloudSyncBundle,
    remote_bundle: Option<super::models::CloudSyncBundle>,
    guest_bundle: super::models::CloudSyncBundle,
    local_fingerprint: String,
    /// 统一比对且账号空间为空时，游客与云端完全一致的实体（自动采纳并去重，不打扰用户）。
    identical_guest_remote: Vec<(String, String)>,
    pub items: Vec<LoginReviewItem>,
    expires_at: Instant,
}

#[derive(Clone)]
struct EntitySnapshot {
    category: &'static str,
    entity_id: String,
    title: String,
    updated_at: Option<String>,
    hash: String,
    fields: Value,
    raw: Value,
}

struct SessionInfo {
    user_id: String,
    email: String,
    owner_space_id: String,
}

fn previews() -> &'static Mutex<HashMap<String, PreparedReview>> {
    static PREVIEWS: OnceLock<Mutex<HashMap<String, PreparedReview>>> = OnceLock::new();
    PREVIEWS.get_or_init(|| Mutex::new(HashMap::new()))
}

pub(super) fn clear_previews() {
    if let Ok(mut map) = previews().lock() {
        map.clear();
    }
}

pub(super) fn review_prefs() -> CloudSyncScopePreferences {
    CloudSyncScopePreferences {
        cloud_sync_enabled: true,
        question_bank: true,
        schedule: true,
        exams: true,
        tasks: true,
        electricity_summary: true,
        library_seat_summary: true,
        preferences: true,
        ..CloudSyncScopePreferences::default()
    }
}

async fn current_session(state: &AppState) -> Result<SessionInfo, String> {
    let info = state
        .db
        .read(|conn| {
            conn.query_row(
                "SELECT user_id, email, owner_space_id FROM cloud_sessions WHERE id = 1",
                [],
                |row| {
                    Ok(SessionInfo {
                        user_id: row.get(0)?,
                        email: row.get(1)?,
                        owner_space_id: row.get(2)?,
                    })
                },
            )
            .optional()
            .map_err(|e| e.to_string())
        })
        .await?;
    info.ok_or_else(|| "请先登录云账号".to_string())
}

fn hash_value(value: &Value) -> String {
    hex_sha256(serde_json::to_string(value).unwrap_or_default().as_bytes())
}

fn array(value: &Value, key: &str) -> Vec<Value> {
    value
        .get(key)
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default()
}

fn max_timestamp(values: impl IntoIterator<Item = Option<String>>) -> Option<String> {
    values.into_iter().flatten().filter(|v| !v.is_empty()).max_by_key(|value| {
        chrono::DateTime::parse_from_rfc3339(value)
            .or_else(|_| chrono::DateTime::parse_from_rfc3339(&format!("{value}+08:00")))
            .ok().map(|time| time.timestamp_millis())
    })
}

fn string_field(row: &Value, key: &str) -> String {
    row.get(key)
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string()
}

fn collect_entities(bundle: &super::models::CloudSyncBundle) -> Vec<EntitySnapshot> {
    let mut out = Vec::new();

    for bank in &bundle.banks {
        let id = string_field(bank, "id");
        if id.is_empty() {
            continue;
        }
        let mut questions: Vec<Value> = bundle
            .questions
            .iter()
            .filter(|q| q.get("bankId").and_then(Value::as_str) == Some(id.as_str()))
            .cloned()
            .collect();
        questions.sort_by_key(|q| string_field(q, "id"));
        let related = |rows: &[Value]| rows.iter().filter(|r| r["bankId"] == id)
            .cloned().collect::<Vec<_>>();
        let events = related(&bundle.learning_events);
        let states = related(&bundle.question_states);
        let sessions = related(&bundle.exam_sessions);
        let exam_ids: HashSet<_> = sessions.iter().filter_map(|r| r["id"].as_str()).collect();
        let items: Vec<_> = bundle.exam_items.iter().filter(|r| r["examId"].as_str()
            .is_some_and(|key| exam_ids.contains(key))).collect();
        let raw = json!({
            "bank": bank, "questions": questions, "learningEvents": events,
            "questionStates": states, "examSessions": sessions,
            "examItems": items, "bankExamLinks": related(&bundle.bank_exam_links),
        });
        let updated_at = max_timestamp(
            std::iter::once(bank.get("updatedAt").and_then(Value::as_str).map(str::to_string))
                .chain(questions.iter().map(|q| {
                    q.get("updatedAt").and_then(Value::as_str).map(str::to_string)
                }))
                .chain(events.iter().map(|e| e["occurredAt"].as_str().map(str::to_string)))
                .chain(states.iter().map(|s| s["lastAnsweredAt"].as_str().map(str::to_string))),
        );
        out.push(EntitySnapshot {
            category: "bank",
            entity_id: id,
            title: string_field(bank, "name"),
            updated_at,
            hash: hash_value(&raw),
            fields: json!({
                "name": bank.get("name").cloned().unwrap_or(Value::Null),
                "description": bank.get("description").cloned().unwrap_or(Value::Null),
                "questionCount": raw["questions"].as_array().map(Vec::len).unwrap_or(0),
                "officialVersion": bank["officialVersion"],
                "answeredCount": states.iter().filter(|s| s["attemptsCount"].as_u64().unwrap_or(0) > 0).count(),
                "favoriteCount": states.iter().filter(|s| s["isFavorite"] == true).count(),
                "noteCount": questions.iter().filter(|q| q["userNote"].as_str().is_some_and(|v| !v.is_empty())).count(),
                "learningEventCount": raw["learningEvents"].as_array().map(Vec::len),
                "examCount": raw["examSessions"].as_array().map(Vec::len),
            }),
            raw,
        });
    }

    for row in &bundle.countdowns {
        let id = string_field(row, "id");
        if id.is_empty() {
            continue;
        }
        out.push(EntitySnapshot {
            category: "countdown",
            entity_id: id,
            title: string_field(row, "title"),
            updated_at: max_timestamp([
                row.get("updatedAt").and_then(Value::as_str).map(str::to_string),
                row.get("createdAt").and_then(Value::as_str).map(str::to_string),
            ]),
            hash: hash_value(row),
            fields: row.clone(),
            raw: row.clone(),
        });
    }

    if let Some(schedule) = &bundle.schedule {
        for row in array(schedule, "courses") {
            let id = format!(
                "{}|{}|{}|{}",
                string_field(&row, "academicYear"),
                string_field(&row, "termCode"),
                string_field(&row, "source"),
                string_field(&row, "courseId")
            );
            out.push(EntitySnapshot {
                category: "schedule_course",
                entity_id: id,
                title: string_field(&row, "name"),
                updated_at: None,
                hash: hash_value(&row),
                fields: row.clone(),
                raw: row,
            });
        }
        for row in array(schedule, "unscheduledCourses") {
            let id = format!(
                "{}|{}|{}",
                string_field(&row, "academicYear"),
                string_field(&row, "termCode"),
                string_field(&row, "courseId")
            );
            out.push(EntitySnapshot {
                category: "schedule_unscheduled",
                entity_id: id,
                title: string_field(&row, "name"),
                updated_at: None,
                hash: hash_value(&row),
                fields: row.clone(),
                raw: row,
            });
        }
    }

    if let Some(exams) = &bundle.exams {
        for row in array(exams, "items") {
            let id = format!(
                "{}|{}|{}|{}",
                string_field(&row, "academicYear"),
                string_field(&row, "termCode"),
                string_field(&row, "examTypeId"),
                string_field(&row, "examId")
            );
            let title = row
                .get("examName")
                .and_then(Value::as_str)
                .filter(|v| !v.trim().is_empty())
                .or_else(|| row.get("courseName").and_then(Value::as_str))
                .unwrap_or("考试安排")
                .to_string();
            out.push(EntitySnapshot {
                category: "campus_exam",
                entity_id: id,
                title,
                updated_at: None,
                hash: hash_value(&row),
                fields: row.clone(),
                raw: row,
            });
        }
    }

    if let Some(tasks) = &bundle.tasks {
        for row in array(tasks, "items") {
            let id = string_field(&row, "taskId");
            if id.is_empty() {
                continue;
            }
            out.push(EntitySnapshot {
                category: "task",
                entity_id: id,
                title: string_field(&row, "title"),
                updated_at: None,
                hash: hash_value(&row),
                fields: row.clone(),
                raw: row,
            });
        }
    }

    if let Some(prefs) = bundle.preferences.as_ref().and_then(Value::as_object) {
        for key in [NAV_MOBILE_PREF_KEY, NAV_DESKTOP_PREF_KEY] {
            let Some(val) = prefs.get(key) else {
                continue;
            };
            let parsed = parse_navigation_pref_value(val, 0, None);
            if !matches!(parsed.state.as_str(), "valid" | "unsupported") {
                continue;
            }
            let summary = format_pinned_summary(Some(&parsed.pinned));
            out.push(EntitySnapshot {
                category: "navigation_layout",
                entity_id: key.to_string(),
                title: navigation_pref_title(key).to_string(),
                updated_at: None,
                hash: hash_value(val),
                fields: json!({ "navigationLayout": summary }),
                raw: val.clone(),
            });
        }
    }

    out
}

fn summarize_bundle(bundle: &super::models::CloudSyncBundle) -> CloudSpaceDataSummary {
    let tasks = bundle
        .tasks
        .as_ref()
        .map(|t| array(t, "items"))
        .unwrap_or_default();
    let schedule = bundle.schedule.as_ref();
    let exams = bundle.exams.as_ref();
    let schedule_courses = schedule.map(|s| array(s, "courses").len()).unwrap_or(0);
    let schedule_unscheduled_courses = schedule
        .map(|s| array(s, "unscheduledCourses").len())
        .unwrap_or(0);
    let campus_exams = exams.map(|e| array(e, "items").len()).unwrap_or(0);
    CloudSpaceDataSummary {
        banks: bundle.banks.len(),
        questions: bundle.questions.len(),
        countdowns: bundle.countdowns.len(),
        schedule_courses,
        schedule_unscheduled_courses,
        campus_exams,
        tasks: tasks.len(),
        tasks_pending: tasks
            .iter()
            .filter(|t| t.get("status").and_then(Value::as_str) == Some("pending"))
            .count(),
        tasks_overdue: tasks
            .iter()
            .filter(|t| t.get("status").and_then(Value::as_str) == Some("overdue"))
            .count(),
        tasks_completed: tasks
            .iter()
            .filter(|t| t.get("status").and_then(Value::as_str) == Some("completed"))
            .count(),
    }
}

fn diff_fields(local: &Value, remote: &Value) -> Vec<LoginReviewField> {
    let Some(local_obj) = local.as_object() else {
        return if local == remote {
            Vec::new()
        } else {
            vec![LoginReviewField {
                field: "content".to_string(),
                local: local.clone(),
                remote: remote.clone(),
            }]
        };
    };
    let remote_obj = remote.as_object();
    let mut keys = BTreeSet::new();
    keys.extend(local_obj.keys().cloned());
    if let Some(remote_obj) = remote_obj {
        keys.extend(remote_obj.keys().cloned());
    }
    let mut fields = Vec::new();
    for key in keys {
        let local_value = local_obj.get(&key).cloned().unwrap_or(Value::Null);
        let remote_value = remote_obj
            .and_then(|object| object.get(&key))
            .cloned()
            .unwrap_or(Value::Null);
        if local_value != remote_value {
            fields.push(LoginReviewField {
                field: key,
                local: local_value,
                remote: remote_value,
            });
            if fields.len() >= 24 {
                break;
            }
        }
    }
    fields
}

// 重装或不同设备下载会产生不同的本机 ID。旧版只把来源摘要保存在题库 ID 前缀里。
fn official_origin(entity: &EntitySnapshot) -> Option<String> {
    if entity.category != "bank" { return None; }
    if let Some(item) = entity.raw["bank"]["officialItemId"].as_str().filter(|s| !s.is_empty()) {
        let origin = format!("{}/{item}", active_school_manifest().school_id);
        return Some(hex_sha256(origin.as_bytes())[..24].to_owned());
    }
    let (legacy, _) = entity.entity_id.strip_prefix("official_")?.split_once('_')?;
    (legacy.len() == 24 && legacy.bytes().all(|b| b.is_ascii_hexdigit())).then(|| legacy.to_owned())
}

fn official_groups(entities: &[EntitySnapshot]) -> HashMap<String, Vec<&EntitySnapshot>> {
    let mut groups = HashMap::new();
    for entity in entities {
        if let Some(origin) = official_origin(entity) {
            groups.entry(origin).or_insert_with(Vec::new).push(entity);
        }
    }
    groups
}

fn compare_entities(
    local: &[EntitySnapshot],
    remote: &[EntitySnapshot],
    source_space: &str,
    include_remote_only: bool,
    remote_only_source_space: Option<&str>,
    default_local_only_recommendation: Option<&str>,
) -> (Vec<LoginReviewItem>, Vec<(String, String)>) {
    let remote_map: HashMap<(&str, &str), &EntitySnapshot> = remote
        .iter()
        .map(|entity| ((entity.category, entity.entity_id.as_str()), entity))
        .collect();
    let local_keys: HashSet<(&str, &str)> = local
        .iter()
        .map(|entity| (entity.category, entity.entity_id.as_str()))
        .collect();
    let mut items = Vec::new();
    let mut identical = Vec::new();
    let local_groups = official_groups(local);
    let remote_groups = official_groups(remote);
    let mut paired = HashSet::new();
    let local_only_rec = default_local_only_recommendation.unwrap_or(if source_space == "local" {
        "skip"
    } else {
        "keep_local"
    });
    let mut push = |entity: &EntitySnapshot,
                    status: &str,
                    remote_entity: Option<&EntitySnapshot>,
                    recommended: &str| {
        items.push(LoginReviewItem {
            item_id: format!("{}:{}:{}", source_space, entity.category, entity.entity_id),
            category: entity.category.to_string(),
            entity_id: entity.entity_id.clone(),
            remote_entity_id: remote_entity.filter(|other| other.entity_id != entity.entity_id)
                .map(|other| other.entity_id.clone()),
            same_official_source: remote_entity.is_none_or(|other| other.entity_id != entity.entity_id)
                && official_origin(entity).is_some_and(|key| remote_groups.contains_key(&key)),
            title: entity.title.clone(),
            source_space: source_space.to_string(),
            status: status.to_string(),
            local_updated_at: entity.updated_at.clone(),
            remote_updated_at: remote_entity.and_then(|value| value.updated_at.clone()),
            local_hash: Some(entity.hash.clone()),
            remote_hash: remote_entity.map(|value| value.hash.clone()),
            fields: remote_entity
                .map(|value| diff_fields(&entity.fields, &value.fields))
                .unwrap_or_default(),
            recommended: recommended.to_string(),
        });
    };

    for entity in local {
        match remote_map.get(&(entity.category, entity.entity_id.as_str())) {
            None => {
                let counterpart = official_origin(entity).and_then(|key| {
                    let [other] = remote_groups.get(&key)?.as_slice() else { return None; };
                    (local_groups.get(&key)?.len() == 1
                        && !local_keys.contains(&("bank", other.entity_id.as_str()))).then_some(*other)
                });
                if let Some(other) = counterpart {
                    paired.insert(other.entity_id.as_str());
                    push(entity, "different", Some(other), "skip");
                } else {
                    push(entity, "local_only", None, local_only_rec);
                }
            }
            Some(remote_entity) if remote_entity.hash == entity.hash => {
                identical.push((entity.category.to_string(), entity.entity_id.clone()));
            }
            Some(remote_entity) => push(entity, "different", Some(remote_entity), "skip"),
        }
    }

    if include_remote_only {
        let remote_space = remote_only_source_space.unwrap_or(source_space);
        for entity in remote {
            if local_keys.contains(&(entity.category, entity.entity_id.as_str()))
                || (entity.category == "bank" && paired.contains(entity.entity_id.as_str())) {
                continue;
            }
            items.push(LoginReviewItem {
                item_id: format!("{}:{}:{}", remote_space, entity.category, entity.entity_id),
                category: entity.category.to_string(),
                entity_id: entity.entity_id.clone(),
                remote_entity_id: None,
                same_official_source: official_origin(entity).is_some_and(|key| local_groups.contains_key(&key)),
                title: entity.title.clone(),
                source_space: remote_space.to_string(),
                status: "remote_only".to_string(),
                local_updated_at: None,
                remote_updated_at: entity.updated_at.clone(),
                local_hash: None,
                remote_hash: Some(entity.hash.clone()),
                fields: Vec::new(),
                recommended: "use_remote".to_string(),
            });
        }
    }

    (items, identical)
}

fn bundle_fingerprint(
    local: &super::models::CloudSyncBundle,
    guest: &super::models::CloudSyncBundle,
) -> String {
    let mut local = local.clone();
    let mut guest = guest.clone();
    local.exported_at.clear();
    guest.exported_at.clear();
    local.device_id.clear();
    guest.device_id.clear();
    hash_value(&json!({ "local": local, "guest": guest }))
}

fn empty_bundle(source: &super::models::CloudSyncBundle) -> super::models::CloudSyncBundle {
    super::models::CloudSyncBundle {
        schema_version: CLOUD_BUNDLE_SCHEMA_VERSION,
        school_id: source.school_id.clone(),
        exported_at: source.exported_at.clone(),
        device_id: source.device_id.clone(),
        question_bank_included: Some(true),
        banks: Vec::new(),
        questions: Vec::new(),
        bank_exam_links: Vec::new(),
        learning_events: Vec::new(),
        question_states: Vec::new(),
        exam_sessions: Vec::new(),
        exam_items: Vec::new(),
        countdowns: Vec::new(),
        schedule: None,
        exams: None,
        tasks: None,
        electricity_summary: None,
        library_seat_summary: None,
        preferences: None,
    }
}

fn find_entity(
    source: &super::models::CloudSyncBundle,
    category: &str,
    entity_id: &str,
) -> Option<EntitySnapshot> {
    collect_entities(source)
        .into_iter()
        .find(|entity| entity.category == category && entity.entity_id == entity_id)
}

fn fresh_key(prefix: &str) -> String {
    format!("{}_{:016x}", prefix, rand::random::<u64>())
}

fn clone_entity_key(row: &mut Value, key: &str, title_key: &str) {
    let new_id = fresh_key("copy");
    row[key] = json!(new_id);
    if let Some(title) = row.get(title_key).and_then(Value::as_str) {
        row[title_key] = json!(format!("{title}（副本）"));
    }
}

fn mini_bundle_for_entity(
    source: &super::models::CloudSyncBundle,
    category: &str,
    entity_id: &str,
    clone_keys: bool,
) -> Result<super::models::CloudSyncBundle, String> {
    let entity = find_entity(source, category, entity_id)
        .ok_or_else(|| "待合并的实体不存在".to_string())?;
    let mut bundle = empty_bundle(source);
    match category {
        "bank" => {
            if let Some(bank) = entity.raw.get("bank").cloned() {
                bundle.banks.push(bank);
            }
            bundle.questions = array(&entity.raw, "questions");
            bundle.learning_events = array(&entity.raw, "learningEvents");
            bundle.question_states = array(&entity.raw, "questionStates");
            bundle.exam_sessions = array(&entity.raw, "examSessions");
            bundle.exam_items = array(&entity.raw, "examItems");
            bundle.bank_exam_links = array(&entity.raw, "bankExamLinks");
        }
        "countdown" => bundle.countdowns.push(entity.raw.clone()),
        "schedule_course" | "schedule_unscheduled" => {
            let mut row = entity.raw.clone();
            if clone_keys {
                clone_entity_key(&mut row, "courseId", "name");
            }
            let year = string_field(&row, "academicYear");
            let term = string_field(&row, "termCode");
            let terms = source
                .schedule
                .as_ref()
                .map(|section| {
                    array(section, "terms")
                        .into_iter()
                        .filter(|item| {
                            string_field(item, "academicYear") == year
                                && string_field(item, "termCode") == term
                        })
                        .collect::<Vec<_>>()
                })
                .unwrap_or_default();
            bundle.schedule = Some(if category == "schedule_course" {
                json!({
                    "terms": terms,
                    "courses": [row],
                    "unscheduledCourses": [],
                    "hidden": [],
                    "settings": null
                })
            } else {
                json!({
                    "terms": terms,
                    "courses": [],
                    "unscheduledCourses": [row],
                    "hidden": [],
                    "settings": null
                })
            });
        }
        "campus_exam" => {
            let mut row = entity.raw.clone();
            if clone_keys {
                clone_entity_key(&mut row, "examId", "examName");
            }
            let year = string_field(&row, "academicYear");
            let term = string_field(&row, "termCode");
            let exam_type = string_field(&row, "examTypeId");
            let terms = source
                .exams
                .as_ref()
                .map(|section| {
                    array(section, "terms")
                        .into_iter()
                        .filter(|item| {
                            string_field(item, "academicYear") == year
                                && string_field(item, "termCode") == term
                                && string_field(item, "examTypeId") == exam_type
                        })
                        .collect::<Vec<_>>()
                })
                .unwrap_or_default();
            bundle.exams = Some(json!({ "terms": terms, "items": [row] }));
        }
        "task" => {
            let mut row = entity.raw.clone();
            if clone_keys {
                clone_entity_key(&mut row, "taskId", "title");
            }
            bundle.tasks = Some(json!({
                "items": [row],
                "ignoredTasks": [],
                "ignoredCourses": []
            }));
        }
        "navigation_layout" => {
            if clone_keys {
                return Err("导航布局不支持保留双份，请选择保留本机或采用云端".to_string());
            }
            let mut map = serde_json::Map::new();
            map.insert(entity_id.to_string(), entity.raw.clone());
            bundle.preferences = Some(Value::Object(map));
        }
        _ => return Err("不支持的核对数据类型".to_string()),
    }
    Ok(bundle)
}

fn upsert_navigation_preference_on_tx(
    tx: &rusqlite::Transaction<'_>,
    space: &str,
    pref_key: &str,
    value: &Value,
    updated_at: &str,
) -> Result<(), String> {
    if !is_navigation_pref_key(pref_key) || is_local_only_pref_key(pref_key) {
        return Err("不支持的导航布局偏好键".to_string());
    }
    if !is_valid_navigation_pref_value(value) {
        return Err("待应用的导航布局格式无效".to_string());
    }
    let ts = if updated_at.trim().is_empty() {
        now_iso_shanghai()
    } else {
        updated_at.to_string()
    };
    tx.execute(
        "INSERT INTO app_preferences (owner_space_id, pref_key, value_json, revision, updated_at)
         VALUES (?1, ?2, ?3, 1, ?4)
         ON CONFLICT(owner_space_id, pref_key) DO UPDATE SET
             value_json = excluded.value_json,
             revision = app_preferences.revision + 1,
             updated_at = excluded.updated_at",
        params![space, pref_key, value.to_string(), ts],
    )
    .map_err(|e| format!("更新导航布局偏好失败：{e}"))?;
    Ok(())
}

fn delete_entity_on_tx(
    tx: &rusqlite::Transaction<'_>,
    space: &str,
    category: &str,
    entity_id: &str,
) -> Result<(), String> {
    match category {
        "bank" => {
            for table in ["qb_learning_events", "qb_question_states", "qb_exam_sessions", "qb_practice_sessions", "qb_review_logs"] {
                tx.execute(&format!("DELETE FROM {table} WHERE owner_space_id=?1 AND bank_id=?2"),
                    params![space, entity_id]).map_err(|e| e.to_string())?;
            }
            tx.execute(
                "DELETE FROM qb_bank_exam_links WHERE owner_space_id = ?1 AND bank_id = ?2",
                params![space, entity_id],
            )
            .map_err(|e| e.to_string())?;
            tx.execute(
                "DELETE FROM qb_questions WHERE owner_space_id = ?1 AND bank_id = ?2",
                params![space, entity_id],
            )
            .map_err(|e| e.to_string())?;
            tx.execute(
                "DELETE FROM qb_banks WHERE owner_space_id = ?1 AND id = ?2",
                params![space, entity_id],
            )
            .map_err(|e| e.to_string())?;
        }
        "countdown" => {
            tx.execute(
                "DELETE FROM countdown_items WHERE owner_space_id = ?1 AND id = ?2",
                params![space, entity_id],
            )
            .map_err(|e| e.to_string())?;
        }
        "schedule_course" => {
            let parts: Vec<&str> = entity_id.splitn(4, '|').collect();
            if parts.len() == 4 {
                tx.execute(
                    "DELETE FROM schedule_courses
                     WHERE owner_space_id = ?1 AND academic_year = ?2 AND term_code = ?3
                       AND source = ?4 AND course_id = ?5",
                    params![space, parts[0], parts[1], parts[2], parts[3]],
                )
                .map_err(|e| e.to_string())?;
            }
        }
        "schedule_unscheduled" => {
            let parts: Vec<&str> = entity_id.splitn(3, '|').collect();
            if parts.len() == 3 {
                tx.execute(
                    "DELETE FROM schedule_unscheduled_courses
                     WHERE owner_space_id = ?1 AND academic_year = ?2 AND term_code = ?3 AND course_id = ?4",
                    params![space, parts[0], parts[1], parts[2]],
                )
                .map_err(|e| e.to_string())?;
            }
        }
        "campus_exam" => {
            let parts: Vec<&str> = entity_id.splitn(4, '|').collect();
            if parts.len() == 4 {
                tx.execute(
                    "DELETE FROM exam_items
                     WHERE owner_space_id = ?1 AND academic_year = ?2 AND term_code = ?3
                       AND exam_type_id = ?4 AND exam_id = ?5",
                    params![space, parts[0], parts[1], parts[2], parts[3]],
                )
                .map_err(|e| e.to_string())?;
            }
        }
        "task" => {
            tx.execute(
                "DELETE FROM task_items WHERE owner_space_id = ?1 AND sync_scope = 'full' AND task_id = ?2",
                params![space, entity_id],
            )
            .map_err(|e| e.to_string())?;
        }
        "navigation_layout" => {
            tx.execute(
                "DELETE FROM app_preferences WHERE owner_space_id = ?1 AND pref_key = ?2",
                params![space, entity_id],
            )
            .map_err(|e| e.to_string())?;
        }
        _ => {}
    }
    Ok(())
}

const OWNER_SPACE_TABLES: &[&str] = &[
    "task_local_actions",
    "qb_review_logs",
    "qb_exam_sessions",
    "qb_practice_sessions",
    "qb_learning_events",
    "qb_question_states",
    "qb_bank_exam_links",
    "qb_questions",
    "qb_banks",
    "countdown_items",
    "schedule_settings",
    "schedule_period_times",
    "schedule_courses",
    "schedule_unscheduled_courses",
    "schedule_hidden_courses",
    "schedule_pending_diffs",
    "schedule_attempts",
    "schedule_terms",
    "exam_items",
    "exam_terms",
    "task_sync_meta",
    "task_items",
    "task_ignored_tasks",
    "task_ignored_courses",
    "campus_snapshots",
    "app_preferences",
    "sync_outbox",
    "sync_conflicts",
    "sync_state",
];

fn clear_owner_space_on_tx(
    tx: &rusqlite::Transaction<'_>,
    space: &str,
) -> Result<(), String> {
    if crate::shared::db::active_owner_space_id(tx)? != space {
        return Err("账号已切换，请重新确认".into());
    }
    if pending_count(tx, space, &review_prefs())? > 0 {
        return Err("仍有未同步的数据，请先同步或选择保留在本机".into());
    }
    for table in OWNER_SPACE_TABLES {
        tx.execute(
            &format!("DELETE FROM {table} WHERE owner_space_id = ?1"),
            [space],
        )
        .map_err(|e| format!("清理账号本地空间 {table} 失败：{e}"))?;
    }
    Ok(())
}

pub(crate) fn pending_count(
    conn: &Connection, space: &str, prefs: &CloudSyncScopePreferences,
) -> Result<usize, String> {
    sync_plan(conn, space, prefs).map(|(count, _)| count)
}

pub(super) fn sync_plan(
    conn: &Connection, space: &str, prefs: &CloudSyncScopePreferences,
) -> Result<(usize, super::models::CloudSyncPlan), String> {
    let outstanding: i64 = conn.query_row(
        "SELECT COUNT(*) FROM sync_outbox WHERE owner_space_id=?1
         AND status IN ('pending','failed','sending')", [space], |row| row.get(0)
    ).map_err(|e| e.to_string())?;
    let bundle = build_full_whitelist_bundle_for_space_on_conn(conn, space, prefs)?;
    let index = delta::load(conn, space)?.unwrap_or_default();
    let payload = json!(bundle);
    let mut plan = super::packager::upload_summary(&payload);
    if prefs.question_bank && !index.is_empty() {
        plan.eligible_progress = bundle.learning_events.iter().filter(|event| {
            !index.get("learningEvents").is_some_and(|rows| rows.contains_key(&json!([event["eventId"]]).to_string()))
                && delta::event_has_synced_question(&index, event["bankId"].as_str().unwrap_or(""),
                    event["questionId"].as_str().unwrap_or(""), event["eventType"].as_str().unwrap_or(""))
        }).count();
    }
    let (_, patch) = delta::changes(&payload, index, None, prefs.exams)?;
    let mut pending = 0;
    if let Some(patch) = patch {
        plan.progress_only = plan.eligible_progress > 0
            && patch["upsert"]["learningEvents"].as_array().map_or(0, Vec::len) == plan.eligible_progress
            && patch["upsert"].as_object().is_some_and(|m| m.keys().all(|k|
                matches!(k.as_str(), "learningEvents" | "questionStates")))
            && patch["remove"].as_object().is_some_and(|m| m.is_empty())
            && patch["values"].as_object().is_some_and(|m| m.is_empty());
        for kind in ["upsert", "remove"] {
            for entries in patch[kind].as_object().into_iter().flat_map(|o| o.values()) {
                pending += entries.as_array().map_or(0, Vec::len);
            }
        }
        if let Some(vals) = patch["values"].as_object() {
            for (k, v) in vals {
                if k == "preferences" {
                    pending += v.as_object().map_or(1, serde_json::Map::len);
                } else {
                    pending += 1;
                }
            }
        }
    }
    Ok((pending.max(outstanding.max(0) as usize), plan))
}

const GUEST_CLEARABLE_TABLES: &[&str] = &[
    "task_local_actions",
    "qb_review_logs",
    "qb_exam_sessions",
    "qb_practice_sessions",
    "qb_learning_events",
    "qb_question_states",
    "qb_bank_exam_links",
    "qb_questions",
    "qb_banks",
    "countdown_items",
    "schedule_settings",
    "schedule_period_times",
    "schedule_courses",
    "schedule_unscheduled_courses",
    "schedule_hidden_courses",
    "schedule_pending_diffs",
    "schedule_attempts",
    "schedule_terms",
    "exam_items",
    "exam_terms",
    "task_sync_meta",
    "task_items",
    "task_ignored_tasks",
    "task_ignored_courses",
    "campus_snapshots",
];

fn clear_guest_business_data_on_tx(tx: &rusqlite::Transaction<'_>) -> Result<(), String> {
    for table in GUEST_CLEARABLE_TABLES {
        tx.execute(
            &format!("DELETE FROM {table} WHERE owner_space_id = 'local'"),
            [],
        )
        .map_err(|e| format!("清理本机游客数据 {table} 失败：{e}"))?;
    }
    tx.execute(
        "DELETE FROM app_preferences
         WHERE owner_space_id = 'local'
           AND pref_key IN (?1, ?2)",
        params![NAV_MOBILE_PREF_KEY, NAV_DESKTOP_PREF_KEY],
    )
    .map_err(|e| format!("清理本机游客导航偏好失败：{e}"))?;
    Ok(())
}

/// 迁移游客课表课程时，若目标账号尚无课表作息设置则一并迁移，避免开学日期与节次时间丢失。
fn migrate_guest_schedule_meta_if_missing_on_tx(
    tx: &rusqlite::Transaction<'_>,
    space: &str,
) -> Result<(), String> {
    let target_has_settings: bool = tx
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM schedule_settings WHERE owner_space_id = ?1)",
            [space],
            |r| r.get(0),
        )
        .unwrap_or(false);
    if !target_has_settings {
        tx.execute(
            "UPDATE OR IGNORE schedule_settings SET owner_space_id = ?1 WHERE owner_space_id = 'local'",
            [space],
        )
        .map_err(|e| format!("迁移课表学期设置失败：{e}"))?;
        tx.execute(
            "UPDATE OR IGNORE schedule_period_times SET owner_space_id = ?1 WHERE owner_space_id = 'local'",
            [space],
        )
        .map_err(|e| format!("迁移课表节次时间失败：{e}"))?;
    }
    tx.execute(
        "UPDATE OR IGNORE schedule_hidden_courses SET owner_space_id = ?1 WHERE owner_space_id = 'local'",
        [space],
    )
    .map_err(|e| format!("迁移隐藏课程设置失败：{e}"))?;
    Ok(())
}

fn migrate_guest_task_aux_on_tx(
    tx: &rusqlite::Transaction<'_>,
    space: &str,
    task_id: &str,
) -> Result<(), String> {
    tx.execute(
        "UPDATE OR IGNORE task_local_actions SET owner_space_id = ?1
         WHERE owner_space_id = 'local' AND task_id = ?2",
        params![space, task_id],
    )
    .map_err(|e| format!("迁移待办跳转链接失败：{e}"))?;
    Ok(())
}

pub fn prepare_login_review_on_conn(
    conn: &Connection,
    user_id: &str,
    owner_space_id: &str,
    guest_only: bool,
    remote_head_version: u64,
    remote_file_id: Option<String>,
    remote_bundle: Option<super::models::CloudSyncBundle>,
) -> Result<(PreparedReview, CloudSpaceDataSummary, CloudSpaceDataSummary), String> {
    let mode = if guest_only {
        ReviewMode::GuestOnly
    } else {
        ReviewMode::AccountOnly
    };
    let (prepared, local_summary, guest_summary, _) = prepare_login_review_mode_on_conn(
        conn,
        user_id,
        owner_space_id,
        mode,
        remote_head_version,
        remote_file_id,
        remote_bundle,
    )?;
    Ok((prepared, local_summary, guest_summary))
}

pub fn prepare_login_review_mode_on_conn(
    conn: &Connection,
    user_id: &str,
    owner_space_id: &str,
    mode: ReviewMode,
    remote_head_version: u64,
    remote_file_id: Option<String>,
    remote_bundle: Option<super::models::CloudSyncBundle>,
) -> Result<
    (
        PreparedReview,
        CloudSpaceDataSummary,
        CloudSpaceDataSummary,
        Option<CloudSpaceDataSummary>,
    ),
    String,
> {
    let prefs = review_prefs();
    let local_bundle =
        build_full_whitelist_bundle_for_space_on_conn(conn, owner_space_id, &prefs)?;
    let guest_bundle = build_full_whitelist_bundle_for_space_on_conn(conn, "local", &prefs)?;
    let sync_prefs = load_cloud_preferences_on_conn(conn)?;
    let mut local_entities = collect_entities(&local_bundle);
    let mut remote_entities = remote_bundle
        .as_ref()
        .map(collect_entities)
        .unwrap_or_default();
    let mut guest_entities = collect_entities(&guest_bundle);
    if mode == ReviewMode::AccountOnly && !sync_prefs.preferences {
        local_entities.retain(|entity| entity.category != "navigation_layout");
        remote_entities.retain(|entity| entity.category != "navigation_layout");
    }

    let mut identical_guest_remote = Vec::new();
    let items = match mode {
        ReviewMode::GuestOnly => {
            compare_entities(&guest_entities, &local_entities, "local", false, None, Some("skip")).0
        }
        ReviewMode::AccountOnly => {
            compare_entities(&local_entities, &remote_entities, "account", true, None, Some("keep_local")).0
        }
        ReviewMode::Unified => {
            if remote_bundle.is_none() {
                // 场景 1：云端尚无备份，直接呈现本机游客空间待迁入内容（默认推荐迁入）。
                compare_entities(
                    &guest_entities,
                    &local_entities,
                    "local",
                    false,
                    None,
                    Some("keep_local"),
                )
                .0
            } else if local_entities.is_empty() && !guest_entities.is_empty() {
                // 场景 2：账号本机为空、游客空间有数据、云端也有备份 -> 直接将游客空间与云端备份一次统筹比对。
                if !sync_prefs.preferences {
                    guest_entities.retain(|entity| entity.category != "navigation_layout");
                    remote_entities.retain(|entity| entity.category != "navigation_layout");
                }
                let (compared, identical) = compare_entities(
                    &guest_entities,
                    &remote_entities,
                    "local",
                    true,
                    Some("account"),
                    Some("keep_local"),
                );
                identical_guest_remote = identical;
                compared
            } else {
                // 场景 2b / 4：账号本机已有数据（可能同时存在游客数据）-> 先比账号本机与云端，再补充游客空间待处理项。
                if !sync_prefs.preferences {
                    local_entities.retain(|entity| entity.category != "navigation_layout");
                    remote_entities.retain(|entity| entity.category != "navigation_layout");
                }
                let (mut account_items, _) = compare_entities(
                    &local_entities,
                    &remote_entities,
                    "account",
                    true,
                    None,
                    Some("keep_local"),
                );
                if !guest_entities.is_empty() {
                    let (mut guest_items, _) = compare_entities(
                        &guest_entities,
                        &local_entities,
                        "local",
                        false,
                        None,
                        Some("keep_local"),
                    );
                    // 这些游客项的对照方是本机账号，并不代表云端也有同一条记录。
                    let remote_origins = official_groups(&remote_entities);
                    for item in &mut guest_items {
                        item.remote_hash = None;
                        if item.category == "bank" && item.status == "local_only" {
                            item.same_official_source |= guest_entities.iter()
                                .find(|e| e.category == "bank" && e.entity_id == item.entity_id)
                                .and_then(official_origin).is_some_and(|key| remote_origins.contains_key(&key));
                        }
                    }
                    account_items.extend(guest_items);
                }
                account_items
            }
        }
    };

    let local_summary = summarize_bundle(&local_bundle);
    let guest_summary = summarize_bundle(&guest_bundle);
    let remote_summary = remote_bundle.as_ref().map(summarize_bundle);
    let local_fingerprint = bundle_fingerprint(&local_bundle, &guest_bundle);
    let now = Instant::now();
    let prepared = PreparedReview {
        user_id: user_id.to_string(),
        owner_space_id: owner_space_id.to_string(),
        mode,
        remote_head_version,
        remote_file_id,
        guest_only: mode == ReviewMode::GuestOnly,
        local_bundle,
        remote_bundle,
        guest_bundle,
        local_fingerprint,
        identical_guest_remote,
        items,
        expires_at: now + Duration::from_secs(PREVIEW_TTL_SECONDS),
    };
    Ok((prepared, local_summary, guest_summary, remote_summary))
}

pub async fn prepare_login_review(state: &AppState, guest_only: bool) -> ApiResponse<LoginReviewPreview> {
    let mode = if guest_only {
        ReviewMode::GuestOnly
    } else {
        ReviewMode::AccountOnly
    };
    prepare_login_review_with_mode(state, mode).await
}

pub async fn prepare_login_review_with_mode(
    state: &AppState,
    mode: ReviewMode,
) -> ApiResponse<LoginReviewPreview> {
    let session = match current_session(state).await {
        Ok(session) => session,
        Err(message) => return ApiResponse::validation_error(message),
    };
    let mut remote_bundle = None;
    let mut remote_file_id = None;
    let mut remote_head_version = 0;
    if mode != ReviewMode::GuestOnly {
        let status = service::get_status(state, true).await;
        let Some(overview) = status.data else {
            return ApiResponse::err(status.code, status.message);
        };
        let Some(version) = overview.remote_cloud_version else {
            return ApiResponse::validation_error("无法确认云端版本，已保留本机数据");
        };
        remote_head_version = version;
        if let Some(backup) = overview.backups.iter().max_by_key(|b| b.version) {
            remote_file_id = Some(backup.file_id.clone());
            match service::verified_bundle(state, &overview, backup, version).await {
                Ok(bundle) => remote_bundle = Some(bundle),
                Err(error) => return ApiResponse::err(error.code, error.message),
            }
        }
    }
    let user_id_for_read = session.user_id.clone();
    let owner_space_for_read = session.owner_space_id.clone();
    let remote_file_id_for_read = remote_file_id.clone();
    let (prepared, local_summary, guest_summary, remote_summary) = match state
        .db
        .read(move |conn| {
            prepare_login_review_mode_on_conn(
                conn,
                &user_id_for_read,
                &owner_space_for_read,
                mode,
                remote_head_version,
                remote_file_id_for_read,
                remote_bundle,
            )
        })
        .await
    {
        Ok(value) => value,
        Err(error) => return ApiResponse::internal_error(error),
    };
    let token = format!("{:032x}", rand::random::<u128>());
    let items = prepared.items.clone();
    if let Ok(mut map) = previews().lock() {
        map.clear();
        map.insert(token.clone(), prepared);
    }
    ApiResponse::ok(
        LoginReviewPreview {
            token,
            user_id: session.user_id,
            owner_space_id: session.owner_space_id,
            mode: Some(mode.as_str().to_string()),
            remote_head_version,
            remote_file_id,
            generated_at: now_iso_shanghai(),
            local_summary,
            guest_summary,
            remote_summary,
            items,
        },
        "已生成登录数据核对预览",
    )
}

fn take_preview(token: &str) -> Result<PreparedReview, String> {
    let mut map = previews()
        .lock()
        .map_err(|_| "登录核对状态不可用".to_string())?;
    let prepared = map
        .remove(token)
        .ok_or_else(|| "登录核对已过期或已失效，请重新核对".to_string())?;
    if Instant::now() > prepared.expires_at {
        return Err("登录核对已过期，请重新核对".to_string());
    }
    Ok(prepared)
}

// 在同一事务内建立已核对版本，不能将本机独有、未选中或恢复时重命名的记录误作已上传。
pub fn confirm_version(
    tx: &rusqlite::Transaction<'_>,
    space: &str,
    remote: &super::models::CloudSyncBundle,
    version: u64,
    resolution: &str,
    restored: bool,
    restored_entities: &[(String, String)],
) -> Result<(), String> {
    if crate::shared::db::active_owner_space_id(tx)? != space {
        return Err("账号已切换，请重新核对".into());
    }
    let mut prefs = review_prefs();
    prefs.exams = remote.exams.is_some();
    let user_sync_prefs = load_cloud_preferences_on_conn(tx)?;
    prefs.preferences = if restored {
        user_sync_prefs.preferences && remote.preferences.is_some()
    } else {
        remote.preferences.is_some()
    };
    let local = build_full_whitelist_bundle_for_space_on_conn(tx, space, &prefs)?;
    let (mut index, _) = delta::changes(&json!(remote), Default::default(), None, prefs.exams)?;
    let remote_pref_hashes = index.get("preferences").cloned();
    let (mut present, _) = delta::changes(&json!(local), Default::default(), None, prefs.exams)?;
    if restored {
        // 还原后日期、派生学习状态等以本机实际写入的格式为准。
        // 备份之后的学习事件也会生成题目状态，应与恢复点中的题目一起确认。
        if !remote.learning_events.is_empty() {
            if let Some(states) = present.get("questionStates") {
                let known = index.entry("questionStates".into()).or_default();
                for question in &remote.questions {
                    let id = json!([question["id"]]).to_string();
                    if let Some(hash) = states.get(&id) {
                        known.insert(id, hash.clone());
                    }
                }
            }
        }
        delta::retain_present(&mut present, &index);
        if !user_sync_prefs.preferences {
            present.remove("preferences");
        }
        index = present;
    } else {
        delta::retain_present(&mut index, &present);
        // 保留远端偏好各键的已确认基线哈希：选用远端时与本机哈希相等跳过重复上传，
        // 选用本机或保留本机独有布局键时与远端基线不等，下次普通同步准确上传改动。
        if let Some(remote_prefs) = remote_pref_hashes {
            index.insert("preferences".into(), remote_prefs);
        }
        let adopt = |index: &mut delta::RecordIndex, path: &str, key: String| {
            if let Some(hash) = present.get(path).and_then(|rows| rows.get(&key)) {
                index.entry(path.to_owned()).or_default().insert(key, hash.clone());
            }
        };
        for (category, entity_id) in restored_entities {
            match category.as_str() {
                "bank" => {
                    adopt(&mut index, "banks", json!([entity_id]).to_string());
                    adopt(&mut index, "bankExamLinks", json!([entity_id]).to_string());
                    for q in &remote.questions {
                        if q["bankId"].as_str() == Some(entity_id.as_str()) {
                            if let Some(qid) = q["id"].as_str() {
                                let key = json!([qid]).to_string();
                                adopt(&mut index, "questions", key.clone());
                                adopt(&mut index, "questionStates", key);
                            }
                        }
                    }
                    for ev in &remote.learning_events {
                        if ev["bankId"].as_str() == Some(entity_id.as_str()) {
                            if let Some(eid) = ev["eventId"].as_str() {
                                adopt(&mut index, "learningEvents", json!([eid]).to_string());
                            }
                        }
                    }
                    let mut exam_ids = HashSet::new();
                    for sess in &remote.exam_sessions {
                        if sess["bankId"].as_str() == Some(entity_id.as_str()) {
                            if let Some(sid) = sess["id"].as_str() {
                                exam_ids.insert(sid);
                                adopt(&mut index, "examSessions", json!([sid]).to_string());
                            }
                        }
                    }
                    for item in &remote.exam_items {
                        if let (Some(eid), Some(qid)) = (item["examId"].as_str(), item["questionId"].as_str()) {
                            if exam_ids.contains(eid) {
                                adopt(&mut index, "examItems", json!([eid, qid]).to_string());
                            }
                        }
                    }
                }
                "countdown" => adopt(&mut index, "countdowns", json!([entity_id]).to_string()),
                "schedule_course" => {
                    let parts: Vec<&str> = entity_id.splitn(4, '|').collect();
                    if parts.len() == 4 {
                        adopt(&mut index, "schedule.terms", json!([parts[0], parts[1]]).to_string());
                        adopt(&mut index, "schedule.courses", json!(parts).to_string());
                    }
                }
                "schedule_unscheduled" => {
                    let parts: Vec<&str> = entity_id.splitn(3, '|').collect();
                    if parts.len() == 3 {
                        adopt(&mut index, "schedule.terms", json!([parts[0], parts[1]]).to_string());
                        adopt(&mut index, "schedule.unscheduledCourses", json!(parts).to_string());
                    }
                }
                "campus_exam" => {
                    let parts: Vec<&str> = entity_id.splitn(4, '|').collect();
                    if parts.len() == 4 {
                        adopt(&mut index, "exams.terms", json!([parts[0], parts[1], parts[2]]).to_string());
                        adopt(&mut index, "exams.items", json!(parts).to_string());
                    }
                }
                "task" => adopt(&mut index, "tasks.items", json!([entity_id]).to_string()),
                "navigation_layout" => adopt(&mut index, "preferences", entity_id.clone()),
                _ => {}
            }
        }
    }
    delta::save(tx, space, &index)?;
    ensure_sync_state_row(tx, space)?;
    let now = now_iso_shanghai();
    tx.execute("UPDATE sync_state SET cloud_version=?1, last_payload_hash=NULL,
                updated_at=?2 WHERE owner_space_id=?3",
        params![version as i64, now, space]).map_err(|e| e.to_string())?;
    tx.execute("DELETE FROM sync_outbox WHERE owner_space_id=?1 AND entity_type='snapshot' AND base_revision<=?2",
        params![space, version as i64]).map_err(|e| e.to_string())?;
    tx.execute("UPDATE sync_conflicts SET status='resolved', resolution=?1, resolved_at=?2
                WHERE owner_space_id=?3 AND entity_type='cloud_snapshot' AND status='open'",
        params![resolution, now, space]).map_err(|e| e.to_string())?;
    Ok(())
}

pub fn apply_login_review_decisions_on_tx(
    tx: &rusqlite::Transaction<'_>,
    prepared: &PreparedReview,
    decisions: &[LoginMergeDecision],
) -> Result<(), String> {
    apply_login_review_decisions_with_options_on_tx(tx, prepared, decisions, false)
}

pub fn apply_login_review_decisions_with_options_on_tx(
    tx: &rusqlite::Transaction<'_>,
    prepared: &PreparedReview,
    decisions: &[LoginMergeDecision],
    clear_guest_after_apply: bool,
) -> Result<(), String> {
    let space = &prepared.owner_space_id;
    let prefs = review_prefs();
    let account = build_full_whitelist_bundle_for_space_on_conn(tx, space, &prefs)?;
    let guest = build_full_whitelist_bundle_for_space_on_conn(tx, "local", &prefs)?;
    if crate::shared::db::active_owner_space_id(tx)? != *space
        || bundle_fingerprint(&account, &guest) != prepared.local_fingerprint
    {
        return Err("账号或本机数据已发生变化，请重新核对".into());
    }
    let current_school = &active_school_manifest().school_id;
    if clear_guest_after_apply
        && (prepared.mode != ReviewMode::Unified
            || prepared.remote_bundle.is_none()
            || !prepared.items.iter().any(|item| item.remote_hash.is_some())
            || decisions.len() != prepared.items.len()
            || !prepared.items.iter().all(|item| {
                let expected = if item.remote_hash.is_some() { "use_remote" } else { "skip" };
                decisions.iter().any(|d| d.item_id == item.item_id && d.resolution == expected)
            }))
    {
        return Err("只有明确选择全部采用云端时才能清除游客数据，请重新核对".into());
    }
    let mut seen = HashSet::new();
    let mut replay = false;
    let mut restored_entities = Vec::new();
    let mut migrated_schedule_from_guest = false;
    let account_keys: HashSet<(String, String)> = collect_entities(&prepared.local_bundle)
        .into_iter()
        .map(|entity| (entity.category.to_string(), entity.entity_id))
        .collect();
    let remote_keys: HashSet<(String, String)> = prepared
        .remote_bundle
        .as_ref()
        .map(collect_entities)
        .unwrap_or_default()
        .into_iter()
        .map(|entity| (entity.category.to_string(), entity.entity_id))
        .collect();

    // 统一比对且账号空间为空时，自动采纳游客与云端完全一致的实体并移除游客侧重复副本。
    if !prepared.identical_guest_remote.is_empty() {
        if let Some(remote) = &prepared.remote_bundle {
            for (category, entity_id) in &prepared.identical_guest_remote {
                if category == "navigation_layout" {
                    if let Some(entity) = find_entity(remote, category, entity_id) {
                        upsert_navigation_preference_on_tx(
                            tx,
                            space,
                            entity_id,
                            &entity.raw,
                            &remote.exported_at,
                        )?;
                        restored_entities.push((category.clone(), entity_id.clone()));
                        delete_entity_on_tx(tx, "local", category, entity_id)?;
                    }
                    continue;
                }
                if let Ok(mini) = mini_bundle_for_entity(remote, category, entity_id, false) {
                    replay |= !mini.learning_events.is_empty();
                    delete_entity_on_tx(tx, "local", category, entity_id)?;
                    apply_restore_bundle_on_tx(tx, &mini, "copy", None)?;
                    restored_entities.push((category.clone(), entity_id.clone()));
                }
            }
        }
    }

    for decision in decisions {
        let Some(item) = prepared
            .items
            .iter()
            .find(|item| item.item_id == decision.item_id)
        else {
            return Err("核对项已失效，请重新核对".to_string());
        };
        if !seen.insert(&decision.item_id) {
            return Err("请勿重复提交核对项".into());
        }
        let resolution = decision.resolution.as_str();
        let remote_id = item.remote_entity_id.as_deref().unwrap_or(&item.entity_id);
        let separate_bank = item.category == "bank" && item.remote_entity_id.is_some();
        if resolution == "use_remote" && item.remote_hash.is_none() {
            return Err("该项没有对应的云端记录，请重新核对".into());
        }
        if separate_bank && resolution == "keep_local" {
            return Err("同源题库的学习记录相互独立，请选择保留双份或暂不处理".into());
        }
        if item.source_space == "account" {
            match resolution {
                "use_remote" | "keep_both" => {
                    let Some(remote) = &prepared.remote_bundle else {
                        return Err("当前没有可用的云端数据".to_string());
                    };
                    let clone_keys = resolution == "keep_both" && !separate_bank;
                    if item.category == "navigation_layout" {
                        if resolution == "keep_both" {
                            return Err(
                                "导航布局不支持保留双份，请选择保留本机或采用云端".to_string()
                            );
                        }
                        if &remote.school_id != current_school {
                            return Err(format!(
                                "SCHOOL_MISMATCH: 备份归属学校（{}）与当前应用（{}）不匹配",
                                remote.school_id, current_school
                            ));
                        }
                        let entity = find_entity(remote, &item.category, &item.entity_id)
                            .ok_or_else(|| "待合并的云端导航布局不存在".to_string())?;
                        upsert_navigation_preference_on_tx(
                            tx,
                            space,
                            &item.entity_id,
                            &entity.raw,
                            &remote.exported_at,
                        )?;
                        restored_entities.push((item.category.clone(), item.entity_id.clone()));
                        continue;
                    }
                    let mini = mini_bundle_for_entity(
                        remote,
                        &item.category,
                        remote_id,
                        clone_keys,
                    )?;
                    if resolution == "use_remote" {
                        delete_entity_on_tx(
                            tx,
                            &prepared.owner_space_id,
                            &item.category,
                            &item.entity_id,
                        )?;
                    }
                    if !clone_keys {
                        restored_entities.push((item.category.clone(), remote_id.to_owned()));
                    }
                    replay |= !mini.learning_events.is_empty();
                    apply_restore_bundle_on_tx(tx, &mini, "copy", None)?;
                }
                "keep_local" | "skip" => {}
                _ => return Err("无效的核对决策".to_string()),
            }
        } else if item.source_space == "local" {
            match resolution {
                "use_remote" => {
                    // 采用云端版本时仍保留游客原件，除非用户另行勾选清除。
                    let Some(remote) = &prepared.remote_bundle else {
                        return Err("当前没有可用的云端数据".to_string());
                    };
                    if item.category == "navigation_layout" {
                        if &remote.school_id != current_school {
                            return Err(format!(
                                "SCHOOL_MISMATCH: 备份归属学校（{}）与当前应用（{}）不匹配",
                                remote.school_id, current_school
                            ));
                        }
                        let entity = find_entity(remote, &item.category, &item.entity_id)
                            .ok_or_else(|| "待合并的云端导航布局不存在".to_string())?;
                        upsert_navigation_preference_on_tx(
                            tx,
                            space,
                            &item.entity_id,
                            &entity.raw,
                            &remote.exported_at,
                        )?;
                        restored_entities.push((item.category.clone(), item.entity_id.clone()));
                        continue;
                    }
                    let mini = mini_bundle_for_entity(remote, &item.category, remote_id, false)?;
                    delete_entity_on_tx(tx, space, &item.category, remote_id)?;
                    replay |= !mini.learning_events.is_empty();
                    apply_restore_bundle_on_tx(tx, &mini, "copy", None)?;
                    restored_entities.push((item.category.clone(), remote_id.to_owned()));
                }
                "keep_local" | "keep_both" => {
                    let conflict_with_account = account_keys.contains(&(
                        item.category.clone(),
                        item.entity_id.clone(),
                    ));
                    let conflict_with_remote = !conflict_with_account
                        && resolution == "keep_both"
                        && item.remote_hash.is_some()
                        && remote_keys.contains(&(item.category.clone(), remote_id.to_owned()));

                    // 若账号空间为空但与云端同 ID 冲突且用户选「保留双份」，先落盘云端原版再以副本迁入游客版。
                    if conflict_with_remote {
                        if let Some(remote) = &prepared.remote_bundle {
                            let remote_mini = mini_bundle_for_entity(
                                remote,
                                &item.category,
                                remote_id,
                                false,
                            )?;
                            replay |= !remote_mini.learning_events.is_empty();
                            apply_restore_bundle_on_tx(tx, &remote_mini, "copy", None)?;
                            restored_entities.push((item.category.clone(), remote_id.to_owned()));
                        }
                    }

                    if item.category == "schedule_course" || item.category == "schedule_unscheduled" {
                        migrated_schedule_from_guest = true;
                    }
                    if item.category == "task" {
                        migrate_guest_task_aux_on_tx(tx, space, &item.entity_id)?;
                    }

                    let conflict = conflict_with_account || (conflict_with_remote && !separate_bank);
                    if item.category == "bank" && !conflict {
                        // 访客题库与已登录用户共享全局主键，直接调整归属可保留练习位置和复习历史。
                        for table in ["qb_questions", "qb_learning_events", "qb_question_states", "qb_exam_sessions",
                            "qb_practice_sessions", "qb_review_logs", "qb_bank_exam_links", "qb_banks"] {
                            let key = if table == "qb_banks" { "id" } else { "bank_id" };
                            tx.execute(&format!("UPDATE {table} SET owner_space_id=?1
                                WHERE owner_space_id='local' AND {key}=?2"), params![space, item.entity_id])
                                .map_err(|e| format!("认领题库失败：{e}"))?;
                        }
                        tx.execute("UPDATE qb_learning_events SET synced_batch_id=NULL
                                    WHERE owner_space_id=?1 AND bank_id=?2", params![space, item.entity_id])
                            .map_err(|e| e.to_string())?;
                        continue;
                    }
                    let existing_banks: HashSet<String> = if item.category == "bank" {
                        let mut stmt = tx.prepare("SELECT id FROM qb_banks WHERE owner_space_id=?1")
                            .map_err(|e| e.to_string())?;
                        let ids = stmt.query_map([space], |r| r.get::<_, String>(0))
                            .map_err(|e| e.to_string())?
                            .collect::<Result<HashSet<_>, _>>()
                            .map_err(|e| e.to_string())?;
                        ids
                    } else {
                        HashSet::new()
                    };
                    if item.category == "navigation_layout" {
                        if resolution == "keep_both" {
                            return Err("导航布局不支持保留双份，请选择认领或暂不认领".to_string());
                        }
                        let entity = find_entity(&prepared.guest_bundle, &item.category, &item.entity_id)
                            .ok_or_else(|| "待认领的游客导航布局不存在".to_string())?;
                        upsert_navigation_preference_on_tx(
                            tx,
                            space,
                            &item.entity_id,
                            &entity.raw,
                            &prepared.guest_bundle.exported_at,
                        )?;
                        delete_entity_on_tx(tx, "local", &item.category, &item.entity_id)?;
                        continue;
                    }
                    let mini = mini_bundle_for_entity(
                        &prepared.guest_bundle,
                        &item.category,
                        &item.entity_id,
                        conflict || resolution == "keep_both",
                    )?;
                    delete_entity_on_tx(tx, "local", &item.category, &item.entity_id)?;
                    apply_restore_bundle_on_tx(tx, &mini, "copy", None)?;
                    if item.category == "bank" {
                        let mut stmt = tx.prepare("SELECT id FROM qb_banks WHERE owner_space_id=?1")
                            .map_err(|e| e.to_string())?;
                        let after_banks: Vec<String> = stmt.query_map([space], |r| r.get::<_, String>(0))
                            .map_err(|e| e.to_string())?
                            .collect::<Result<Vec<_>, _>>()
                            .map_err(|e| e.to_string())?;
                        for bank_id in after_banks {
                            if !existing_banks.contains(&bank_id) {
                                tx.execute(
                                    "UPDATE qb_learning_events SET synced_batch_id=NULL
                                     WHERE owner_space_id=?1 AND bank_id=?2 AND synced_batch_id='restored'",
                                    params![space, bank_id],
                                ).map_err(|e| e.to_string())?;
                            }
                        }
                    }
                }
                "skip" => {}
                _ => return Err("无效的核对决策".to_string()),
            }
        }
    }
    if migrated_schedule_from_guest {
        migrate_guest_schedule_meta_if_missing_on_tx(tx, space)?;
    }
    if clear_guest_after_apply {
        clear_guest_business_data_on_tx(tx)?;
    }
    if replay {
        super::progress::replay_states_on_conn(tx)?;
    }
    // 所有涉及云端的项均已明确处理（非 skip）时才推进已确认版本，避免把未下载的云端项误记为已删除。
    let complete = prepared
        .items
        .iter()
        .filter(|item| prepared.mode != ReviewMode::Unified || item.remote_hash.is_some())
        .all(|item| {
            decisions
                .iter()
                .any(|d| d.item_id == item.item_id && d.resolution != "skip")
        });
    if let Some(remote) = prepared.remote_bundle.as_ref().filter(|_| complete) {
        confirm_version(
            tx,
            space,
            remote,
            prepared.remote_head_version,
            "review",
            false,
            &restored_entities,
        )?;
    }
    Ok(())
}

pub async fn apply_login_review(
    state: &AppState,
    input: CloudLoginReviewApplyInput,
) -> ApiResponse<super::models::CloudStatusOverview> {
    let prepared = match take_preview(&input.token) {
        Ok(value) => value,
        Err(message) => return ApiResponse::validation_error(message),
    };
    let session = match current_session(state).await {
        Ok(value) => value,
        Err(message) => return ApiResponse::session_expired(message),
    };
    if session.user_id != prepared.user_id
        || session.owner_space_id != prepared.owner_space_id
    {
        return ApiResponse::session_expired("账号已切换，请重新核对登录数据");
    }
    if prepared.remote_bundle.is_some() || prepared.mode == ReviewMode::AccountOnly {
        let current = service::get_status(state, true).await;
        let Some(data) = current.data else {
            return ApiResponse::err(current.code, current.message);
        };
        let file_id = data.backups.iter().max_by_key(|b| b.version).map(|b| &b.file_id);
        if data.remote_cloud_version != Some(prepared.remote_head_version)
            || file_id != prepared.remote_file_id.as_ref() {
            return ApiResponse::validation_error("云端数据已发生变化，请重新核对");
        }
    }
    let prepared_for_tx = prepared;
    let decisions = input.decisions;
    let clear_guest = input.clear_guest_after_apply;
    let applied = state
        .db
        .write_tx(move |tx| {
            apply_login_review_decisions_with_options_on_tx(
                tx,
                &prepared_for_tx,
                &decisions,
                clear_guest,
            )
        })
        .await;
    if let Err(error) = applied {
        return ApiResponse::validation_error(error);
    }
    let mut response = service::get_status(state, false).await;
    response.message = "已应用数据核对结果".to_string();
    response
}

pub async fn prepare_logout(state: &AppState) -> ApiResponse<CloudLogoutPreview> {
    let session = match current_session(state).await {
        Ok(value) => value,
        Err(message) => return ApiResponse::validation_error(message),
    };
    let prefs = review_prefs();
    let owner_space = session.owner_space_id.clone();
    let result = state
        .db
        .read(move |conn| {
            let local = build_full_whitelist_bundle_for_space_on_conn(conn, &owner_space, &prefs)?;
            let summary = summarize_bundle(&local);
            let unsynced = pending_count(conn, &owner_space, &prefs)?;
            Ok((summary, unsynced))
        })
        .await;
    let (summary, unsynced_count) = match result {
        Ok(value) => value,
        Err(error) => return ApiResponse::internal_error(error),
    };
    ApiResponse::ok(
        CloudLogoutPreview {
            user_id: session.user_id,
            email: session.email,
            owner_space_id: session.owner_space_id,
            summary,
            unsynced_count,
        },
        "已读取退出账号的数据摘要",
    )
}

pub async fn logout(
    state: &AppState,
    input: Option<CloudLogoutInput>,
) -> ApiResponse<super::models::CloudStatusOverview> {
    let input = input.unwrap_or(CloudLogoutInput {
        choice: "keep_local".to_string(),
    });
    let session = match current_session(state).await {
        Ok(value) => value,
        Err(message) => return ApiResponse::validation_error(message),
    };
    match input.choice.trim() {
        "follow_account" => {
            let owner_space = session.owner_space_id.clone();
            if let Err(error) = state
                .db
                .write_tx(move |tx| clear_owner_space_on_tx(tx, &owner_space))
                .await
            {
                return ApiResponse::validation_error(error);
            }
        }
        "keep_local" => {}
        _ => return ApiResponse::validation_error("无效的退出选项"),
    }
    service::logout(state).await
}
