use crate::features::cloud::models::{CloudSyncBundle, RestorePreview, SensitiveScanFinding};
pub use super::restore::{apply_restore_bundle_on_tx, apply_restore_bundle_with_options_on_tx};
use crate::features::navigation::models::{NAV_DESKTOP_PREF_KEY, NAV_MOBILE_PREF_KEY};
use crate::features::navigation::repository::{
    is_local_only_pref_key, parse_navigation_pref_value,
};
use crate::features::sync_center::models::CloudSyncScopePreferences;
use crate::features::sync_center::repository::CLOUD_PREFS_KEY;
use crate::shared::db::{active_owner_space_id, local_device_id};
use crate::shared::school::active_school_manifest;
use crate::shared::time::now_iso_shanghai;
use base64::Engine;
use flate2::read::GzDecoder;
use flate2::write::GzEncoder;
use flate2::Compression;
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::io::{Read, Write};
use std::path::Path;

pub const CLOUD_BUNDLE_SCHEMA_VERSION: u32 = 1;
pub const MAX_SYNC_CHUNK_BYTES: usize = 2 * 1024 * 1024;
pub const MAX_MCP_SNAPSHOT_BYTES: usize = 512 * 1024;

const FORBIDDEN_KEYS: &[&str] = &[
    "password",
    "passwd",
    "cookie",
    "cookies",
    "set_cookie",
    "session_secret",
    "sessionid",
    "jsessionid",
    "token",
    "access_token",
    "refresh_token",
    "auth_header",
    "authorization",
    "account_key",
    "campus_account_hash",
    "account_identifier",
    "student_id",
    "xh",
    "action_url",
    "room",
    "room_label",
    "custom_room_alias",
    "recharge_records",
    "electricity_recharge_records",
    "seat_id",
    "seat_reserve_token",
    "raw_response",
    "diagnostic_log",
    "webview_cache",
];

/// 客户端上传前硬拦截：递归扫描任意序列化 JSON，绝不允许任何敏感键名或 Cookie/Bearer 凭证串出端。
pub fn assert_no_forbidden_payload_fields(value: &Value, path: &str) -> Result<(), String> {
    match value {
        Value::String(s) => {
            let lower = s.to_ascii_lowercase();
            if lower.contains("jsessionid=")
                || lower.contains("phpsessid=")
                || lower.contains("cx_p_token=")
                || lower.contains("bearer ")
            {
                return Err(format!("安全校验拦截：字段 {} 包含疑似会话凭证片段", path));
            }
            Ok(())
        }
        Value::Array(arr) => {
            for (i, item) in arr.iter().enumerate() {
                assert_no_forbidden_payload_fields(item, &format!("{}[{}]", path, i))?;
            }
            Ok(())
        }
        Value::Object(map) => {
            for (k, v) in map {
                let lower = k.to_ascii_lowercase();
                let compact = lower.replace('_', "");
                if FORBIDDEN_KEYS.iter().any(|key| key.replace('_', "") == compact) {
                    return Err(format!("安全校验拦截：禁止上传敏感字段 {}.{}", path, k));
                }
                assert_no_forbidden_payload_fields(v, &format!("{}.{}", path, k))?;
            }
            Ok(())
        }
        _ => Ok(()),
    }
}

/// 用户自由文本上传前敏感信息检测（手机号、身份证号、密码/Token 片段），用于上传前温和提示。
pub fn scan_free_text_sensitive_findings(bundle: &CloudSyncBundle) -> Vec<SensitiveScanFinding> {
    scan_sensitive_rows(&bundle.questions, &bundle.countdowns)
}

pub(super) fn scan_sensitive_rows(questions: &[Value], countdowns: &[Value]) -> Vec<SensitiveScanFinding> {
    let mut findings = Vec::new();
    let check_text =
        |entity_type: &str, entity_id: &str, field: &str, text: &str, out: &mut Vec<SensitiveScanFinding>| {
            let trimmed = text.trim();
            if trimmed.is_empty() {
                return;
            }
            if contains_cn_mobile(trimmed) {
                out.push(SensitiveScanFinding {
                    entity_type: entity_type.to_string(),
                    entity_id: entity_id.to_string(),
                    field: field.to_string(),
                    reason: "包含疑似中国大陆手机号".to_string(),
                    preview: truncate_preview(trimmed),
                });
            }
            if contains_cn_id_card(trimmed) {
                out.push(SensitiveScanFinding {
                    entity_type: entity_type.to_string(),
                    entity_id: entity_id.to_string(),
                    field: field.to_string(),
                    reason: "包含疑似 18 位身份证号".to_string(),
                    preview: truncate_preview(trimmed),
                });
            }
            let lower = trimmed.to_ascii_lowercase();
            if lower.contains("密码:") || lower.contains("密码：") || lower.contains("password=") {
                out.push(SensitiveScanFinding {
                    entity_type: entity_type.to_string(),
                    entity_id: entity_id.to_string(),
                    field: field.to_string(),
                    reason: "包含疑似明文密码备注".to_string(),
                    preview: truncate_preview(trimmed),
                });
            }
        };

    for q in questions {
        let qid = q["id"].as_str().unwrap_or("");
        if let Some(stem) = q["stem"].as_str() {
            check_text("question", qid, "stem", stem, &mut findings);
        }
        if let Some(note) = q["userNote"].as_str() {
            check_text("question", qid, "userNote", note, &mut findings);
        }
        if let Some(exp) = q["explanation"].as_str() {
            check_text("question", qid, "explanation", exp, &mut findings);
        }
    }
    for c in countdowns {
        let cid = c["id"].as_str().unwrap_or("");
        if let Some(note) = c["note"].as_str() {
            check_text("countdown", cid, "note", note, &mut findings);
        }
    }
    findings.truncate(20);
    findings
}

fn contains_cn_mobile(s: &str) -> bool {
    let bytes = s.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i].is_ascii_digit() {
            let start = i;
            while i < bytes.len() && bytes[i].is_ascii_digit() {
                i += 1;
            }
            let len = i - start;
            if len == 11 && bytes[start] == b'1' && (b'3'..=b'9').contains(&bytes[start + 1]) {
                return true;
            }
        } else {
            i += 1;
        }
    }
    false
}

fn contains_cn_id_card(s: &str) -> bool {
    let bytes = s.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i].is_ascii_digit() {
            let start = i;
            while i < bytes.len()
                && (bytes[i].is_ascii_digit()
                    || ((i - start == 17) && (bytes[i] == b'X' || bytes[i] == b'x')))
            {
                i += 1;
            }
            if i - start == 18 {
                return true;
            }
        } else {
            i += 1;
        }
    }
    false
}

fn truncate_preview(s: &str) -> String {
    let chars: Vec<char> = s.chars().take(48).collect();
    if s.chars().count() > 48 {
        format!("{}…", chars.into_iter().collect::<String>())
    } else {
        chars.into_iter().collect()
    }
}

/// 严格白名单导出当前数据空间 Layer B 业务包。
/// 注意：为确保「相同数据连续刷新十次，内容摘要一致、零新增上传」，决定性内容摘要使用不含 `exportedAt` 的规范化业务体计算。
pub fn build_full_whitelist_bundle_on_conn(
    conn: &Connection,
    prefs: &CloudSyncScopePreferences,
) -> Result<CloudSyncBundle, String> {
    let space = active_owner_space_id(conn)?;
    build_full_whitelist_bundle_for_space_on_conn(conn, &space, prefs)
}

