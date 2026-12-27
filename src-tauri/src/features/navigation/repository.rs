use super::models::{
    NavigationPreferencesSnapshot, SaveNavigationLayoutInput, StoredNavigationSlotState,
    MOBILE_PINNED_LIMIT, NAVIGATION_LAYOUT_SCHEMA_VERSION, NAV_DESKTOP_PREF_KEY,
    NAV_MOBILE_PREF_KEY,
};
use crate::shared::db::active_owner_space_id;
use crate::shared::school::{active_school_manifest, SchoolCapabilities};
use crate::shared::time::now_iso_shanghai;
use crate::shared::ApiCode;
use rusqlite::{params, Connection, OptionalExtension, Transaction};
use serde_json::{json, Value};
use std::collections::HashSet;

#[derive(Debug, Clone)]
pub struct NavigationSaveError {
    pub code: ApiCode,
    pub message: String,
}

impl NavigationSaveError {
    pub fn validation(message: impl Into<String>) -> Self {
        Self {
            code: ApiCode::ValidationError,
            message: message.into(),
        }
    }

    pub fn conflict(message: impl Into<String>) -> Self {
        Self {
            code: ApiCode::VersionConflict,
            message: message.into(),
        }
    }

    pub fn session_expired(message: impl Into<String>) -> Self {
        Self {
            code: ApiCode::SessionExpired,
            message: message.into(),
        }
    }

    pub fn internal(message: impl Into<String>) -> Self {
        Self {
            code: ApiCode::InternalError,
            message: message.into(),
        }
    }
}

pub fn is_navigation_pref_key(key: &str) -> bool {
    matches!(key, NAV_MOBILE_PREF_KEY | NAV_DESKTOP_PREF_KEY)
}

pub fn is_local_only_pref_key(key: &str) -> bool {
    key.starts_with("cloud.")
        || key == crate::features::sync_center::repository::CLOUD_PREFS_KEY
        || matches!(key, "theme" | "app.theme" | "superwzbc.theme")
}

pub fn navigation_pref_title(key: &str) -> &'static str {
    match key {
        NAV_MOBILE_PREF_KEY => "窄屏导航布局",
        NAV_DESKTOP_PREF_KEY => "宽屏导航布局",
        _ => "个性化设置",
    }
}

pub fn feature_title(id: &str) -> &str {
    match id {
        "courses" => "课程管理",
        "exams" => "考试",
        "tasks" => "任务",
        "question-bank" => "题库",
        "electricity" => "电费",
        "library-seat" => "座位",
        "countdown" => "倒计时",
        other => other,
    }
}

pub fn format_pinned_summary(pinned: Option<&[String]>) -> String {
    match pinned {
        None => "未单独配置".to_string(),
        Some([]) => "默认布局（首页、功能、个人中心）".to_string(),
        Some(list) => list
            .iter()
            .map(|id| feature_title(id))
            .collect::<Vec<_>>()
            .join("、"),
    }
}

pub fn enabled_pinnable_features_for(caps: &SchoolCapabilities) -> Vec<&'static str> {
    let mut out = Vec::new();
    if caps.schedule {
        out.push("courses");
    }
    if caps.exams {
        out.push("exams");
    }
    if caps.tasks {
        out.push("tasks");
    }
    if caps.question_bank {
        out.push("question-bank");
    }
    if caps.electricity {
        out.push("electricity");
    }
    if caps.library_seat {
        out.push("library-seat");
    }
    if caps.countdown {
        out.push("countdown");
    }
    out
}

pub fn enabled_pinnable_features() -> Vec<&'static str> {
    enabled_pinnable_features_for(&active_school_manifest().capabilities)
}

pub fn parse_navigation_pref_value(
    value: &Value,
    revision: i64,
    updated_at: Option<String>,
) -> StoredNavigationSlotState {
    let Some(obj) = value.as_object() else {
        return StoredNavigationSlotState {
            state: "corrupt".to_string(),
            pinned: Vec::new(),
            revision,
            updated_at,
            unsupported_version: None,
        };
    };

    if let Some(ver_val) = obj.get("schemaVersion").or_else(|| obj.get("version")) {
        let Some(ver) = ver_val.as_i64() else {
            return StoredNavigationSlotState {
                state: "corrupt".to_string(),
                pinned: Vec::new(),
                revision,
                updated_at,
                unsupported_version: None,
            };
        };
        if ver < 1 {
            return StoredNavigationSlotState {
                state: "corrupt".to_string(),
                pinned: Vec::new(),
                revision,
                updated_at,
                unsupported_version: None,
            };
        }
        if ver > NAVIGATION_LAYOUT_SCHEMA_VERSION {
            let fallback_pinned = obj
                .get("pinned")
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.iter()
                        .filter_map(|v| v.as_str().map(str::to_string))
                        .collect::<Vec<_>>()
                })
                .unwrap_or_default();
            return StoredNavigationSlotState {
                state: "unsupported".to_string(),
                pinned: fallback_pinned,
                revision,
                updated_at,
                unsupported_version: Some(ver),
            };
        }
    }

    let Some(arr) = obj.get("pinned").and_then(Value::as_array) else {
        return StoredNavigationSlotState {
            state: "corrupt".to_string(),
            pinned: Vec::new(),
            revision,
            updated_at,
            unsupported_version: None,
        };
    };

    let mut pinned = Vec::with_capacity(arr.len());
    for item in arr {
        let Some(id) = item.as_str() else {
            return StoredNavigationSlotState {
                state: "corrupt".to_string(),
                pinned: Vec::new(),
                revision,
                updated_at,
                unsupported_version: None,
            };
        };
        pinned.push(id.to_string());
    }

    StoredNavigationSlotState {
        state: "valid".to_string(),
        pinned,
        revision,
        updated_at,
        unsupported_version: None,
    }
}

