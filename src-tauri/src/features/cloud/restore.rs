use super::models::{CloudSyncBundle, ExecuteRestoreResult};
use crate::features::navigation::repository::{
    is_local_only_pref_key, is_navigation_pref_key, is_valid_navigation_pref_value,
};
use crate::features::question_bank::models::{QuestionAnswer, QuestionOption};
use crate::features::schedule::repository as schedule;
use crate::shared::db::active_owner_space_id;
use crate::shared::school::active_school_manifest;
use crate::shared::time::now_iso_shanghai;
use rusqlite::{params, Transaction};
use serde_json::{json, Value};
use std::collections::HashMap;

fn required<'a>(item: &'a Value, key: &str) -> Result<&'a str, String> {
    item[key].as_str().filter(|v| !v.trim().is_empty())
        .ok_or_else(|| format!("备份缺少有效的 {key} 字段"))
}

fn rows<'a>(item: &'a Value, key: &str) -> Result<&'a [Value], String> {
    item[key].as_array().map(Vec::as_slice)
        .ok_or_else(|| format!("备份缺少有效的 {key} 列表"))
}

fn normalize_question(q: &mut Value) -> Result<(), String> {
    if !q.is_object() {
        return Err("备份题目格式不正确".into());
    }
    if q["answerJson"].is_null() && q["answer"].is_object() {
        q["answerJson"] = Value::String(q["answer"].to_string());
    }
    if q["optionsJson"].is_null() && q["options"].is_array() {
        q["optionsJson"] = Value::String(q["options"].to_string());
    }
    let answer = required(q, "answerJson")?;
    if serde_json::from_str::<QuestionAnswer>(answer).is_err() {
        // 旧数据中的单选题可能直接保存一个 JSON 字符串。
        let choice = serde_json::from_str::<String>(answer).map_err(|_| "题目答案格式无效")?;
        if q["questionType"] != "single_choice" || choice.is_empty() {
            return Err("题目答案格式无效".into());
        }
        q["answerJson"] = Value::String(json!({"kind":"single", "choice":choice}).to_string());
    }
    if let Some(options) = q["optionsJson"].as_str() {
        serde_json::from_str::<Vec<QuestionOption>>(options).map_err(|_| "题目选项格式无效")?;
    }
    Ok(())
}

/// 旧 Web v1 用嵌套的答案、学习状态和模拟考；统一成原生 v1 的扁平记录。
pub(super) fn normalize_backup(bundle: &mut CloudSyncBundle) -> Result<(), String> {
    let inline_states = bundle.question_states.is_empty();
    for q in &mut bundle.questions {
        normalize_question(q)?;
        if inline_states && q["state"].is_object() {
            let mut st = q["state"].take();
            st["questionId"] = q["id"].clone();
            st["bankId"] = q["bankId"].clone();
            bundle.question_states.push(st);
        }
    }
    for event in &mut bundle.learning_events {
        if event["eventType"] == "memory_rate" {
            event["eventType"] = json!("answer");
        }
    }
    for exam in &mut bundle.exam_sessions {
        if !exam["summary"].is_object() {
            // 旧网页的扁平模拟考只保留场次摘要，缺省组卷配置沿用嵌套格式的处理。
            if exam.is_object() && exam["configJson"].is_null() {
                exam["configJson"] = json!("{}");
            }
            continue;
        }
        let mut summary = exam["summary"].take();
        for item in rows(exam, "items")? {
            let mut q = item["question"].clone();
            normalize_question(&mut q)?;
            q["examId"] = summary["id"].clone();
            q["questionId"] = q["id"].clone();
            for key in ["itemOrder", "maxScore", "isFlagged", "isCorrect", "earnedScore"] {
                q[key] = item[key].clone();
            }
            if !item["userAnswer"].is_null() {
                q["userAnswerJson"] = Value::String(item["userAnswer"].to_string());
            }
            bundle.exam_items.push(q);
        }
        if summary["configJson"].is_null() {
            summary["configJson"] = exam["configJson"].as_str().unwrap_or("{}").into();
        }
        *exam = summary;
    }
    for item in &mut bundle.exam_items {
        normalize_question(item)?;
    }
    if let Some(s) = &bundle.schedule {
        rows(s, "courses")?;
        if s.get("unscheduledCourses").is_some() {
            rows(s, "unscheduledCourses")?;
        }
        rows(s, "terms")?;
        rows(s, "hidden")?;
    }
    if let Some(exams) = &bundle.exams {
        rows(exams, "terms")?;
        rows(exams, "items")?;
    }
    if let Some(tasks) = &bundle.tasks {
        rows(tasks, "items")?;
    }
    Ok(())
}