pub fn build_full_whitelist_bundle_for_space_on_conn(
    conn: &Connection,
    space: &str,
    prefs: &CloudSyncScopePreferences,
) -> Result<CloudSyncBundle, String> {
    let device_id = local_device_id(conn)?;
    let school_id = active_school_manifest().school_id.clone();

    let mut banks = Vec::new();
    let mut questions = Vec::new();
    let mut bank_exam_links = Vec::new();
    let mut learning_events = Vec::new();
    let mut question_states = Vec::new();
    let mut exam_sessions = Vec::new();
    let mut exam_items = Vec::new();

    if prefs.question_bank {
        let mut stmt = conn
            .prepare(
                "SELECT id, name, description, target_exam_date, shuffle_options_default,
                        wrong_auto_resolve_streak, daily_new_limit, daily_plan_mode,
                        exam_finish_buffer_days, created_at, updated_at, revision, deleted_at,
                        official_item_id, official_version, official_content_sha256
                 FROM qb_banks WHERE owner_space_id = ?1 AND deleted_at IS NULL ORDER BY id ASC",
            )
            .map_err(|e| format!("打包题库失败：{}", e))?;
        let rows = stmt
            .query_map([&space], |r| {
                let mut obj = json!({
                    "id": r.get::<_, String>(0)?,
                    "name": r.get::<_, String>(1)?,
                    "description": r.get::<_, Option<String>>(2)?,
                    "targetExamDate": r.get::<_, Option<String>>(3)?,
                    "shuffleOptionsDefault": r.get::<_, i64>(4)? != 0,
                    "wrongAutoResolveStreak": r.get::<_, i64>(5)?,
                    "dailyNewLimit": r.get::<_, i64>(6)?,
                    "dailyPlanMode": r.get::<_, String>(7)?,
                    "examFinishBufferDays": r.get::<_, i64>(8)?,
                    "createdAt": r.get::<_, String>(9)?,
                    "updatedAt": r.get::<_, String>(10)?,
                    "revision": r.get::<_, i64>(11)?,
                    "deletedAt": r.get::<_, Option<String>>(12)?,
                });
                let official_item_id = r.get::<_, Option<String>>(13)?;
                let official_version = r.get::<_, Option<i64>>(14)?;
                let official_sha = r.get::<_, Option<String>>(15)?;
                if let (Some(map), Some(item_id)) = (obj.as_object_mut(), official_item_id) {
                    map.insert("officialItemId".to_string(), json!(item_id));
                    if let Some(ver) = official_version {
                        map.insert("officialVersion".to_string(), json!(ver));
                    }
                    if let Some(sha) = official_sha {
                        map.insert("officialContentSha256".to_string(), json!(sha));
                    }
                }
                Ok(obj)
            })
            .map_err(|e| format!("读取题库打包行失败：{}", e))?;
        for r in rows {
            banks.push(r.map_err(|e| e.to_string())?);
        }

        let mut q_stmt = conn
            .prepare(
                "SELECT q.id, q.bank_id, q.grading_revision, q.question_type, q.type_label, q.chapter, q.section,
                        q.order_in_bank, q.stem, q.options_json, q.answer_json, q.explanation, q.user_note,
                        q.media_json, q.fingerprint, q.created_at, q.updated_at, q.revision, q.deleted_at
                 FROM qb_questions q
                 JOIN qb_banks b ON b.id = q.bank_id AND b.owner_space_id = q.owner_space_id
                 WHERE q.owner_space_id = ?1 AND q.deleted_at IS NULL AND b.deleted_at IS NULL
                 ORDER BY q.bank_id ASC, q.order_in_bank ASC, q.id ASC",
            )
            .map_err(|e| format!("打包题目失败：{}", e))?;
        let q_rows = q_stmt
            .query_map([&space], |r| {
                Ok(json!({
                    "id": r.get::<_, String>(0)?,
                    "bankId": r.get::<_, String>(1)?,
                    "gradingRevision": r.get::<_, i64>(2)?,
                    "questionType": r.get::<_, String>(3)?,
                    "typeLabel": r.get::<_, String>(4)?,
                    "chapter": r.get::<_, String>(5)?,
                    "section": r.get::<_, String>(6)?,
                    "orderInBank": r.get::<_, i64>(7)?,
                    "stem": r.get::<_, String>(8)?,
                    "optionsJson": r.get::<_, Option<String>>(9)?,
                    "answerJson": r.get::<_, String>(10)?,
                    "explanation": r.get::<_, Option<String>>(11)?,
                    "userNote": r.get::<_, Option<String>>(12)?,
                    "mediaJson": r.get::<_, Option<String>>(13)?,
                    "fingerprint": r.get::<_, String>(14)?,
                    "createdAt": r.get::<_, String>(15)?,
                    "updatedAt": r.get::<_, String>(16)?,
                    "revision": r.get::<_, i64>(17)?,
                    "deletedAt": r.get::<_, Option<String>>(18)?,
                }))
            })
            .map_err(|e| format!("读取题目打包行失败：{}", e))?;
        for r in q_rows {
            questions.push(r.map_err(|e| e.to_string())?);
        }

        if prefs.exams {
        let mut l_stmt = conn
            .prepare(
                "SELECT bank_id, academic_year, term_code, exam_type_id, exam_id, exam_number,
                        course_name, course_code, exam_name, teaching_class, retake_flag,
                        starts_at, ends_at, confirmed_at, needs_review
                 FROM qb_bank_exam_links WHERE owner_space_id = ?1 ORDER BY bank_id ASC",
            )
            .map_err(|e| format!("打包考试关联失败：{}", e))?;
        let l_rows = l_stmt
            .query_map([&space], |r| {
                Ok(json!({
                    "bankId": r.get::<_, String>(0)?,
                    "academicYear": r.get::<_, String>(1)?,
                    "termCode": r.get::<_, String>(2)?,
                    "examTypeId": r.get::<_, String>(3)?,
                    "examId": r.get::<_, String>(4)?,
                    "examNumber": r.get::<_, Option<String>>(5)?,
                    "courseName": r.get::<_, String>(6)?,
                    "courseCode": r.get::<_, Option<String>>(7)?,
                    "examName": r.get::<_, String>(8)?,
                    "teachingClass": r.get::<_, Option<String>>(9)?,
                    "retakeFlag": r.get::<_, Option<String>>(10)?,
                    "startsAt": r.get::<_, String>(11)?,
                    "endsAt": r.get::<_, String>(12)?,
                    "confirmedAt": r.get::<_, String>(13)?,
                    "needsReview": r.get::<_, i64>(14)? != 0,
                }))
            })
            .map_err(|e| e.to_string())?;
        for r in l_rows {
            bank_exam_links.push(r.map_err(|e| e.to_string())?);
        }
        }

        let mut ev_stmt = conn
            .prepare(
                "SELECT e.event_id, e.device_id, e.bank_id, e.question_id, e.event_type, e.target_event_id,
                        e.source_mode, e.rating, e.result, e.bool_value, e.occurred_at
                 FROM qb_learning_events e
                 JOIN qb_banks b ON b.id = e.bank_id AND b.owner_space_id = e.owner_space_id
                 WHERE e.owner_space_id = ?1 AND b.deleted_at IS NULL
                 ORDER BY e.occurred_at ASC, e.event_id ASC",
            )
            .map_err(|e| format!("打包学习事件失败：{}", e))?;
        let ev_rows = ev_stmt
            .query_map([&space], |r| {
                Ok(json!({
                    "eventId": r.get::<_, String>(0)?,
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
                }))
            })
            .map_err(|e| e.to_string())?;
        for r in ev_rows {
            learning_events.push(r.map_err(|e| e.to_string())?);
        }

        question_states = export_question_states(conn, space, None)?;

        let mut es_stmt = conn
            .prepare(
                "SELECT s.id, s.bank_id, s.title, s.duration_minutes, s.total_score, s.earned_score,
                        s.config_json, s.status, s.started_at, s.submitted_at, s.elapsed_seconds,
                        s.writer_device_id, s.revision, s.updated_at, s.deleted_at
                 FROM qb_exam_sessions s
                 JOIN qb_banks b ON b.id = s.bank_id AND b.owner_space_id = s.owner_space_id
                 WHERE s.owner_space_id = ?1 AND s.deleted_at IS NULL AND b.deleted_at IS NULL
                 ORDER BY s.id ASC",
            )
            .map_err(|e| e.to_string())?;
        let es_rows = es_stmt
            .query_map([&space], |r| {
                Ok(json!({
                    "id": r.get::<_, String>(0)?,
                    "bankId": r.get::<_, String>(1)?,
                    "title": r.get::<_, String>(2)?,
                    "durationMinutes": r.get::<_, i64>(3)?,
                    "totalScore": r.get::<_, f64>(4)?,
                    "earnedScore": r.get::<_, Option<f64>>(5)?,
                    "configJson": r.get::<_, String>(6)?,
                    "status": r.get::<_, String>(7)?,
                    "startedAt": r.get::<_, String>(8)?,
                    "submittedAt": r.get::<_, Option<String>>(9)?,
                    "elapsedSeconds": r.get::<_, i64>(10)?,
                    "writerDeviceId": r.get::<_, Option<String>>(11)?,
                    "revision": r.get::<_, i64>(12)?,
                    "updatedAt": r.get::<_, String>(13)?,
                    "deletedAt": r.get::<_, Option<String>>(14)?,
                }))
            })
            .map_err(|e| e.to_string())?;
        for r in es_rows {
            exam_sessions.push(r.map_err(|e| e.to_string())?);
        }

        let mut ei_stmt = conn
            .prepare(
                "SELECT i.exam_id, i.question_id, i.item_order, i.max_score, i.user_answer_json,
                        i.is_flagged, i.is_correct, i.earned_score, i.grading_revision,
                        i.question_type, i.chapter, i.section, i.order_in_bank, i.stem,
                        i.options_json, i.answer_json, i.explanation, i.created_at, i.updated_at, i.type_label
                 FROM qb_exam_items i
                 JOIN qb_exam_sessions s ON s.id = i.exam_id
                 JOIN qb_banks b ON b.id = s.bank_id AND b.owner_space_id = s.owner_space_id
                 WHERE s.owner_space_id = ?1 AND s.deleted_at IS NULL AND b.deleted_at IS NULL
                 ORDER BY i.exam_id ASC, i.item_order ASC",
            )
            .map_err(|e| e.to_string())?;
        let ei_rows = ei_stmt
            .query_map([&space], |r| {
                Ok(json!({
                    "examId": r.get::<_, String>(0)?,
                    "questionId": r.get::<_, String>(1)?,
                    "itemOrder": r.get::<_, i64>(2)?,
                    "maxScore": r.get::<_, f64>(3)?,
                    "userAnswerJson": r.get::<_, Option<String>>(4)?,
                    "isFlagged": r.get::<_, i64>(5)? != 0,
                    "isCorrect": r.get::<_, Option<i64>>(6)?.map(|v| v != 0),
                    "earnedScore": r.get::<_, Option<f64>>(7)?,
                    "gradingRevision": r.get::<_, i64>(8)?,
                    "questionType": r.get::<_, String>(9)?,
                    "chapter": r.get::<_, String>(10)?,
                    "section": r.get::<_, String>(11)?,
                    "orderInBank": r.get::<_, i64>(12)?,
                    "stem": r.get::<_, String>(13)?,
                    "optionsJson": r.get::<_, Option<String>>(14)?,
                    "answerJson": r.get::<_, String>(15)?,
                    "explanation": r.get::<_, Option<String>>(16)?,
                    "createdAt": r.get::<_, String>(17)?,
                    "updatedAt": r.get::<_, String>(18)?,
                    "typeLabel": r.get::<_, String>(19)?,
                }))
            })
            .map_err(|e| e.to_string())?;
        for r in ei_rows {
            exam_items.push(r.map_err(|e| e.to_string())?);
        }
    }

    // 倒计时随题库/个人业务同步
    let mut countdowns = Vec::new();
    {
        let mut stmt = conn
            .prepare(
                "SELECT id, title, target_date, category, repeat_rule, start_date,
                        include_start_day, is_pinned, note, source_exam_ref,
                        created_at, updated_at, revision, deleted_at
                 FROM countdown_items WHERE owner_space_id = ?1 ORDER BY id ASC",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([&space], |r| {
                Ok(json!({
                    "id": r.get::<_, String>(0)?,
                    "title": r.get::<_, String>(1)?,
                    "targetDate": r.get::<_, String>(2)?,
                    "category": r.get::<_, String>(3)?,
                    "repeatRule": r.get::<_, String>(4)?,
                    "startDate": r.get::<_, Option<String>>(5)?,
                    "includeStartDay": r.get::<_, i64>(6)? != 0,
                    "isPinned": r.get::<_, i64>(7)? != 0,
                    "note": r.get::<_, Option<String>>(8)?,
                    "sourceExamRef": if prefs.exams { r.get::<_, Option<String>>(9)? } else { None },
                    "createdAt": r.get::<_, String>(10)?,
                    "updatedAt": r.get::<_, String>(11)?,
                    "revision": r.get::<_, i64>(12)?,
                    "deletedAt": r.get::<_, Option<String>>(13)?,
                }))
            })
            .map_err(|e| e.to_string())?;
        for r in rows {
            let mut item = r.map_err(|e| e.to_string())?;
            if !prefs.exams {
                if let Some(row) = item.as_object_mut() {
                    row.remove("sourceExamRef");
                }
            }
            countdowns.push(item);
        }
    }

    // 可选校园模块：仅用户显式勾选后才导出，且严格脱敏
    let schedule = if prefs.schedule {
        Some(export_schedule_section(conn, &space)?)
    } else {
        None
    };
    let exams = if prefs.exams {
        Some(export_exams_section(conn, &space)?)
    } else {
        None
    };
    let tasks = if prefs.tasks {
        Some(export_tasks_section(conn, &space)?)
    } else {
        None
    };
    let electricity_summary = if prefs.electricity_summary {
        load_campus_snapshot_value(conn, &space, "electricity_summary")?
    } else {
        None
    };
    let library_seat_summary = if prefs.library_seat_summary {
        load_campus_snapshot_value(conn, &space, "library_seat_summary")?
    } else {
        None
    };
    let preferences = if prefs.preferences {
        Some(export_preferences_section(conn, &space)?)
    } else {
        None
    };

    Ok(CloudSyncBundle {
        schema_version: CLOUD_BUNDLE_SCHEMA_VERSION,
        school_id,
        exported_at: now_iso_shanghai(),
        device_id,
        question_bank_included: Some(prefs.question_bank),
        banks,
        questions,
        bank_exam_links,
        learning_events,
        question_states,
        exam_sessions,
        exam_items,
        countdowns,
        schedule,
        exams,
        tasks,
        electricity_summary,
        library_seat_summary,
        preferences,
    })
}

