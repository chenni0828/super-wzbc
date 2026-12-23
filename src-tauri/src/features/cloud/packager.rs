use crate::features::cloud::models::{
    CloudSyncBundle, ExecuteRestoreResult, RestorePreview, SensitiveScanFinding,
};
use crate::features::sync_center::models::CloudSyncScopePreferences;
use crate::shared::db::{active_owner_space_id, local_device_id};
use crate::shared::school::active_school_manifest;
use crate::shared::time::now_iso_shanghai;
use base64::Engine;
use flate2::read::GzDecoder;
use flate2::write::GzEncoder;
use flate2::Compression;
use rusqlite::{params, Connection, Transaction};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::fs;
use std::io::{Read, Write};
use std::path::Path;

pub const CLOUD_BUNDLE_SCHEMA_VERSION: u32 = 1;
pub const MAX_SYNC_CHUNK_BYTES: usize = 2 * 1024 * 1024;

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
                if FORBIDDEN_KEYS.contains(&lower.as_str()) {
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

    for q in &bundle.questions {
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
    for c in &bundle.countdowns {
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
                        exam_finish_buffer_days, created_at, updated_at, revision, deleted_at
                 FROM qb_banks WHERE owner_space_id = ?1 ORDER BY id ASC",
            )
            .map_err(|e| format!("打包题库失败：{}", e))?;
        let rows = stmt
            .query_map([&space], |r| {
                Ok(json!({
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
                }))
            })
            .map_err(|e| format!("读取题库打包行失败：{}", e))?;
        for r in rows {
            banks.push(r.map_err(|e| e.to_string())?);
        }

        let mut q_stmt = conn
            .prepare(
                "SELECT id, bank_id, grading_revision, question_type, type_label, chapter, section,
                        order_in_bank, stem, options_json, answer_json, explanation, user_note,
                        media_json, fingerprint, created_at, updated_at, revision, deleted_at
                 FROM qb_questions WHERE owner_space_id = ?1 ORDER BY bank_id ASC, order_in_bank ASC, id ASC",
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

        let mut ev_stmt = conn
            .prepare(
                "SELECT event_id, device_id, bank_id, question_id, event_type, target_event_id,
                        source_mode, rating, result, bool_value, occurred_at
                 FROM qb_learning_events WHERE owner_space_id = ?1 ORDER BY occurred_at ASC, event_id ASC",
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

        let mut st_stmt = conn
            .prepare(
                "SELECT question_id, bank_id, attempts_count, correct_count, wrong_count,
                        consecutive_correct, is_wrong, is_favorite, last_result, last_answered_at,
                        srs_stage, srs_ease, srs_interval_minutes, srs_due_at, wrong_reason
                 FROM qb_question_states WHERE owner_space_id = ?1 ORDER BY question_id ASC",
            )
            .map_err(|e| e.to_string())?;
        let st_rows = st_stmt
            .query_map([&space], |r| {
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

        let mut es_stmt = conn
            .prepare(
                "SELECT id, bank_id, title, duration_minutes, total_score, earned_score,
                        config_json, status, started_at, submitted_at, elapsed_seconds,
                        writer_device_id, revision, updated_at, deleted_at
                 FROM qb_exam_sessions WHERE owner_space_id = ?1 ORDER BY id ASC",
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
                 WHERE s.owner_space_id = ?1 ORDER BY i.exam_id ASC, i.item_order ASC",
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
                    "sourceExamRef": r.get::<_, Option<String>>(9)?,
                    "createdAt": r.get::<_, String>(10)?,
                    "updatedAt": r.get::<_, String>(11)?,
                    "revision": r.get::<_, i64>(12)?,
                    "deletedAt": r.get::<_, Option<String>>(13)?,
                }))
            })
            .map_err(|e| e.to_string())?;
        for r in rows {
            countdowns.push(r.map_err(|e| e.to_string())?);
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

    Ok(json!({
        "terms": terms,
        "courses": courses,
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
                "startsAt": r.get::<_, String>(6)?,
                "endsAt": r.get::<_, String>(7)?,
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
            "SELECT sync_scope, task_id, event_type, title, course_name, course_id,
                    source_provider, due_at, time_range, remain_hint, question_num, status, sort_order
             FROM task_items WHERE owner_space_id = ?1
             ORDER BY sync_scope ASC, sort_order ASC, task_id ASC",
        )
        .map_err(|e| e.to_string())?;
    for r in stmt
        .query_map([space], |r| {
            Ok(json!({
                "syncScope": r.get::<_, String>(0)?,
                "taskId": r.get::<_, String>(1)?,
                "eventType": r.get::<_, String>(2)?,
                "title": r.get::<_, String>(3)?,
                "courseName": r.get::<_, Option<String>>(4)?,
                "courseId": r.get::<_, Option<String>>(5)?,
                "sourceProvider": r.get::<_, String>(6)?,
                "dueAt": r.get::<_, Option<String>>(7)?,
                "timeRange": r.get::<_, Option<String>>(8)?,
                "remainHint": r.get::<_, Option<String>>(9)?,
                "questionNum": r.get::<_, Option<i64>>(10)?,
                "status": r.get::<_, String>(11)?,
                "sortOrder": r.get::<_, i64>(12)?,
            }))
        })
        .map_err(|e| e.to_string())?
    {
        items.push(r.map_err(|e| e.to_string())?);
    }
    Ok(json!({ "items": items }))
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
        .ok();
    Ok(raw.and_then(|s| serde_json::from_str::<Value>(&s).ok()))
}

fn export_preferences_section(conn: &Connection, space: &str) -> Result<Value, String> {
    let mut prefs = serde_json::Map::new();
    let mut stmt = conn
        .prepare(
            "SELECT pref_key, value_json FROM app_preferences
             WHERE owner_space_id = ?1 AND pref_key NOT LIKE 'cloud.%'
             ORDER BY pref_key ASC",
        )
        .map_err(|e| e.to_string())?;
    for r in stmt
        .query_map([space], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
        })
        .map_err(|e| e.to_string())?
    {
        let (k, v) = r.map_err(|e| e.to_string())?;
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
                        (SELECT COUNT(*) FROM qb_question_states s JOIN qb_questions q ON q.id = s.question_id AND q.deleted_at IS NULL WHERE s.bank_id = b.id AND s.srs_due_at IS NOT NULL AND s.srs_due_at <= ?2),
                        (SELECT COUNT(*) FROM qb_question_states s JOIN qb_questions q ON q.id = s.question_id AND q.deleted_at IS NULL WHERE s.bank_id = b.id AND s.is_wrong = 1)
                 FROM qb_banks b WHERE b.owner_space_id = ?1 AND b.deleted_at IS NULL
                 ORDER BY b.updated_at DESC",
            )
            .map_err(|e| e.to_string())?;
        for r in stmt
            .query_map(params![&space, &now_iso], |r| {
                Ok(json!({
                    "bankId": r.get::<_, String>(0)?,
                    "bankName": r.get::<_, String>(1)?,
                    "targetExamDate": r.get::<_, Option<String>>(2)?,
                    "totalQuestions": r.get::<_, i64>(3)?,
                    "dueCount": r.get::<_, i64>(4)?,
                    "wrongCount": r.get::<_, i64>(5)?,
                }))
            })
            .map_err(|e| e.to_string())?
        {
            review_plan.push(r.map_err(|e| e.to_string())?);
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

    let out = Value::Object(snap);
    assert_no_forbidden_payload_fields(&out, "$mcpSnapshot")?;
    Ok(out)
}

/// 打包并 gzip 压缩白名单 JSON；返回 `(gzip_base64, sha256_hex, byte_length, content_fingerprint)`。
/// 其中 `content_fingerprint` 忽略 `exportedAt` 变化，确保「相同课表/题库连续刷新十次零新增上传」。
pub fn pack_gzip_payload(payload: &Value) -> Result<(String, String, usize, String), String> {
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

    if gz_bytes.len() > MAX_SYNC_CHUNK_BYTES {
        return Err(format!(
            "单次压缩同步包体积 {} 字节超出 2 MB 安全上限，请先归档或拆分大题库",
            gz_bytes.len()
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
    if let Some(expected) = expected_sha256 {
        let actual = hex_sha256(&gz_bytes);
        if actual != expected {
            return Err("BACKUP_INVALID: 备份 SHA-256 完整性校验失败".to_string());
        }
    }
    let mut decoder = GzDecoder::new(&gz_bytes[..]);
    let mut raw_text = String::new();
    decoder
        .read_to_string(&mut raw_text)
        .map_err(|_| "BACKUP_INVALID: 备份 Gzip 解压失败，文件可能已损坏".to_string())?;
    let value: Value = serde_json::from_str(&raw_text)
        .map_err(|_| "BACKUP_INVALID: 备份 JSON 结构已损坏".to_string())?;
    assert_no_forbidden_payload_fields(&value, "$restore")?;

    let bundle: CloudSyncBundle = serde_json::from_value(value)
        .map_err(|e| format!("BACKUP_INVALID: 备份结构不兼容（{}）", e))?;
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
        school_matches: &bundle.school_id == current_school,
    };

    Ok((bundle, preview))
}

/// 恢复前在磁盘留存当前 SQLite 文件的安全快照副本，确保异常断电/校验失败时零数据丢失。
pub fn create_pre_restore_safety_snapshot(db_path: Option<&Path>) -> Result<Option<String>, String> {
    let Some(path) = db_path else {
        return Ok(None);
    };
    if !path.exists() {
        return Ok(None);
    }
    let ts = crate::shared::time::now_shanghai_ms();
    let backup_path = path.with_file_name(format!("superwzbc_v3.pre_restore_{}.db.bak", ts));
    fs::copy(path, &backup_path).map_err(|e| format!("创建恢复前本机安全副本失败：{}", e))?;
    Ok(Some(backup_path.to_string_lossy().to_string()))
}

/// 在单个 SQLite `BEGIN IMMEDIATE` 事务中安全恢复备份包至当前 `owner_space_id` 的 Layer B 表。
/// 严禁触碰 Layer A 的 `accounts` / `account_sub_sessions` / `CookieVault` 校园会话！
pub fn apply_restore_bundle_on_tx(
    tx: &Transaction<'_>,
    bundle: &CloudSyncBundle,
    mode: &str,
    safety_backup_path: Option<String>,
) -> Result<ExecuteRestoreResult, String> {
    let current_school = &active_school_manifest().school_id;
    if &bundle.school_id != current_school {
        return Err(format!(
            "SCHOOL_MISMATCH: 备份归属学校（{}）与当前应用（{}）不匹配",
            bundle.school_id, current_school
        ));
    }

    let space = active_owner_space_id(tx)?;
    let now_iso = now_iso_shanghai();
    let is_overwrite = mode == "overwrite";

    if is_overwrite {
        // 仅清理当前空间的 Layer B 数据，绝不触碰 Layer A 校园登录态
        for sql in [
            "DELETE FROM qb_exam_items WHERE exam_id IN (SELECT id FROM qb_exam_sessions WHERE owner_space_id = ?1)",
            "DELETE FROM qb_exam_sessions WHERE owner_space_id = ?1",
            "DELETE FROM qb_question_states WHERE owner_space_id = ?1",
            "DELETE FROM qb_learning_events WHERE owner_space_id = ?1",
            "DELETE FROM qb_bank_exam_links WHERE owner_space_id = ?1",
            "DELETE FROM qb_questions WHERE owner_space_id = ?1",
            "DELETE FROM qb_banks WHERE owner_space_id = ?1",
            "DELETE FROM countdown_items WHERE owner_space_id = ?1",
            "DELETE FROM schedule_courses WHERE owner_space_id = ?1",
            "DELETE FROM schedule_terms WHERE owner_space_id = ?1",
            "DELETE FROM schedule_hidden_courses WHERE owner_space_id = ?1",
            "DELETE FROM exam_items WHERE owner_space_id = ?1",
            "DELETE FROM exam_terms WHERE owner_space_id = ?1",
            "DELETE FROM task_items WHERE owner_space_id = ?1",
            "DELETE FROM task_sync_meta WHERE owner_space_id = ?1",
            "DELETE FROM campus_snapshots WHERE owner_space_id = ?1",
        ] {
            tx.execute(sql, [&space])
                .map_err(|e| format!("覆盖恢复清理旧数据时出错：{}", e))?;
        }
    }

    let mut restored_banks = 0usize;
    let mut restored_questions = 0usize;
    let mut restored_events = 0usize;
    let mut restored_courses = 0usize;

    // 1. 恢复题库（copy 模式使用独立后缀 ID 防止静默覆盖现有本机题库）
    let mut bank_id_map = std::collections::HashMap::<String, String>::new();
    for b in &bundle.banks {
        let orig_id = b["id"].as_str().unwrap_or_default().to_string();
        if orig_id.is_empty() {
            continue;
        }
        let target_id = if is_overwrite {
            orig_id.clone()
        } else {
            let exists: bool = tx
                .query_row(
                    "SELECT EXISTS(SELECT 1 FROM qb_banks WHERE id = ?1)",
                    [&orig_id],
                    |r| r.get::<_, i64>(0),
                )
                .map(|v| v != 0)
                .unwrap_or(false);
            if exists {
                format!("{}_restored_{}", orig_id, crate::shared::time::now_shanghai_ms() % 100_000)
            } else {
                orig_id.clone()
            }
        };
        let target_name = if target_id != orig_id {
            format!("{}（云端副本）", b["name"].as_str().unwrap_or("未命名题库"))
        } else {
            b["name"].as_str().unwrap_or("未命名题库").to_string()
        };
        bank_id_map.insert(orig_id, target_id.clone());

        tx.execute(
            "INSERT OR REPLACE INTO qb_banks (
                 id, owner_space_id, name, description, target_exam_date,
                 shuffle_options_default, wrong_auto_resolve_streak, daily_new_limit,
                 daily_plan_mode, exam_finish_buffer_days, created_at, updated_at, revision, deleted_at
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14)",
            params![
                &target_id,
                &space,
                &target_name,
                b["description"].as_str(),
                b["targetExamDate"].as_str(),
                if b["shuffleOptionsDefault"].as_bool().unwrap_or(false) { 1i64 } else { 0i64 },
                b["wrongAutoResolveStreak"].as_i64().unwrap_or(2),
                b["dailyNewLimit"].as_i64().unwrap_or(20),
                b["dailyPlanMode"].as_str().unwrap_or("auto"),
                b["examFinishBufferDays"].as_i64().unwrap_or(1),
                b["createdAt"].as_str().unwrap_or(&now_iso),
                b["updatedAt"].as_str().unwrap_or(&now_iso),
                b["revision"].as_i64().unwrap_or(1),
                b["deletedAt"].as_str(),
            ],
        )
        .map_err(|e| format!("恢复题库失败：{}", e))?;
        restored_banks += 1;
    }

    // 2. 恢复题目
    let mut question_id_map = std::collections::HashMap::<String, String>::new();
    for q in &bundle.questions {
        let orig_qid = q["id"].as_str().unwrap_or_default().to_string();
        let orig_bid = q["bankId"].as_str().unwrap_or_default();
        let Some(mapped_bid) = bank_id_map.get(orig_bid) else {
            continue;
        };
        let target_qid = if mapped_bid == orig_bid {
            orig_qid.clone()
        } else {
            format!("{}_{}", mapped_bid, orig_qid)
        };
        question_id_map.insert(orig_qid, target_qid.clone());
        tx.execute(
            "INSERT OR REPLACE INTO qb_questions (
                 id, owner_space_id, bank_id, grading_revision, question_type, type_label,
                 chapter, section, order_in_bank, stem, options_json, answer_json,
                 explanation, user_note, media_json, fingerprint, created_at, updated_at, revision, deleted_at
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20)",
            params![
                &target_qid,
                &space,
                mapped_bid,
                q["gradingRevision"].as_i64().unwrap_or(1),
                q["questionType"].as_str().unwrap_or("single_choice"),
                q["typeLabel"].as_str().unwrap_or(""),
                q["chapter"].as_str().unwrap_or(""),
                q["section"].as_str().unwrap_or(""),
                q["orderInBank"].as_i64().unwrap_or(0),
                q["stem"].as_str().unwrap_or(""),
                q["optionsJson"].as_str(),
                q["answerJson"].as_str().unwrap_or("\"\""),
                q["explanation"].as_str(),
                q["userNote"].as_str(),
                q["mediaJson"].as_str(),
                q["fingerprint"].as_str().unwrap_or(""),
                q["createdAt"].as_str().unwrap_or(&now_iso),
                q["updatedAt"].as_str().unwrap_or(&now_iso),
                q["revision"].as_i64().unwrap_or(1),
                q["deletedAt"].as_str(),
            ],
        )
        .map_err(|e| format!("恢复题目失败：{}", e))?;
        restored_questions += 1;
    }

    // 3. 恢复学习事件（追加幂等去重）与物化状态
    for ev in &bundle.learning_events {
        let ev_id = ev["eventId"].as_str().unwrap_or_default();
        let orig_bid = ev["bankId"].as_str().unwrap_or_default();
        let orig_qid = ev["questionId"].as_str().unwrap_or_default();
        if ev_id.is_empty() {
            continue;
        }
        let mapped_bid = bank_id_map
            .get(orig_bid)
            .map(String::as_str)
            .unwrap_or(orig_bid);
        let mapped_qid = question_id_map
            .get(orig_qid)
            .map(String::as_str)
            .unwrap_or(orig_qid);
        tx.execute(
            "INSERT OR IGNORE INTO qb_learning_events (
                 event_id, owner_space_id, device_id, bank_id, question_id, event_type,
                 target_event_id, source_mode, rating, result, bool_value, occurred_at, synced_batch_id
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, 'restored')",
            params![
                ev_id,
                &space,
                ev["deviceId"].as_str().unwrap_or("cloud"),
                mapped_bid,
                mapped_qid,
                ev["eventType"].as_str().unwrap_or("answer"),
                ev["targetEventId"].as_str(),
                ev["sourceMode"].as_str(),
                ev["rating"].as_i64(),
                ev["result"].as_str(),
                ev["boolValue"].as_bool().map(|b| if b { 1i64 } else { 0i64 }),
                ev["occurredAt"].as_str().unwrap_or(&now_iso),
            ],
        )
        .map_err(|e| format!("恢复学习事件失败：{}", e))?;
        restored_events += 1;
    }

    for st in &bundle.question_states {
        let orig_qid = st["questionId"].as_str().unwrap_or_default();
        let orig_bid = st["bankId"].as_str().unwrap_or_default();
        let Some(mapped_qid) = question_id_map.get(orig_qid) else {
            continue;
        };
        let Some(mapped_bid) = bank_id_map.get(orig_bid) else {
            continue;
        };
        tx.execute(
            "INSERT OR REPLACE INTO qb_question_states (
                 question_id, owner_space_id, bank_id, attempts_count, correct_count, wrong_count,
                 consecutive_correct, is_wrong, is_favorite, last_result, last_answered_at,
                 srs_stage, srs_ease, srs_interval_minutes, srs_due_at, wrong_reason
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16)",
            params![
                mapped_qid,
                &space,
                mapped_bid,
                st["attemptsCount"].as_i64().unwrap_or(0),
                st["correctCount"].as_i64().unwrap_or(0),
                st["wrongCount"].as_i64().unwrap_or(0),
                st["consecutiveCorrect"].as_i64().unwrap_or(0),
                if st["isWrong"].as_bool().unwrap_or(false) { 1i64 } else { 0i64 },
                if st["isFavorite"].as_bool().unwrap_or(false) { 1i64 } else { 0i64 },
                st["lastResult"].as_str(),
                st["lastAnsweredAt"].as_str(),
                st["srsStage"].as_i64().unwrap_or(0),
                st["srsEase"].as_f64().unwrap_or(2.5),
                st["srsIntervalMinutes"].as_i64().unwrap_or(0),
                st["srsDueAt"].as_str(),
                st["wrongReason"].as_str(),
            ],
        )
        .map_err(|e| format!("恢复题目记忆状态失败：{}", e))?;
    }

    // 4. 恢复课表副本（标记 origin = 'cloud_replica'，新设备无需教务登录立即可看）
    if let Some(sched) = bundle.schedule.as_ref() {
        if let Some(terms) = sched["terms"].as_array() {
            for t in terms {
                tx.execute(
                    "INSERT OR REPLACE INTO schedule_terms (
                         owner_space_id, academic_year, term_code, origin, semester_label,
                         semester_start_date, total_weeks, current_week_override, last_synced_at, revision, updated_at
                     ) VALUES (?1, ?2, ?3, 'cloud_replica', ?4, ?5, ?6, ?7, ?8, 1, ?8)",
                    params![
                        &space,
                        t["academicYear"].as_str().unwrap_or(""),
                        t["termCode"].as_str().unwrap_or(""),
                        t["semesterLabel"].as_str(),
                        t["semesterStartDate"].as_str(),
                        t["totalWeeks"].as_i64().unwrap_or(18),
                        t["currentWeekOverride"].as_i64(),
                        &bundle.exported_at,
                    ],
                )
                .map_err(|e| format!("恢复课表学期失败：{}", e))?;
            }
        }
        if let Some(courses) = sched["courses"].as_array() {
            for c in courses {
                let source = c["source"].as_str().unwrap_or("jwxt");
                let origin = if source == "local" { "manual" } else { "cloud_replica" };
                let weeks_json = c["weeksJson"].as_str().unwrap_or("[]");
                let weeks: Vec<u8> = serde_json::from_str(weeks_json).unwrap_or_default();
                let mask = crate::features::schedule::repository::weeks_to_mask(&weeks);
                tx.execute(
                    "INSERT OR REPLACE INTO schedule_courses (
                         owner_space_id, academic_year, term_code, source, origin, course_id,
                         name, teacher, location, campus, course_code, course_mark, course_mark_label,
                         credits, course_nature, teaching_class, weekday, start_section, end_section,
                         weeks_json, weeks_mask, weeks_text, note, sort_order, revision, updated_at, deleted_at
                     ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20, ?21, ?22, ?23, ?24, 1, ?25, NULL)",
                    params![
                        &space,
                        c["academicYear"].as_str().unwrap_or(""),
                        c["termCode"].as_str().unwrap_or(""),
                        source,
                        origin,
                        c["courseId"].as_str().unwrap_or(""),
                        c["name"].as_str().unwrap_or(""),
                        c["teacher"].as_str(),
                        c["location"].as_str(),
                        c["campus"].as_str(),
                        c["courseCode"].as_str(),
                        c["courseMark"].as_str(),
                        c["courseMarkLabel"].as_str(),
                        c["credits"].as_str(),
                        c["courseNature"].as_str(),
                        c["teachingClass"].as_str(),
                        c["weekday"].as_i64().unwrap_or(1),
                        c["startSection"].as_i64().unwrap_or(1),
                        c["endSection"].as_i64().unwrap_or(2),
                        weeks_json,
                        mask,
                        c["weeksText"].as_str(),
                        c["note"].as_str(),
                        c["sortOrder"].as_i64().unwrap_or(0),
                        &now_iso,
                    ],
                )
                .map_err(|e| format!("恢复课程失败：{}", e))?;
                restored_courses += 1;
            }
        }
    }

    // 5. 恢复脱敏校园摘要快照（电费余额摘要 & 图书馆座位摘要）
    for (snap_type, opt_val) in [
        ("electricity_summary", &bundle.electricity_summary),
        ("library_seat_summary", &bundle.library_seat_summary),
    ] {
        if let Some(val) = opt_val {
            let payload_json = serde_json::to_string(val).map_err(|e| e.to_string())?;
            tx.execute(
                "INSERT OR REPLACE INTO campus_snapshots (
                     owner_space_id, snapshot_type, origin, payload_json, synced_at, revision, updated_at
                 ) VALUES (?1, ?2, 'cloud_replica', ?3, ?4, 1, ?5)",
                params![&space, snap_type, payload_json, &bundle.exported_at, &now_iso],
            )
            .map_err(|e| format!("恢复脱敏校园摘要失败：{}", e))?;
        }
    }

    // 6. 恢复后一致性校验（PRAGMA quick_check）
    let quick_check: String = tx
        .query_row("PRAGMA quick_check", [], |r| r.get(0))
        .map_err(|e| format!("恢复后完整性检查失败：{}", e))?;
    if quick_check.to_ascii_lowercase() != "ok" {
        return Err(format!("恢复后数据库校验失败（{}），已自动回滚", quick_check));
    }

    Ok(ExecuteRestoreResult {
        mode: mode.to_string(),
        safety_backup_path,
        restored_banks,
        restored_questions,
        restored_events,
        restored_courses,
        verified_ok: true,
    })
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
                 VALUES ('local', 'near', 'live', 't1', 'work', '高数作业', 'chaoxing', 'pending')",
                [],
            ).map_err(|e| e.to_string())?;
            tx.execute(
                "INSERT INTO task_local_actions (sync_scope, task_id, action_url)
                 VALUES ('near', 't1', 'https://mooc.chaoxing.com/?cx_p_token=SECRET')",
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