// 这些表的主键在本机所有空间共享。copy 为冲突记录创建新 ID，overwrite 如遇
// 其他空间的主键必须使整个事务回滚。表名和列名只能来自代码内的固定值。
fn target_id(
    tx: &Transaction<'_>, table: &str, column: &str, id: &str, overwrite: bool,
) -> Result<String, String> {
    if !overwrite {
        let exists = tx.prepare_cached(&format!("SELECT 1 FROM {table} WHERE {column} = ?1"))
            .and_then(|mut s| s.exists([id]))
            .map_err(|e| format!("检查恢复记录冲突失败：{e}"))?;
        if exists {
            return Ok(format!("restored_{:032x}", rand::random::<u128>()));
        }
    }
    Ok(id.to_owned())
}

fn clear_category(tx: &Transaction<'_>, space: &str, tables: &[&str]) -> Result<(), String> {
    for table in tables {
        tx.execute(&format!("DELETE FROM {table} WHERE owner_space_id = ?1"), [space])
            .map_err(|e| format!("清理待恢复的数据失败：{e}"))?;
    }
    Ok(())
}

type IdMap = HashMap<String, String>;

fn restore_exams(
    tx: &Transaction<'_>, bundle: &CloudSyncBundle, space: &str, overwrite: bool,
    banks: &IdMap, questions: &IdMap,
) -> Result<(), String> {
    let mut exams = IdMap::new();
    for exam in &bundle.exam_sessions {
        let old = required(exam, "id")?;
        let id = target_id(tx, "qb_exam_sessions", "id", old, overwrite)?;
        let bank = banks.get(required(exam, "bankId")?).ok_or("模拟考缺少对应题库")?;
        tx.execute("INSERT INTO qb_exam_sessions
            (id, owner_space_id, bank_id, title, duration_minutes, total_score, earned_score,
             config_json, status, started_at, submitted_at, elapsed_seconds, writer_device_id,
             revision, updated_at, deleted_at)
            VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16)",
            params![&id, space, bank, required(exam,"title")?, exam["durationMinutes"].as_i64(),
                exam["totalScore"].as_f64(), exam["earnedScore"].as_f64(), required(exam,"configJson")?,
                required(exam,"status")?, required(exam,"startedAt")?, exam["submittedAt"].as_str(),
                exam["elapsedSeconds"].as_i64().unwrap_or(0), exam["writerDeviceId"].as_str(),
                exam["revision"].as_i64().unwrap_or(1), exam["updatedAt"].as_str().unwrap_or(&bundle.exported_at),
                exam["deletedAt"].as_str()])
            .map_err(|e| format!("恢复模拟考失败：{e}"))?;
        exams.insert(old.to_owned(), id);
    }
    for item in &bundle.exam_items {
        let exam = exams.get(required(item, "examId")?).ok_or("模拟考题目缺少对应场次")?;
        let old_qid = required(item, "questionId")?;
        let question = questions.get(old_qid).map(String::as_str).unwrap_or(old_qid);
        tx.execute("INSERT INTO qb_exam_items
            (exam_id, question_id, item_order, max_score, user_answer_json, is_flagged, is_correct,
             earned_score, grading_revision, question_type, chapter, section, order_in_bank, stem,
             options_json, answer_json, explanation, created_at, updated_at, type_label)
            VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20)",
            params![exam, question, item["itemOrder"].as_i64(), item["maxScore"].as_f64(),
                item["userAnswerJson"].as_str(), item["isFlagged"].as_bool().unwrap_or(false),
                item["isCorrect"].as_bool(), item["earnedScore"].as_f64(), item["gradingRevision"].as_i64().unwrap_or(1),
                required(item, "questionType")?, item["chapter"].as_str().unwrap_or(""), item["section"].as_str().unwrap_or(""),
                item["orderInBank"].as_i64().unwrap_or(0), required(item,"stem")?, item["optionsJson"].as_str(),
                required(item,"answerJson")?, item["explanation"].as_str(), item["createdAt"].as_str().unwrap_or(&bundle.exported_at),
                item["updatedAt"].as_str().unwrap_or(&bundle.exported_at), item["typeLabel"].as_str().unwrap_or("")])
            .map_err(|e| format!("恢复模拟考试卷失败：{e}"))?;
    }
    for link in &bundle.bank_exam_links {
        let bank = banks.get(required(link, "bankId")?).ok_or("考试关联缺少对应题库")?;
        tx.execute("INSERT INTO qb_bank_exam_links
            (bank_id, owner_space_id, academic_year, term_code, exam_type_id, exam_id, exam_number,
             course_name, course_code, exam_name, teaching_class, retake_flag, starts_at, ends_at,
             confirmed_at, needs_review)
            VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16)",
            params![bank, space, required(link,"academicYear")?, required(link,"termCode")?,
                link["examTypeId"].as_str().unwrap_or(""), required(link,"examId")?, link["examNumber"].as_str(),
                link["courseName"].as_str(), link["courseCode"].as_str(), link["examName"].as_str(),
                link["teachingClass"].as_str(), link["retakeFlag"].as_str(), link["startsAt"].as_str(),
                link["endsAt"].as_str(), link["confirmedAt"].as_str(), link["needsReview"].as_bool().unwrap_or(false)])
            .map_err(|e| format!("恢复关联考试失败：{e}"))?;
    }
    Ok(())
}