pub(super) fn upload_summary(bundle: &Value) -> super::models::CloudSyncPlan {
    let count = |key: &str| bundle[key].as_array().map_or(0, Vec::len);
    let other_records = [
        ("schedule", "courses"), ("schedule", "unscheduledCourses"), ("schedule", "hidden"),
        ("exams", "items"), ("tasks", "items"), ("tasks", "ignoredTasks"), ("tasks", "ignoredCourses"),
    ].iter().map(|&(key, field)| bundle[key][field].as_array().map_or(0, Vec::len)).sum::<usize>()
        + bundle["preferences"].as_object().map_or(0, |v| v.len())
        + usize::from(!bundle["electricitySummary"].is_null())
        + usize::from(!bundle["librarySeatSummary"].is_null())
        + count("examSessions");
    super::models::CloudSyncPlan {
        banks: count("banks"), questions: count("questions"), learning_events: count("learningEvents"),
        countdowns: count("countdowns"), other_records, ..Default::default()
    }
}

pub(super) fn has_upload_content(bundle: &Value) -> bool {
    let data = upload_summary(bundle);
    data.banks + data.questions + data.learning_events + data.countdowns + data.other_records > 0
}

// 进度通道只传事件。仅暂记这些已确认事件对应的状态，下一次普通同步仍携带完整状态。
pub(super) fn remember_progress_states(
    conn: &Connection, space: &str, index: &mut super::delta::RecordIndex, ids: &[String],
) -> Result<(), String> {
    if ids.is_empty() { return Ok(()); }
    let states = export_question_states(conn, space, Some(ids))?;
    for state in states {
        let key = json!([state["questionId"]]).to_string();
        if index.get("questions").is_some_and(|rows| rows.contains_key(&key)) {
            index.entry("progressStates".into()).or_default().insert(key, super::delta::digest(&state));
        }
    }
    Ok(())
}