pub fn is_valid_navigation_pref_value(value: &Value) -> bool {
    let parsed = parse_navigation_pref_value(value, 0, None);
    matches!(parsed.state.as_str(), "valid" | "unsupported")
}

fn load_slot_on_conn(
    conn: &Connection,
    space: &str,
    pref_key: &str,
) -> Result<StoredNavigationSlotState, String> {
    let row: Option<(String, i64, String)> = conn
        .query_row(
            "SELECT value_json, revision, updated_at FROM app_preferences
             WHERE owner_space_id = ?1 AND pref_key = ?2",
            params![space, pref_key],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .optional()
        .map_err(|e| format!("读取导航偏好 {} 失败：{}", pref_key, e))?;

    let Some((raw_json, revision, updated_at)) = row else {
        return Ok(StoredNavigationSlotState::unset());
    };

    match serde_json::from_str::<Value>(&raw_json) {
        Ok(value) => Ok(parse_navigation_pref_value(&value, revision, Some(updated_at))),
        Err(_) => Ok(StoredNavigationSlotState {
            state: "corrupt".to_string(),
            pinned: Vec::new(),
            revision,
            updated_at: Some(updated_at),
            unsupported_version: None,
        }),
    }
}

pub fn load_navigation_preferences_for_space_on_conn(
    conn: &Connection,
    space: &str,
) -> Result<NavigationPreferencesSnapshot, String> {
    let mobile = load_slot_on_conn(conn, space, NAV_MOBILE_PREF_KEY)?;
    let desktop = load_slot_on_conn(conn, space, NAV_DESKTOP_PREF_KEY)?;
    Ok(NavigationPreferencesSnapshot {
        owner_space_id: space.to_string(),
        mobile,
        desktop,
    })
}

pub fn load_navigation_preferences_on_conn(
    conn: &Connection,
) -> Result<NavigationPreferencesSnapshot, String> {
    let space = active_owner_space_id(conn)?;
    load_navigation_preferences_for_space_on_conn(conn, &space)
}

pub fn save_navigation_layout_on_tx(
    tx: &Transaction<'_>,
    input: &SaveNavigationLayoutInput,
) -> Result<NavigationPreferencesSnapshot, NavigationSaveError> {
    let space = active_owner_space_id(tx).map_err(NavigationSaveError::internal)?;
    if let Some(expected) = input.expected_owner_space_id.as_deref() {
        if expected != space {
            return Err(NavigationSaveError::session_expired(
                "当前账号空间已切换，请重新确认后再保存导航布局",
            ));
        }
    }

    let pref_key = match input.layout.as_str() {
        "mobile" => NAV_MOBILE_PREF_KEY,
        "desktop" => NAV_DESKTOP_PREF_KEY,
        _ => return Err(NavigationSaveError::validation("未知的导航布局类型")),
    };

    let allowed = enabled_pinnable_features();
    let allowed_set: HashSet<&str> = allowed.iter().copied().collect();
    let mut normalized = Vec::with_capacity(input.pinned.len());
    let mut seen = HashSet::new();

    for id in &input.pinned {
        if !allowed_set.contains(id.as_str()) {
            return Err(NavigationSaveError::validation(format!(
                "功能「{}」不可加入主导航",
                id
            )));
        }
        if seen.insert(id.as_str()) {
            normalized.push(id.clone());
        }
    }

    if input.layout == "mobile" && normalized.len() > MOBILE_PINNED_LIMIT {
        return Err(NavigationSaveError::validation(format!(
            "底栏最多放 {} 个自定义入口，请先移回一项",
            MOBILE_PINNED_LIMIT
        )));
    }

    let existing_rev: i64 = tx
        .query_row(
            "SELECT revision FROM app_preferences
             WHERE owner_space_id = ?1 AND pref_key = ?2",
            params![&space, pref_key],
            |r| r.get(0),
        )
        .optional()
        .map_err(|e| NavigationSaveError::internal(format!("读取导航版本失败：{}", e)))?
        .unwrap_or(0);

    if let Some(expected_rev) = input.expected_revision {
        if expected_rev != existing_rev {
            return Err(NavigationSaveError::conflict(
                "导航配置已被同步或其他操作更新，请核对最新布局后再保存",
            ));
        }
    }

    let value_json = json!({ "pinned": normalized }).to_string();
    let now_iso = now_iso_shanghai();

    tx.execute(
        "INSERT INTO app_preferences (owner_space_id, pref_key, value_json, revision, updated_at)
         VALUES (?1, ?2, ?3, 1, ?4)
         ON CONFLICT(owner_space_id, pref_key) DO UPDATE SET
             value_json = excluded.value_json,
             revision = app_preferences.revision + 1,
             updated_at = excluded.updated_at",
        params![&space, pref_key, value_json, now_iso],
    )
    .map_err(|e| NavigationSaveError::internal(format!("保存导航布局失败：{}", e)))?;

    load_navigation_preferences_for_space_on_conn(tx, &space)
        .map_err(NavigationSaveError::internal)
}