fn restore_personal_and_campus(
    tx: &Transaction<'_>,
    bundle: &CloudSyncBundle,
    space: &str,
    overwrite: bool,
    apply_preferences: bool,
) -> Result<(), String> {
    if overwrite {
        clear_category(tx, space, &["countdown_items"])?;
        if bundle.schedule.is_some() {
            clear_category(tx, space, &["schedule_courses", "schedule_terms", "schedule_hidden_courses", "schedule_settings", "schedule_period_times", "schedule_unscheduled_courses", "schedule_pending_diffs", "schedule_attempts"])?;
        }
        if bundle.exams.is_some() {
            clear_category(tx, space, &["exam_terms"])?;
        }
        if bundle.tasks.is_some() {
            clear_category(tx, space, &["task_local_actions", "task_items", "task_sync_meta", "task_ignored_tasks", "task_ignored_courses"])?;
        }
    }
    let mut has_pin: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM countdown_items
          WHERE owner_space_id=?1 AND deleted_at IS NULL AND is_pinned!=0)",
        [space], |r| r.get(0)).map_err(|e| e.to_string())?;
    for c in &bundle.countdowns {
        let id = target_id(tx, "countdown_items", "id", required(c,"id")?, overwrite)?;
        let pin = !has_pin && c["deletedAt"].is_null() && c["isPinned"].as_bool().unwrap_or(false);
        has_pin |= pin;
        tx.execute("INSERT INTO countdown_items
            (id, owner_space_id, title, target_date, category, repeat_rule, start_date, include_start_day,
             is_pinned, note, source_exam_ref, created_at, updated_at, revision, deleted_at)
            VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15)",
            params![id, space, required(c,"title")?, required(c,"targetDate")?, required(c,"category")?,
                c["repeatRule"].as_str().unwrap_or("none"), c["startDate"].as_str(),
                c["includeStartDay"].as_bool().unwrap_or(false), pin,
                c["note"].as_str(), c["sourceExamRef"].as_str(), c["createdAt"].as_str().unwrap_or(&bundle.exported_at),
                c["updatedAt"].as_str().unwrap_or(&bundle.exported_at), c["revision"].as_i64().unwrap_or(1), c["deletedAt"].as_str()])
            .map_err(|e| format!("恢复倒计时失败：{e}"))?;
    }
    if let Some(exams) = &bundle.exams {
        if overwrite {
            clear_category(tx, space, &["exam_terms"])?;
        }
        for t in rows(exams, "terms")? {
            tx.execute("INSERT INTO exam_terms
                (owner_space_id, academic_year, term_code, exam_type_id, origin, semester_label,
                 last_synced_at, can_match_rescheduled, updated_at)
                VALUES (?1, ?2, ?3, ?4, 'cloud_replica', ?5, ?6, ?7, ?6) ON CONFLICT DO NOTHING",
                params![space, required(t,"academicYear")?, required(t,"termCode")?, t["examTypeId"].as_str().unwrap_or(""),
                    t["semesterLabel"].as_str(), &bundle.exported_at, t["canMatchRescheduled"].as_bool().unwrap_or(false)])
                .map_err(|e| format!("恢复考试学期失败：{e}"))?;
        }
        for i in rows(exams, "items")? {
            tx.execute("INSERT INTO exam_items
                (owner_space_id, academic_year, term_code, exam_type_id, exam_id, course_name, exam_name,
                 starts_at, ends_at, location, campus, exam_method, retake_flag, course_code, teaching_class,
                 college, note, sort_order, exam_number)
                VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19)
                ON CONFLICT DO NOTHING",
                params![space, required(i,"academicYear")?, required(i,"termCode")?, i["examTypeId"].as_str().unwrap_or(""),
                    required(i,"examId")?, i["courseName"].as_str(), i["examName"].as_str(), i["startsAt"].as_str(),
                    i["endsAt"].as_str(), i["location"].as_str(), i["campus"].as_str(), i["examMethod"].as_str(),
                    i["retakeFlag"].as_str(), i["courseCode"].as_str(), i["teachingClass"].as_str(), i["college"].as_str(),
                    i["note"].as_str(), i["sortOrder"].as_i64().unwrap_or(0), i["examNumber"].as_str()])
                .map_err(|e| format!("恢复考试安排失败：{e}"))?;
        }
    }
    if let Some(tasks) = &bundle.tasks {
        if overwrite {
            clear_category(tx, space, &["task_local_actions", "task_items", "task_sync_meta"])?;
        }
        for i in rows(tasks, "items")? {
            if i["syncScope"].as_str().is_some_and(|scope| scope != "full") {
                continue;
            }
            tx.execute("INSERT INTO task_sync_meta (owner_space_id, sync_scope, origin, last_synced_at)
                        VALUES (?1, 'full', 'cloud_replica', ?2) ON CONFLICT DO NOTHING",
                params![space,&bundle.exported_at]).map_err(|e| format!("恢复待办同步状态失败：{e}"))?;
            tx.execute("INSERT INTO task_items
                (owner_space_id, sync_scope, origin, task_id, event_type, title, course_name, course_id,
                 source_provider, due_at, time_range, remain_hint, question_num, status, sort_order)
                VALUES (?1, 'full', 'cloud_replica', ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)
                ON CONFLICT DO NOTHING",
                params![space,required(i,"taskId")?, required(i,"eventType")?, required(i,"title")?,
                    i["courseName"].as_str(), i["courseId"].as_str(), i["sourceProvider"].as_str(), i["dueAt"].as_str(),
                    i["timeRange"].as_str(), i["remainHint"].as_str(), i["questionNum"].as_i64(), i["status"].as_str(),
                    i["sortOrder"].as_i64().unwrap_or(0)])
                .map_err(|e| format!("恢复待办失败：{e}"))?;
        }
        for (index, rule) in tasks
            .get("ignoredTasks")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .enumerate()
        {
            tx.execute(
                "INSERT OR IGNORE INTO task_ignored_tasks (
                     owner_space_id, task_id, aggregate_id, title, course_name,
                     course_id, event_type, due_at, ignored_at, sort_order
                 ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)",
                params![
                    space,
                    required(rule, "taskId")?,
                    rule["aggregateId"]
                        .as_bool()
                        .map(|value| if value { 1i64 } else { 0i64 }),
                    required(rule, "title")?,
                    rule["courseName"].as_str(),
                    rule["courseId"].as_str(),
                    rule["eventType"].as_str(),
                    rule["dueAt"].as_str(),
                    required(rule, "ignoredAt")?,
                    rule["sortOrder"].as_i64().unwrap_or(index as i64),
                ],
            )
            .map_err(|e| format!("恢复已忽略任务规则失败：{e}"))?;
        }
        for (index, rule) in tasks
            .get("ignoredCourses")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .enumerate()
        {
            tx.execute(
                "INSERT OR IGNORE INTO task_ignored_courses (
                     owner_space_id, course_key, course_id, course_name,
                     ignored_at, sort_order
                 ) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                params![
                    space,
                    required(rule, "key")?,
                    rule["courseId"].as_str(),
                    required(rule, "courseName")?,
                    required(rule, "ignoredAt")?,
                    rule["sortOrder"].as_i64().unwrap_or(index as i64),
                ],
            )
            .map_err(|e| format!("恢复已忽略课程规则失败：{e}"))?;
        }
    }
    if apply_preferences {
        if let Some(prefs) = &bundle.preferences {
            for (key, value) in prefs.as_object().ok_or("备份偏好设置格式无效")? {
                if is_local_only_pref_key(key) {
                    continue;
                }
                if is_navigation_pref_key(key) && !is_valid_navigation_pref_value(value) {
                    // 跳过无效导航值，避免旧备份或损坏字段覆盖本机已有有效布局
                    continue;
                }
                tx.execute(
                    "INSERT INTO app_preferences (owner_space_id, pref_key, value_json, revision, updated_at)
                     VALUES (?1, ?2, ?3, 1, ?4)
                     ON CONFLICT(owner_space_id, pref_key) DO UPDATE SET
                         value_json = excluded.value_json,
                         revision = app_preferences.revision + 1,
                         updated_at = excluded.updated_at WHERE ?5",
                    params![space, key, value.to_string(), &bundle.exported_at, overwrite],
                )
                .map_err(|e| format!("恢复偏好设置失败：{e}"))?;
            }
        }
    }
    Ok(())
}