fn export_question_states(
    conn: &Connection, space: &str, confirmed: Option<&[String]>,
) -> Result<Vec<Value>, String> {
    let mut question_states = Vec::new();
    let mut st_stmt = conn
        .prepare(
            "SELECT s.question_id, s.bank_id, s.attempts_count, s.correct_count, s.wrong_count,
                    s.consecutive_correct, s.is_wrong, s.is_favorite, s.last_result, s.last_answered_at,
                    s.srs_stage, s.srs_ease, s.srs_interval_minutes, s.srs_due_at, s.wrong_reason
             FROM qb_question_states s
             JOIN qb_questions q ON q.id = s.question_id AND q.owner_space_id = s.owner_space_id
             JOIN qb_banks b ON b.id = s.bank_id AND b.owner_space_id = s.owner_space_id
             WHERE s.owner_space_id = ?1 AND q.deleted_at IS NULL AND b.deleted_at IS NULL
               AND (?2 IS NULL OR (
                 (s.question_id IN (SELECT question_id FROM qb_learning_events WHERE owner_space_id=?1
                    AND event_id IN (SELECT value FROM json_each(?2)))
                  OR s.bank_id IN (SELECT bank_id FROM qb_learning_events WHERE owner_space_id=?1
                    AND event_type='bank_progress_reset' AND event_id IN (SELECT value FROM json_each(?2))))
                 AND s.question_id NOT IN (SELECT question_id FROM qb_learning_events
                    WHERE owner_space_id=?1 AND synced_batch_id IS NULL)
                 AND s.bank_id NOT IN (SELECT bank_id FROM qb_learning_events
                    WHERE owner_space_id=?1 AND synced_batch_id IS NULL AND event_type='bank_progress_reset')
               ))
             ORDER BY s.question_id ASC",
        )
        .map_err(|e| e.to_string())?;
    let st_rows = st_stmt
        .query_map(rusqlite::params![space, confirmed.map(|ids| json!(ids).to_string())], |r| {
            Ok(json!({
                "questionId": r.get::<_, String>(0)?,
                "bankId": r.get::<_, String>(1)?,
                "attemptsCount": r.get::<_, i64>(2)?,
                "correctCount": r.get::<_, i64>(3)?,
                "wrongCount": r.get::<_, i64>(4)?,
                "consecutiveCorrect": r.get::<_, i64>(5)?,
                "isWrong": r.get::<_, i64>(6)? != 0,
                "isFavorite": r.get::<_, i64>(7)? != 0,
                "lastResult": r.get::<_, Option<String>>(8)?,
                "lastAnsweredAt": r.get::<_, Option<String>>(9)?,
                "srsStage": r.get::<_, i64>(10)?,
                "srsEase": r.get::<_, f64>(11)?,
                "srsIntervalMinutes": r.get::<_, i64>(12)?,
                "srsDueAt": r.get::<_, Option<String>>(13)?,
                "wrongReason": r.get::<_, Option<String>>(14)?,
            }))
        })
        .map_err(|e| e.to_string())?;
    for r in st_rows {
        question_states.push(r.map_err(|e| e.to_string())?);
    }
    Ok(question_states)
}

fn export_schedule_section(conn: &Connection, space: &str) -> Result<Value, String> {
    let mut terms = Vec::new();
    let mut t_stmt = conn
        .prepare(
            "SELECT academic_year, term_code, semester_label, semester_start_date,
                    total_weeks, current_week_override
             FROM schedule_terms WHERE owner_space_id = ?1
             ORDER BY academic_year ASC, term_code ASC",
        )
        .map_err(|e| e.to_string())?;
    for r in t_stmt
        .query_map([space], |r| {
            Ok(json!({
                "academicYear": r.get::<_, String>(0)?,
                "termCode": r.get::<_, String>(1)?,
                "semesterLabel": r.get::<_, Option<String>>(2)?,
                "semesterStartDate": r.get::<_, Option<String>>(3)?,
                "totalWeeks": r.get::<_, i64>(4)?,
                "currentWeekOverride": r.get::<_, Option<i64>>(5)?,
            }))
        })
        .map_err(|e| e.to_string())?
    {
        terms.push(r.map_err(|e| e.to_string())?);
    }

    let mut courses = Vec::new();
    let mut c_stmt = conn
        .prepare(
            "SELECT academic_year, term_code, source, course_id, name, teacher, location, campus,
                    course_code, course_mark, course_mark_label, credits, course_nature,
                    teaching_class, weekday, start_section, end_section, weeks_json, weeks_text,
                    note, sort_order
             FROM schedule_courses
             WHERE owner_space_id = ?1 AND deleted_at IS NULL
             ORDER BY academic_year ASC, term_code ASC, source ASC, course_id ASC",
        )
        .map_err(|e| e.to_string())?;
    for r in c_stmt
        .query_map([space], |r| {
            Ok(json!({
                "academicYear": r.get::<_, String>(0)?,
                "termCode": r.get::<_, String>(1)?,
                "source": r.get::<_, String>(2)?,
                "courseId": r.get::<_, String>(3)?,
                "name": r.get::<_, String>(4)?,
                "teacher": r.get::<_, Option<String>>(5)?,
                "location": r.get::<_, Option<String>>(6)?,
                "campus": r.get::<_, Option<String>>(7)?,
                "courseCode": r.get::<_, Option<String>>(8)?,
                "courseMark": r.get::<_, Option<String>>(9)?,
                "courseMarkLabel": r.get::<_, Option<String>>(10)?,
                "credits": r.get::<_, Option<String>>(11)?,
                "courseNature": r.get::<_, Option<String>>(12)?,
                "teachingClass": r.get::<_, Option<String>>(13)?,
                "weekday": r.get::<_, i64>(14)?,
                "startSection": r.get::<_, i64>(15)?,
                "endSection": r.get::<_, i64>(16)?,
                "weeksJson": r.get::<_, String>(17)?,
                "weeksText": r.get::<_, Option<String>>(18)?,
                "note": r.get::<_, Option<String>>(19)?,
                "sortOrder": r.get::<_, i64>(20)?,
            }))
        })
        .map_err(|e| e.to_string())?
    {
        courses.push(r.map_err(|e| e.to_string())?);
    }

    let mut unscheduled = Vec::new();
    let mut u_stmt = conn.prepare(
        "SELECT academic_year, term_code, course_id, name, teacher, weeks_text, credits,
                campus, category, description, sort_order
         FROM schedule_unscheduled_courses WHERE owner_space_id = ?1
         ORDER BY academic_year, term_code, sort_order, course_id"
    ).map_err(|e| e.to_string())?;
    for row in u_stmt.query_map([space], |r| {
        Ok(json!({
            "academicYear": r.get::<_, String>(0)?,
            "termCode": r.get::<_, String>(1)?,
            "courseId": r.get::<_, String>(2)?,
            "name": r.get::<_, String>(3)?,
            "teacher": r.get::<_, Option<String>>(4)?,
            "weeksText": r.get::<_, Option<String>>(5)?,
            "credits": r.get::<_, Option<String>>(6)?,
            "campus": r.get::<_, Option<String>>(7)?,
            "category": r.get::<_, Option<String>>(8)?,
            "description": r.get::<_, Option<String>>(9)?,
            "sortOrder": r.get::<_, i64>(10)?,
        }))
    }).map_err(|e| e.to_string())? {
        unscheduled.push(row.map_err(|e| e.to_string())?);
    }

    let mut hidden = Vec::new();
    let mut h_stmt = conn
        .prepare(
            "SELECT academic_year, term_code, course_id, hidden_at
             FROM schedule_hidden_courses WHERE owner_space_id = ?1
             ORDER BY academic_year ASC, term_code ASC, course_id ASC",
        )
        .map_err(|e| e.to_string())?;
    for r in h_stmt
        .query_map([space], |r| {
            Ok(json!({
                "academicYear": r.get::<_, String>(0)?,
                "termCode": r.get::<_, String>(1)?,
                "courseId": r.get::<_, String>(2)?,
                "hiddenAt": r.get::<_, String>(3)?,
            }))
        })
        .map_err(|e| e.to_string())?
    {
        hidden.push(r.map_err(|e| e.to_string())?);
    }

    let settings = crate::features::schedule::repository::load_settings_on_conn(conn)?;
    Ok(json!({
        "settings": settings,
        "terms": terms,
        "courses": courses,
        "unscheduledCourses": unscheduled,
        "hidden": hidden,
    }))
}

fn export_exams_section(conn: &Connection, space: &str) -> Result<Value, String> {
    let mut terms = Vec::new();
    let mut t_stmt = conn
        .prepare(
            "SELECT academic_year, term_code, exam_type_id, semester_label, can_match_rescheduled
             FROM exam_terms WHERE owner_space_id = ?1
             ORDER BY academic_year ASC, term_code ASC, exam_type_id ASC",
        )
        .map_err(|e| e.to_string())?;
    for r in t_stmt
        .query_map([space], |r| {
            Ok(json!({
                "academicYear": r.get::<_, String>(0)?,
                "termCode": r.get::<_, String>(1)?,
                "examTypeId": r.get::<_, String>(2)?,
                "semesterLabel": r.get::<_, Option<String>>(3)?,
                "canMatchRescheduled": r.get::<_, i64>(4)? != 0,
            }))
        })
        .map_err(|e| e.to_string())?
    {
        terms.push(r.map_err(|e| e.to_string())?);
    }

    let mut items = Vec::new();
    let mut i_stmt = conn
        .prepare(
            "SELECT academic_year, term_code, exam_type_id, exam_id, course_name, exam_name,
                    starts_at, ends_at, location, campus, exam_method, retake_flag, course_code,
                    teaching_class, college, note, sort_order, exam_number
             FROM exam_items WHERE owner_space_id = ?1
             ORDER BY academic_year ASC, term_code ASC, exam_type_id ASC, exam_id ASC",
        )
        .map_err(|e| e.to_string())?;
    for r in i_stmt
        .query_map([space], |r| {
            Ok(json!({
                "academicYear": r.get::<_, String>(0)?,
                "termCode": r.get::<_, String>(1)?,
                "examTypeId": r.get::<_, String>(2)?,
                "examId": r.get::<_, String>(3)?,
                "courseName": r.get::<_, String>(4)?,
                "examName": r.get::<_, String>(5)?,
                "startsAt": r.get::<_, Option<String>>(6)?,
                "endsAt": r.get::<_, Option<String>>(7)?,
                "location": r.get::<_, Option<String>>(8)?,
                "campus": r.get::<_, Option<String>>(9)?,
                "examMethod": r.get::<_, Option<String>>(10)?,
                "retakeFlag": r.get::<_, Option<String>>(11)?,
                "courseCode": r.get::<_, Option<String>>(12)?,
                "teachingClass": r.get::<_, Option<String>>(13)?,
                "college": r.get::<_, Option<String>>(14)?,
                "note": r.get::<_, Option<String>>(15)?,
                "sortOrder": r.get::<_, i64>(16)?,
                "examNumber": r.get::<_, Option<String>>(17)?,
            }))
        })
        .map_err(|e| e.to_string())?
    {
        items.push(r.map_err(|e| e.to_string())?);
    }

    Ok(json!({ "terms": terms, "items": items }))
}

fn export_tasks_section(conn: &Connection, space: &str) -> Result<Value, String> {
    // 严格从洁净 Layer B `task_items` 导出，绝不 join Layer A `task_local_actions`
    let mut items = Vec::new();
    let mut stmt = conn
        .prepare(
            "SELECT task_id, event_type, title, course_name, course_id,
                    source_provider, due_at, time_range, remain_hint, question_num, status, sort_order
             FROM task_items
             WHERE owner_space_id = ?1 AND sync_scope = 'full'
             ORDER BY sort_order ASC, task_id ASC",
        )
        .map_err(|e| e.to_string())?;
    for r in stmt
        .query_map([space], |r| {
            Ok(json!({
                "taskId": r.get::<_, String>(0)?,
                "eventType": r.get::<_, String>(1)?,
                "title": r.get::<_, String>(2)?,
                "courseName": r.get::<_, Option<String>>(3)?,
                "courseId": r.get::<_, Option<String>>(4)?,
                "sourceProvider": r.get::<_, String>(5)?,
                "dueAt": r.get::<_, Option<String>>(6)?,
                "timeRange": r.get::<_, Option<String>>(7)?,
                "remainHint": r.get::<_, Option<String>>(8)?,
                "questionNum": r.get::<_, Option<i64>>(9)?,
                "status": r.get::<_, String>(10)?,
                "sortOrder": r.get::<_, i64>(11)?,
            }))
        })
        .map_err(|e| e.to_string())?
    {
        items.push(r.map_err(|e| e.to_string())?);
    }

    let mut ignored_tasks = Vec::new();
    let mut ignored_stmt = conn
        .prepare(
            "SELECT task_id, aggregate_id, title, course_name, course_id, event_type,
                    due_at, ignored_at, sort_order
             FROM task_ignored_tasks
             WHERE owner_space_id = ?1
             ORDER BY sort_order ASC, task_id ASC",
        )
        .map_err(|e| e.to_string())?;
    for row in ignored_stmt
        .query_map([space], |r| {
            Ok(json!({
                "taskId": r.get::<_, String>(0)?,
                "aggregateId": r.get::<_, Option<i64>>(1)?.map(|value| value != 0),
                "title": r.get::<_, String>(2)?,
                "courseName": r.get::<_, Option<String>>(3)?,
                "courseId": r.get::<_, Option<String>>(4)?,
                "eventType": r.get::<_, Option<String>>(5)?,
                "dueAt": r.get::<_, Option<String>>(6)?,
                "ignoredAt": r.get::<_, String>(7)?,
                "sortOrder": r.get::<_, i64>(8)?,
            }))
        })
        .map_err(|e| e.to_string())?
    {
        ignored_tasks.push(row.map_err(|e| e.to_string())?);
    }

    let mut ignored_courses = Vec::new();
    let mut ignored_course_stmt = conn
        .prepare(
            "SELECT course_key, course_id, course_name, ignored_at, sort_order
             FROM task_ignored_courses
             WHERE owner_space_id = ?1
             ORDER BY sort_order ASC, course_key ASC",
        )
        .map_err(|e| e.to_string())?;
    for row in ignored_course_stmt
        .query_map([space], |r| {
            Ok(json!({
                "key": r.get::<_, String>(0)?,
                "courseId": r.get::<_, Option<String>>(1)?,
                "courseName": r.get::<_, String>(2)?,
                "ignoredAt": r.get::<_, String>(3)?,
                "sortOrder": r.get::<_, i64>(4)?,
            }))
        })
        .map_err(|e| e.to_string())?
    {
        ignored_courses.push(row.map_err(|e| e.to_string())?);
    }

    Ok(json!({
        "items": items,
        "ignoredTasks": ignored_tasks,
        "ignoredCourses": ignored_courses,
    }))
}

fn load_campus_snapshot_value(
    conn: &Connection,
    space: &str,
    snapshot_type: &str,
) -> Result<Option<Value>, String> {
    let raw: Option<String> = conn
        .query_row(
            "SELECT payload_json FROM campus_snapshots
             WHERE owner_space_id = ?1 AND snapshot_type = ?2",
            params![space, snapshot_type],
            |r| r.get(0),
        )
        .optional()
        .map_err(|e| format!("读取校园摘要失败：{e}"))?;
    raw.map(|s| serde_json::from_str::<Value>(&s).map_err(|e| format!("校园摘要格式无效：{e}")))
        .transpose()
}

fn export_preferences_section(conn: &Connection, space: &str) -> Result<Value, String> {
    let mut prefs = serde_json::Map::new();
    let mut stmt = conn
        .prepare(
            "SELECT pref_key, value_json FROM app_preferences
             WHERE owner_space_id = ?1 AND pref_key NOT LIKE 'cloud.%' AND pref_key != ?2
             ORDER BY pref_key ASC",
        )
        .map_err(|e| e.to_string())?;
    for r in stmt
        .query_map(params![space, CLOUD_PREFS_KEY], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
        })
        .map_err(|e| e.to_string())?
    {
        let (k, v) = r.map_err(|e| e.to_string())?;
        if is_local_only_pref_key(&k) {
            continue;
        }
        if let Ok(parsed) = serde_json::from_str::<Value>(&v) {
            prefs.insert(k, parsed);
        }
    }
    Ok(Value::Object(prefs))
}