/// 在单个 SQLite `BEGIN IMMEDIATE` 事务中安全恢复备份包至当前 `owner_space_id` 的 Layer B 表。
/// 严禁触碰 Layer A 的 `accounts` / `account_sub_sessions` / `CookieVault` 校园会话！
pub fn apply_restore_bundle_on_tx(
    tx: &Transaction<'_>,
    bundle: &CloudSyncBundle,
    mode: &str,
    safety_backup_path: Option<String>,
) -> Result<ExecuteRestoreResult, String> {
    apply_restore_bundle_with_options_on_tx(tx, bundle, mode, safety_backup_path, true)
}

pub fn apply_restore_bundle_with_options_on_tx(
    tx: &Transaction<'_>,
    bundle: &CloudSyncBundle,
    mode: &str,
    safety_backup_path: Option<String>,
    apply_preferences: bool,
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
    if !matches!(mode, "overwrite" | "copy") {
        return Err("未知的备份恢复模式".to_string());
    }
    let has_study = !bundle.banks.is_empty() || !bundle.questions.is_empty()
        || !bundle.learning_events.is_empty() || !bundle.exam_sessions.is_empty()
        || !bundle.question_states.is_empty() || !bundle.exam_items.is_empty()
        || !bundle.bank_exam_links.is_empty();
    if bundle.question_bank_included == Some(false) && has_study {
        return Err("备份的题库范围和实际内容不一致".to_string());
    }
    if is_overwrite && bundle.question_bank_included.unwrap_or(has_study) {
        clear_category(tx, &space, &[
            "qb_review_logs",
            "qb_exam_sessions",
            "qb_practice_sessions",
            "qb_learning_events",
            "qb_question_states",
            "qb_bank_exam_links",
            "qb_questions",
            "qb_banks",
        ])?;
    }
    restore_personal_and_campus(tx, bundle, &space, is_overwrite, apply_preferences)?;

    let mut restored_banks = 0usize;
    let mut restored_questions = 0usize;
    let mut restored_events = 0usize;
    let mut restored_courses = 0usize;

    // 1. 恢复题库（copy 模式使用独立后缀 ID 防止静默覆盖现有本机题库）
    let mut bank_id_map = std::collections::HashMap::<String, String>::new();
    for b in &bundle.banks {
        let orig_id = required(b, "id")?.to_string();
        let target_id = target_id(tx, "qb_banks", "id", &orig_id, is_overwrite)?;
        let name = required(b, "name")?;
        let target_name = if target_id != orig_id {
            format!("{name}（云端副本）")
        } else {
            name.to_owned()
        };
        bank_id_map.insert(orig_id, target_id.clone());

        tx.execute(
            "INSERT INTO qb_banks (
                 id, owner_space_id, name, description, target_exam_date,
                 shuffle_options_default, wrong_auto_resolve_streak, daily_new_limit,
                 daily_plan_mode, exam_finish_buffer_days,
                 official_item_id, official_version, official_content_sha256,
                 created_at, updated_at, revision, deleted_at
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17)",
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
                b["officialItemId"].as_str(),
                b["officialVersion"].as_i64(),
                b["officialContentSha256"].as_str(),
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
        let orig_qid = required(q, "id")?.to_string();
        let mapped_bid = bank_id_map.get(required(q, "bankId")?).ok_or("题目缺少对应题库")?;
        let target_qid = target_id(tx, "qb_questions", "id", &orig_qid, is_overwrite)?;
        question_id_map.insert(orig_qid, target_qid.clone());
        tx.execute(
            "INSERT INTO qb_questions (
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
                required(q, "stem")?,
                q["optionsJson"].as_str(),
                required(q, "answerJson")?,
                q["explanation"].as_str(),
                q["userNote"].as_str(),
                q["mediaJson"].as_str(),
                required(q, "fingerprint")?,
                q["createdAt"].as_str().unwrap_or(&now_iso),
                q["updatedAt"].as_str().unwrap_or(&now_iso),
                q["revision"].as_i64().unwrap_or(1),
                q["deletedAt"].as_str(),
            ],
        )
        .map_err(|e| format!("恢复题目失败：{}", e))?;
        restored_questions += 1;
    }

    restore_exams(tx, bundle, &space, is_overwrite, &bank_id_map, &question_id_map)?;

    // 重映射撤销事件的引用，防止副本撤销原题库中的作答；
    // 独立副本恢复遇到冲突 ID 时，按原始因果顺序（occurredAt, eventId）分配单调递增的新 ID，
    // 避免随机 ID 翻转同秒/同毫秒事件的重放顺序。
    let mut ordered_event_indices: Vec<(i64, String, usize)> = bundle
        .learning_events
        .iter()
        .enumerate()
        .map(|(idx, ev)| {
            let old = required(ev, "eventId")?.to_owned();
            let ts_ms = ev["occurredAt"]
                .as_str()
                .and_then(|raw| chrono::DateTime::parse_from_rfc3339(raw).ok())
                .map(|dt| dt.timestamp_millis())
                .unwrap_or(i64::MAX);
            Ok((ts_ms, old, idx))
        })
        .collect::<Result<Vec<_>, String>>()?;
    ordered_event_indices.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| a.1.cmp(&b.1)));

    let batch_nonce: u64 = rand::random();
    let mut events = IdMap::new();
    for (seq, (_, old, _)) in ordered_event_indices.iter().enumerate() {
        let mapped = if !is_overwrite {
            let exists = tx
                .prepare_cached("SELECT 1 FROM qb_learning_events WHERE event_id = ?1")
                .and_then(|mut s| s.exists([old.as_str()]))
                .map_err(|e| format!("检查恢复学习事件冲突失败：{e}"))?;
            if exists {
                format!(
                    "restored_{:016x}_{:06}_{:08x}",
                    batch_nonce,
                    seq,
                    rand::random::<u32>()
                )
            } else {
                old.clone()
            }
        } else {
            old.clone()
        };
        events.insert(old.clone(), mapped);
    }
    for (_, old, idx) in &ordered_event_indices {
        let ev = &bundle.learning_events[*idx];
        let ev_id = &events[old.as_str()];
        let target = ev["targetEventId"].as_str().map(|v| events.get(v).map(String::as_str).unwrap_or(v));
        let orig_bid = ev["bankId"].as_str().unwrap_or_default();
        let orig_qid = ev["questionId"].as_str().unwrap_or_default();
        let mapped_bid = bank_id_map
            .get(orig_bid)
            .map(String::as_str)
            .unwrap_or(orig_bid);
        let mapped_qid = question_id_map
            .get(orig_qid)
            .map(String::as_str)
            .unwrap_or(orig_qid);
        tx.execute(
            "INSERT INTO qb_learning_events (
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
                target,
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
        let mapped_qid = question_id_map.get(required(st,"questionId")?).ok_or("记忆状态缺少对应题目")?;
        let mapped_bid = bank_id_map.get(required(st,"bankId")?).ok_or("记忆状态缺少对应题库")?;
        tx.execute(
            "INSERT INTO qb_question_states (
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

    if !bundle.question_states.is_empty() {
        crate::features::question_bank::repository::study_history::migrate_first_reviews(tx, &space)?;
    }

    // 4. 恢复课表副本（标记 origin = 'cloud_replica'，新设备无需教务登录立即可看）
    if let Some(sched) = bundle.schedule.as_ref() {
        if is_overwrite {
            clear_category(tx, &space, &["schedule_courses","schedule_terms","schedule_hidden_courses",
                "schedule_pending_diffs","schedule_attempts"])?;
        }
        // v1 早期备份不包含实践课。仅明确提供列表时才以它替换本机记录。
        if sched.get("unscheduledCourses").is_some() {
            if is_overwrite {
                clear_category(tx, &space, &["schedule_unscheduled_courses"])?;
            }
            for course in rows(sched, "unscheduledCourses")? {
                tx.execute("INSERT INTO schedule_unscheduled_courses
                    (owner_space_id, academic_year, term_code, origin, course_id, name, teacher,
                     weeks_text, credits, campus, category, description, sort_order)
                    VALUES (?1,?2,?3,'cloud_replica',?4,?5,?6,?7,?8,?9,?10,?11,?12)
                    ON CONFLICT DO NOTHING",
                    params![&space, required(course,"academicYear")?, required(course,"termCode")?,
                        required(course,"courseId")?, required(course,"name")?, course["teacher"].as_str(),
                        course["weeksText"].as_str(), course["credits"].as_str(), course["campus"].as_str(),
                        course["category"].as_str(), course["description"].as_str(),
                        course["sortOrder"].as_i64().unwrap_or(0)])
                    .map_err(|e| format!("恢复未排课课程失败：{e}"))?;
            }
        }
        let has_local_schedule: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM schedule_terms WHERE owner_space_id = ?1)
             OR EXISTS(SELECT 1 FROM schedule_settings WHERE owner_space_id = ?1)",
            [&space], |r| r.get(0)).map_err(|e| e.to_string())?;
        for t in rows(sched, "terms")? {
                tx.execute(
                    "INSERT INTO schedule_terms (
                         owner_space_id, academic_year, term_code, origin, semester_label,
                         semester_start_date, total_weeks, current_week_override, last_synced_at, revision, updated_at
                     ) VALUES (?1, ?2, ?3, 'cloud_replica', ?4, ?5, ?6, ?7, ?8, 1, ?8) ON CONFLICT DO NOTHING",
                    params![
                        &space,
                        required(t,"academicYear")?,
                        required(t,"termCode")?,
                        t["semesterLabel"].as_str(),
                        t["semesterStartDate"].as_str(),
                        t["totalWeeks"].as_i64().unwrap_or(18),
                        t["currentWeekOverride"].as_i64(),
                        &bundle.exported_at,
                    ],
                )
                .map_err(|e| format!("恢复课表学期失败：{}", e))?;
        }
        if !sched["settings"].is_null() && (is_overwrite || !has_local_schedule) {
            let settings = serde_json::from_value(sched["settings"].clone())
                .map_err(|e| format!("备份课表设置格式无效：{e}"))?;
            schedule::save_settings_on_tx(tx, &settings)?;
        }
        for h in rows(sched, "hidden")? {
            tx.execute("INSERT INTO schedule_hidden_courses
                (owner_space_id, academic_year, term_code, course_id, hidden_at)
                VALUES (?1, ?2, ?3, ?4, ?5) ON CONFLICT DO NOTHING",
                params![&space, required(h,"academicYear")?, required(h,"termCode")?,
                    required(h,"courseId")?, h["hiddenAt"].as_str().unwrap_or(&now_iso)])
                .map_err(|e| format!("恢复隐藏课程失败：{e}"))?;
        }
        for c in rows(sched, "courses")? {
                let source = c["source"].as_str().unwrap_or("jwxt");
                let origin = if source == "local" { "manual" } else { "cloud_replica" };
                let weeks_json = required(c,"weeksJson")?;
                let weeks: Vec<u8> = serde_json::from_str(weeks_json).map_err(|_| "课程周次格式无效")?;
                let mask = crate::features::schedule::repository::weeks_to_mask(&weeks);
                restored_courses += tx.execute(
                    "INSERT INTO schedule_courses (
                         owner_space_id, academic_year, term_code, source, origin, course_id,
                         name, teacher, location, campus, course_code, course_mark, course_mark_label,
                         credits, course_nature, teaching_class, weekday, start_section, end_section,
                         weeks_json, weeks_mask, weeks_text, note, sort_order, revision, updated_at, deleted_at
                     ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20, ?21, ?22, ?23, ?24, 1, ?25, NULL) ON CONFLICT DO NOTHING",
                    params![
                        &space,
                        required(c,"academicYear")?,
                        required(c,"termCode")?,
                        source,
                        origin,
                        required(c,"courseId")?,
                        required(c,"name")?,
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
                "INSERT INTO campus_snapshots (
                     owner_space_id, snapshot_type, origin, payload_json, synced_at, revision, updated_at
                 ) VALUES (?1, ?2, 'cloud_replica', ?3, ?4, 1, ?5)
                 ON CONFLICT(owner_space_id, snapshot_type) DO UPDATE SET
                    origin = excluded.origin, payload_json = excluded.payload_json, synced_at = excluded.synced_at,
                    revision = campus_snapshots.revision + 1, updated_at = excluded.updated_at WHERE ?6",
                params![&space, snap_type, payload_json, &bundle.exported_at, &now_iso, is_overwrite],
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