/// 生成供 Function 2 MCP 只读工具查询的脱敏快照（仅包含用户已勾选同步的数据类别）。
pub fn build_mcp_snapshot_on_conn(
    conn: &Connection,
    prefs: &CloudSyncScopePreferences,
) -> Result<Value, String> {
    let space = active_owner_space_id(conn)?;
    let now_iso = now_iso_shanghai();

    let mut review_plan = Vec::new();
    let mut weak_topics = Vec::new();
    let mut wrong_questions = Vec::new();

    if prefs.question_bank {
        let mut stmt = conn
            .prepare(
                "SELECT b.id, b.name, b.target_exam_date,
                        (SELECT COUNT(*) FROM qb_questions q WHERE q.bank_id = b.id AND q.deleted_at IS NULL),
                        (SELECT COUNT(*) FROM qb_question_states s JOIN qb_questions q ON q.id = s.question_id AND q.deleted_at IS NULL WHERE s.bank_id = b.id AND s.is_wrong = 1)
                 FROM qb_banks b WHERE b.owner_space_id = ?1 AND b.deleted_at IS NULL
                 ORDER BY b.updated_at DESC",
            )
            .map_err(|e| e.to_string())?;
        let now = superwzbc_qb_core::history::timestamp(&now_iso).ok_or("同步时间无效")?;
        for r in stmt
            .query_map(params![&space], |r| {
                Ok(json!({
                    "bankId": r.get::<_, String>(0)?,
                    "bankName": r.get::<_, String>(1)?,
                    "targetExamDate": r.get::<_, Option<String>>(2)?,
                    "totalQuestions": r.get::<_, i64>(3)?,
                    "wrongCount": r.get::<_, i64>(4)?,
                }))
            })
            .map_err(|e| e.to_string())?
        {
            let mut row = r.map_err(|e| e.to_string())?;
            let days = superwzbc_qb_core::srs::days_until_exam_date(row["targetExamDate"].as_str(), now);
            let id = row["bankId"].as_str().ok_or("题库编号无效")?;
            let plan = crate::features::question_bank::repository::load_review_plan(conn, id, days, now)?;
            row["dueCount"] = json!(plan.due_ids.len());
            review_plan.push(row);
        }

        let mut wt_stmt = conn
            .prepare(
                "SELECT q.bank_id, b.name, q.chapter, COUNT(*) AS total_cnt,
                        SUM(CASE WHEN COALESCE(s.is_wrong, 0) = 1 THEN 1 ELSE 0 END) AS wrong_cnt
                 FROM qb_questions q
                 JOIN qb_banks b ON b.id = q.bank_id AND b.deleted_at IS NULL
                 LEFT JOIN qb_question_states s ON s.question_id = q.id
                 WHERE q.owner_space_id = ?1 AND q.deleted_at IS NULL
                 GROUP BY q.bank_id, q.chapter
                 HAVING wrong_cnt > 0
                 ORDER BY wrong_cnt DESC LIMIT 30",
            )
            .map_err(|e| e.to_string())?;
        for r in wt_stmt
            .query_map([&space], |r| {
                let total = r.get::<_, i64>(3)?.max(1);
                let wrong = r.get::<_, i64>(4)?;
                Ok(json!({
                    "bankId": r.get::<_, String>(0)?,
                    "bankName": r.get::<_, String>(1)?,
                    "chapter": r.get::<_, String>(2)?,
                    "totalQuestions": total,
                    "wrongCount": wrong,
                    "wrongRate": ((wrong as f64) / (total as f64) * 1000.0).round() / 1000.0,
                }))
            })
            .map_err(|e| e.to_string())?
        {
            weak_topics.push(r.map_err(|e| e.to_string())?);
        }

        let mut wq_stmt = conn
            .prepare(
                "SELECT q.id, q.bank_id, b.name, q.chapter, q.type_label, q.stem, q.explanation, q.user_note, s.wrong_count
                 FROM qb_questions q
                 JOIN qb_banks b ON b.id = q.bank_id AND b.deleted_at IS NULL
                 JOIN qb_question_states s ON s.question_id = q.id AND s.is_wrong = 1
                 WHERE q.owner_space_id = ?1 AND q.deleted_at IS NULL
                 ORDER BY s.wrong_count DESC, q.order_in_bank ASC LIMIT 50",
            )
            .map_err(|e| e.to_string())?;
        for r in wq_stmt
            .query_map([&space], |r| {
                Ok(json!({
                    "questionId": r.get::<_, String>(0)?,
                    "bankId": r.get::<_, String>(1)?,
                    "bankName": r.get::<_, String>(2)?,
                    "chapter": r.get::<_, String>(3)?,
                    "typeLabel": r.get::<_, String>(4)?,
                    "stem": r.get::<_, String>(5)?,
                    "explanation": r.get::<_, Option<String>>(6)?,
                    "userNote": r.get::<_, Option<String>>(7)?,
                    "wrongCount": r.get::<_, i64>(8)?,
                }))
            })
            .map_err(|e| e.to_string())?
        {
            wrong_questions.push(r.map_err(|e| e.to_string())?);
        }
    }

    let mut snap = serde_json::Map::new();
    snap.insert("generatedAt".to_string(), Value::String(now_iso));
    snap.insert(
        "study".to_string(),
        json!({
            "reviewPlan": review_plan,
            "weakTopics": weak_topics,
            "wrongQuestions": wrong_questions,
        }),
    );
    if prefs.schedule {
        snap.insert("schedule".to_string(), export_schedule_section(conn, &space)?);
    }
    if prefs.exams {
        snap.insert("exams".to_string(), export_exams_section(conn, &space)?);
    }
    if prefs.tasks {
        snap.insert("tasks".to_string(), export_tasks_section(conn, &space)?);
    }

    let mut countdowns = Vec::new();
    let mut c_stmt = conn
        .prepare(
            "SELECT id, title, target_date, category, is_pinned
             FROM countdown_items WHERE owner_space_id = ?1 AND deleted_at IS NULL
             ORDER BY is_pinned DESC, target_date ASC",
        )
        .map_err(|e| e.to_string())?;
    for r in c_stmt
        .query_map([&space], |r| {
            Ok(json!({
                "id": r.get::<_, String>(0)?,
                "title": r.get::<_, String>(1)?,
                "targetDate": r.get::<_, String>(2)?,
                "category": r.get::<_, String>(3)?,
                "isPinned": r.get::<_, i64>(4)? != 0,
            }))
        })
        .map_err(|e| e.to_string())?
    {
        countdowns.push(r.map_err(|e| e.to_string())?);
    }
    snap.insert("countdowns".to_string(), json!({ "items": countdowns }));

    let mut out = Value::Object(snap);
    fit_mcp_snapshot_to_limit(&mut out);
    assert_no_forbidden_payload_fields(&out, "$mcpSnapshot")?;
    Ok(out)
}

fn trim_mcp_array(snapshot: &mut Value, path: &[&str]) -> bool {
    let mut current = snapshot;
    for key in path {
        let Some(next) = current.get_mut(*key) else {
            return false;
        };
        current = next;
    }
    let Some(items) = current.as_array_mut() else {
        return false;
    };
    if items.is_empty() {
        return false;
    }
    let next_len = if items.len() <= 1 {
        0
    } else {
        (items.len() * 3) / 4
    };
    items.truncate(next_len);
    true
}

fn fit_mcp_snapshot_to_limit(snapshot: &mut Value) {
    let target = MAX_MCP_SNAPSHOT_BYTES.saturating_sub(64);
    let paths: &[&[&str]] = &[
        &["study", "wrongQuestions"],
        &["tasks", "items"],
        &["exams", "items"],
        &["schedule", "courses"],
        &["study", "weakTopics"],
        &["study", "reviewPlan"],
        &["schedule", "unscheduledCourses"],
        &["countdowns", "items"],
        &["schedule", "hidden"],
    ];
    let mut truncated = false;
    while serde_json::to_vec(snapshot).map(|bytes| bytes.len()).unwrap_or(usize::MAX) > target {
        let changed = paths
            .iter()
            .any(|path| trim_mcp_array(snapshot, path));
        if !changed {
            break;
        }
        truncated = true;
    }
    if serde_json::to_vec(snapshot).map(|bytes| bytes.len()).unwrap_or(usize::MAX) > target {
        for key in ["tasks", "schedule", "exams", "countdowns"] {
            let removed = snapshot
                .as_object_mut()
                .and_then(|obj| obj.remove(key))
                .is_some();
            if removed {
                truncated = true;
            }
            if serde_json::to_vec(snapshot)
                .map(|bytes| bytes.len())
                .unwrap_or(usize::MAX)
                <= target
            {
                break;
            }
        }
    }
    if serde_json::to_vec(snapshot).map(|bytes| bytes.len()).unwrap_or(usize::MAX) > target {
        if let Some(obj) = snapshot.as_object_mut() {
            obj.insert(
                "study".to_string(),
                json!({ "reviewPlan": [], "weakTopics": [], "wrongQuestions": [] }),
            );
            truncated = true;
        }
    }
    if truncated {
        if let Some(obj) = snapshot.as_object_mut() {
            obj.insert("truncated".to_string(), Value::Bool(true));
        }
    }
}

/// 打包并 gzip 压缩白名单 JSON；返回 `(gzip_base64, sha256_hex, byte_length, content_fingerprint)`。
/// 其中 `content_fingerprint` 忽略 `exportedAt` 变化，确保「相同课表/题库连续刷新十次零新增上传」。
pub fn pack_gzip_payload(payload: &Value) -> Result<(String, String, usize, String), String> {
    pack_gzip_payload_with_limit(payload, MAX_SYNC_CHUNK_BYTES)
}

pub fn pack_gzip_payload_with_limit(
    payload: &Value,
    max_bytes: usize,
) -> Result<(String, String, usize, String), String> {
    assert_no_forbidden_payload_fields(payload, "$")?;

    // 计算稳定内容指纹（剥离 exportedAt，仅看真实业务变更）
    let mut stable_val = payload.clone();
    if let Some(obj) = stable_val.as_object_mut() {
        obj.remove("exportedAt");
    }
    let stable_bytes =
        serde_json::to_vec(&stable_val).map_err(|e| format!("序列化规范化内容失败：{}", e))?;
    let content_fingerprint = hex_sha256(&stable_bytes);

    let raw_bytes = serde_json::to_vec(payload).map_err(|e| format!("序列化同步包失败：{}", e))?;
    let mut encoder = GzEncoder::new(Vec::new(), Compression::default());
    encoder
        .write_all(&raw_bytes)
        .map_err(|e| format!("压缩同步包失败：{}", e))?;
    let gz_bytes = encoder
        .finish()
        .map_err(|e| format!("完成压缩同步包失败：{}", e))?;

    if gz_bytes.len() > max_bytes {
        return Err(format!(
            "单次压缩同步包体积 {} 字节超出当前 {} 字节安全上限，请先归档或拆分大题库",
            gz_bytes.len(),
            max_bytes
        ));
    }

    let sha = hex_sha256(&gz_bytes);
    let b64 = base64::engine::general_purpose::STANDARD.encode(&gz_bytes);
    Ok((b64, sha, gz_bytes.len(), content_fingerprint))
}

pub fn decode_and_verify_backup(
    file_id: &str,
    payload_gzip_base64: &str,
    expected_sha256: Option<&str>,
) -> Result<(CloudSyncBundle, RestorePreview), String> {
    let gz_bytes = base64::engine::general_purpose::STANDARD
        .decode(payload_gzip_base64.trim())
        .map_err(|_| "BACKUP_INVALID: 备份内容 Base64 解码失败".to_string())?;
    let expected = expected_sha256.ok_or_else(|| "BACKUP_INVALID: 缺少备份校验值".to_string())?;
    if gz_bytes.len() > MAX_SYNC_CHUNK_BYTES || hex_sha256(&gz_bytes) != expected {
        return Err("BACKUP_INVALID: 备份大小或 SHA-256 完整性校验失败".to_string());
    }
    const MAX_DECODED_BYTES: u64 = 64 * 1024 * 1024;
    let mut raw_text = String::new();
    GzDecoder::new(&gz_bytes[..])
        .take(MAX_DECODED_BYTES + 1)
        .read_to_string(&mut raw_text)
        .map_err(|_| "BACKUP_INVALID: 备份 Gzip 解压失败，文件可能已损坏".to_string())?;
    if raw_text.len() as u64 > MAX_DECODED_BYTES {
        return Err("BACKUP_INVALID: 备份解压后体积超过安全上限".to_string());
    }
    let value: Value = serde_json::from_str(&raw_text)
        .map_err(|_| "BACKUP_INVALID: 备份 JSON 结构已损坏".to_string())?;
    assert_no_forbidden_payload_fields(&value, "$restore")?;

    let mut bundle: CloudSyncBundle = serde_json::from_value(value)
        .map_err(|e| format!("BACKUP_INVALID: 备份结构不兼容（{}）", e))?;
    super::restore::normalize_backup(&mut bundle)?;
    if bundle.schema_version != CLOUD_BUNDLE_SCHEMA_VERSION {
        return Err(format!(
            "BACKUP_INVALID: 不支持的备份格式版本 v{}",
            bundle.schema_version
        ));
    }

    let current_school = &active_school_manifest().school_id;
    let schedule_course_count = bundle
        .schedule
        .as_ref()
        .and_then(|s| s["courses"].as_array())
        .map(|a| a.len())
        .unwrap_or(0);
    let campus_exam_count = bundle
        .exams
        .as_ref()
        .and_then(|e| e["items"].as_array())
        .map(|a| a.len())
        .unwrap_or(0);
    let task_count = bundle
        .tasks
        .as_ref()
        .and_then(|t| t["items"].as_array())
        .map(|a| a.len())
        .unwrap_or(0);

    let extract_nav_preview = |key: &str| -> Option<Vec<String>> {
        let prefs = bundle.preferences.as_ref()?.as_object()?;
        let val = prefs.get(key)?;
        let parsed = parse_navigation_pref_value(val, 0, None);
        if matches!(parsed.state.as_str(), "valid" | "unsupported") {
            Some(parsed.pinned)
        } else {
            None
        }
    };

    let preview = RestorePreview {
        file_id: file_id.to_string(),
        schema_version: bundle.schema_version,
        school_id: bundle.school_id.clone(),
        exported_at: bundle.exported_at.clone(),
        bank_count: bundle.banks.len(),
        question_count: bundle.questions.len(),
        learning_event_count: bundle.learning_events.len(),
        exam_session_count: bundle.exam_sessions.len(),
        countdown_count: bundle.countdowns.len(),
        schedule_course_count,
        campus_exam_count,
        task_count,
        has_electricity_summary: bundle.electricity_summary.is_some(),
        has_library_seat_summary: bundle.library_seat_summary.is_some(),
        navigation_mobile_pinned: extract_nav_preview(NAV_MOBILE_PREF_KEY),
        navigation_desktop_pinned: extract_nav_preview(NAV_DESKTOP_PREF_KEY),
        school_matches: &bundle.school_id == current_school,
        local_state_fingerprint: None,
        backup_version: None,
        effective_version: None,
        is_latest_backup: None,
        appended_progress_event_count: None,
        includes_latest_progress: None,
    };

    Ok((bundle, preview))
}

pub const PRE_RESTORE_BACKUP_PREFIX: &str = "superwzbc_v3.pre_restore_";
pub const PRE_RESTORE_BACKUP_SUFFIX: &str = ".db.bak";
const MAX_PRE_RESTORE_BACKUPS: usize = 2;

fn is_pre_restore_primary_backup(name: &str) -> bool {
    name.starts_with(PRE_RESTORE_BACKUP_PREFIX) && name.ends_with(PRE_RESTORE_BACKUP_SUFFIX)
}

fn is_pre_restore_backup_artifact(name: &str) -> bool {
    name.starts_with(PRE_RESTORE_BACKUP_PREFIX)
        && (name.ends_with(PRE_RESTORE_BACKUP_SUFFIX)
            || name.ends_with(".db.bak-wal")
            || name.ends_with(".db.bak-shm"))
}

fn remove_pre_restore_artifact_with_sidecars(path: &Path) -> Result<usize, String> {
    let mut removed = 0usize;
    if path.exists() {
        std::fs::remove_file(path)
            .map_err(|e| format!("删除恢复前安全副本失败（{}）：{}", path.display(), e))?;
        removed += 1;
    }
    if let Some(name) = path.file_name().and_then(|n| n.to_str()) {
        for suffix in ["-wal", "-shm"] {
            let sidecar = path.with_file_name(format!("{}{}", name, suffix));
            if sidecar.exists() {
                std::fs::remove_file(&sidecar).map_err(|e| {
                    format!("删除恢复前安全副本伴随文件失败（{}）：{}", sidecar.display(), e)
                })?;
                removed += 1;
            }
        }
    }
    Ok(removed)
}

/// 滚动裁剪超过保留上限的历史恢复前安全副本，按时间戳保留最新 `keep` 份。
pub fn prune_old_pre_restore_snapshots(data_dir: &Path, keep: usize) -> Result<usize, String> {
    let Ok(entries) = std::fs::read_dir(data_dir) else {
        return Ok(0);
    };
    let mut backups: Vec<(String, std::path::PathBuf)> = entries
        .flatten()
        .filter_map(|entry| {
            let path = entry.path();
            if !path.is_file() {
                return None;
            }
            let name = path.file_name()?.to_str()?.to_string();
            if is_pre_restore_primary_backup(&name) {
                Some((name, path))
            } else {
                None
            }
        })
        .collect();
    backups.sort_by(|a, b| b.0.cmp(&a.0));
    let mut removed = 0usize;
    for (_, path) in backups.into_iter().skip(keep) {
        removed += remove_pre_restore_artifact_with_sidecars(&path)?;
    }
    Ok(removed)
}

/// 清除数据目录下全部恢复前安全副本（`.db.bak` 及伴随 `-wal`/`-shm`），失败时显式报错。
pub fn clear_pre_restore_safety_snapshots(data_dir: &Path) -> Result<usize, String> {
    let entries = match std::fs::read_dir(data_dir) {
        Ok(rd) => rd,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(0),
        Err(err) => return Err(format!("读取数据目录安全副本失败：{}", err)),
    };
    let mut removed = 0usize;
    let mut errors = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_file() {
            continue;
        }
        let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
            continue;
        };
        if !is_pre_restore_backup_artifact(name) {
            continue;
        }
        match std::fs::remove_file(&path) {
            Ok(()) => removed += 1,
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
            Err(err) => errors.push(format!("{} ({})", name, err)),
        }
    }
    if !errors.is_empty() {
        return Err(format!(
            "未能彻底清除恢复前安全副本：{}",
            errors.join("；")
        ));
    }
    Ok(removed)
}

/// 由恢复事务持有写锁时，通过独立读连接复制一致性快照，包含尚未 checkpoint 的 WAL。
pub fn create_pre_restore_safety_snapshot(db_path: Option<&Path>) -> Result<Option<String>, String> {
    let Some(path) = db_path else {
        return Ok(None);
    };
    let ts = crate::shared::time::now_shanghai_ms();
    let backup_path = path.with_file_name(format!(
        "{}{}{}",
        PRE_RESTORE_BACKUP_PREFIX, ts, PRE_RESTORE_BACKUP_SUFFIX
    ));
    let dest = backup_path.to_str().ok_or("备份目录名无法解析")?;
    let source = Connection::open_with_flags(path, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)
        .map_err(|e| format!("打开恢复前快照源库失败：{e}"))?;
    source
        .execute("VACUUM INTO ?1", [dest])
        .map_err(|e| format!("创建恢复前本机安全副本失败：{e}"))?;
    if let Some(parent) = path.parent() {
        let _ = prune_old_pre_restore_snapshots(parent, MAX_PRE_RESTORE_BACKUPS);
    }
    Ok(Some(dest.to_string()))
}


pub fn hex_sha256(bytes: &[u8]) -> String {
    Sha256::digest(bytes)
        .iter()
        .map(|b| format!("{:02x}", b))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::shared::db::Database;

    #[test]
    fn whitelist_packager_excludes_private_fields_and_is_deterministic() {
        let db = Database::open_in_memory().expect("open db");
        let now = now_iso_shanghai();
        db.write_tx_sync(|tx| {
            // 在 Layer A 植入敏感信息：登录账号、task action_url、电费房间号、充值记录
            tx.execute(
                "INSERT INTO accounts (provider_id, status, account_identifier, updated_at)
                 VALUES ('portal', 'authenticated', '20240001', ?1)",
                [&now],
            ).map_err(|e| e.to_string())?;
            tx.execute(
                "INSERT INTO task_items (owner_space_id, sync_scope, origin, task_id, event_type, title, source_provider, status)
                 VALUES ('local', 'full', 'live', 't1', 'work', '高数作业', 'chaoxing', 'pending')",
                [],
            ).map_err(|e| e.to_string())?;
            tx.execute(
                "INSERT INTO task_local_actions (sync_scope, task_id, action_url)
                 VALUES ('full', 't1', 'https://mooc.chaoxing.com/?cx_p_token=SECRET')",
                [],
            ).map_err(|e| e.to_string())?;
            tx.execute(
                "INSERT INTO electricity_summary (id, room_label, remaining_kwh, last_synced_at)
                 VALUES (1, '12栋304室', 55.2, ?1)",
                [&now],
            ).map_err(|e| e.to_string())?;
            tx.execute(
                "INSERT INTO campus_snapshots (owner_space_id, snapshot_type, origin, payload_json, synced_at, updated_at)
                 VALUES ('local', 'electricity_summary', 'live', '{\"remainingKwh\":55.2}', ?1, ?1)",
                [&now],
            ).map_err(|e| e.to_string())?;
            tx.execute(
                "INSERT INTO schedule_terms (owner_space_id, academic_year, term_code, origin, semester_label, updated_at)
                 VALUES ('local', '2026', '3', 'live', '2026-2027 第1学期', ?1)",
                [&now],
            ).map_err(|e| e.to_string())?;
            tx.execute(
                "INSERT INTO schedule_courses (
                     owner_space_id, academic_year, term_code, source, origin, course_id,
                     name, weekday, start_section, end_section, weeks_json, weeks_mask, updated_at
                 ) VALUES ('local', '2026', '3', 'jwxt', 'live', 'c1', '高等数学', 1, 1, 2, '[1,2]', 3, ?1)",
                [&now],
            ).map_err(|e| e.to_string())?;
            Ok(())
        }).unwrap();

        let prefs = CloudSyncScopePreferences {
            cloud_sync_enabled: true,
            question_bank: true,
            schedule: true,
            exams: true,
            tasks: true,
            electricity_summary: true,
            library_seat_summary: true,
            preferences: true,
            auto_nightly_sync: true,
            auto_progress_sync: true,
        };

        // 连续导出打包 10 次，校验完全不含敏感字段且稳定内容指纹 10 次全一致（零冗余上传）
        let mut first_fp: Option<String> = None;
        for _ in 0..10 {
            let bundle = db
                .read_sync(|conn| build_full_whitelist_bundle_on_conn(conn, &prefs))
                .expect("build bundle");
            let val = serde_json::to_value(&bundle).unwrap();
            let raw = val.to_string();
            assert!(!raw.contains("20240001"));
            assert!(!raw.contains("cx_p_token"));
            assert!(!raw.contains("action_url"));
            assert!(!raw.contains("12栋304室"));
            assert!(!raw.contains("room_label"));

            let (_b64, _sha, _len, fp) = pack_gzip_payload(&val).expect("pack gzip");
            if let Some(ref expected) = first_fp {
                assert_eq!(&fp, expected);
            } else {
                first_fp = Some(fp);
            }
        }
    }

    #[test]
    fn restore_into_fresh_device_preserves_local_accounts_and_rejects_corrupt_backup() {
        let src_db = Database::open_in_memory().unwrap();
        let now = now_iso_shanghai();
        src_db.write_tx_sync(|tx| {
            tx.execute(
                "INSERT INTO qb_banks (id, owner_space_id, name, created_at, updated_at)
                 VALUES ('b1', 'local', '毛概', ?1, ?1)",
                [&now],
            ).map_err(|e| e.to_string())?;
            tx.execute(
                "INSERT INTO qb_questions (
                     id, owner_space_id, bank_id, question_type, stem, answer_json, user_note, fingerprint, created_at, updated_at
                 ) VALUES ('q1', 'local', 'b1', 'single_choice', '测试题干', '\"A\"', '联系老师 13812345678', 'fp1', ?1, ?1)",
                [&now],
            ).map_err(|e| e.to_string())?;
            tx.execute(
                "INSERT INTO schedule_terms (owner_space_id, academic_year, term_code, origin, semester_label, updated_at)
                 VALUES ('local', '2026', '3', 'live', '2026-2027 第1学期', ?1)",
                [&now],
            ).map_err(|e| e.to_string())?;
            tx.execute(
                "INSERT INTO schedule_courses (
                     owner_space_id, academic_year, term_code, source, origin, course_id,
                     name, weekday, start_section, end_section, weeks_json, weeks_mask, updated_at
                 ) VALUES ('local', '2026', '3', 'jwxt', 'live', 'c1', '数据结构', 3, 3, 4, '[1,2]', 3, ?1)",
                [&now],
            ).map_err(|e| e.to_string())?;
            Ok(())
        }).unwrap();

        let prefs = CloudSyncScopePreferences {
            cloud_sync_enabled: true,
            question_bank: true,
            schedule: true,
            ..Default::default()
        };
        let bundle = src_db
            .read_sync(|conn| build_full_whitelist_bundle_on_conn(conn, &prefs))
            .unwrap();
        let findings = scan_free_text_sensitive_findings(&bundle);
        assert_eq!(findings.len(), 1);
        assert!(findings[0].reason.contains("手机号"));

        let (b64, sha, _, _) = pack_gzip_payload(&serde_json::to_value(&bundle).unwrap()).unwrap();

        // 损坏的备份必须拦截
        assert!(decode_and_verify_backup("bad", "!!!not_base64!!!", Some(&sha)).is_err());

        // 恢复到一台全新设备（无校园登录态）
        let dst_db = Database::open_in_memory().unwrap();
        let (decoded, preview) = decode_and_verify_backup("f1", &b64, Some(&sha)).unwrap();
        assert_eq!(preview.bank_count, 1);
        assert_eq!(preview.schedule_course_count, 1);
        assert!(preview.school_matches);

        dst_db.write_tx_sync(|tx| {
            let res = apply_restore_bundle_on_tx(tx, &decoded, "copy", None)?;
            assert!(res.verified_ok);
            assert_eq!(res.restored_banks, 1);
            assert_eq!(res.restored_courses, 1);
            // 确认新设备依然没有任何校园登录态（不继承原设备登录）
            let acct_count: i64 = tx
                .query_row("SELECT COUNT(*) FROM accounts", [], |r| r.get(0))
                .unwrap();
            assert_eq!(acct_count, 0);
            // 确认课表已被恢复且可读
            let sched = crate::features::schedule::repository::load_jwxt_cache_on_conn(
                tx, "local", "2026", "3",
            )?
            .expect("restored schedule readable on fresh device");
            assert_eq!(sched.courses[0].name, "数据结构");
            Ok(())
        }).unwrap();
    }
}
