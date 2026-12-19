use super::{
    days_until_exam_date, generate_id, load_practice_slots, load_questions_by_ids_ordered,
    now_shanghai, select_question_ids_for_mode, Database, PracticeMode, PracticeResult,
    PracticeSessionDetail, StartPracticeInput,
};
use rusqlite::{params, OptionalExtension, Transaction};
use std::collections::HashSet;

/// 每个专项范围独立续做。保存选项顺序、题序和光标，重开时不重新抽题。
pub async fn start_or_resume_practice_session(
    db: &Database,
    input: StartPracticeInput,
) -> Result<PracticeSessionDetail, String> {
    db.write_tx(move |tx| {
        let now = now_shanghai();
        let timestamp = now.to_rfc3339_opts(chrono::SecondsFormat::Secs, false);
        let day = now.date_naive().to_string();
        let mode = input.mode;
        let bank_id = input.bank_id;
        let (bank_name, target_exam_date, default_shuffle): (String, Option<String>, bool) = tx
            .query_row(
                "SELECT name, target_exam_date, shuffle_options_default FROM qb_banks WHERE id = ?1",
                [&bank_id],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .map_err(|e| format!("读取题库失败：{e}"))?;
        let filter = input.filter.unwrap_or_default();
        let filter_json = serde_json::to_string(&filter).map_err(|e| e.to_string())?;
        let daily = mode == PracticeMode::Ebbinghaus;
        let dynamic = matches!(mode, PracticeMode::Wrong | PracticeMode::Favorite);
        let requested = input.resume_session_id.as_deref();
        let saved: Option<(String, bool, Option<String>)> = if input.force_new.unwrap_or(false)
            || (dynamic && requested.is_none())
        {
            None
        } else {
            tx.query_row(
                "SELECT id, effective_shuffle_options, current_slot_id
                 FROM qb_practice_sessions p
                 WHERE bank_id = ?1 AND mode = ?2 AND status = 'active' AND study_day IS NOT NULL
                   AND (NOT ?3 OR study_day = ?4)
                   AND CASE WHEN ?5 IS NOT NULL THEN id = ?5 ELSE filter_json = ?6 END
                   AND EXISTS (SELECT 1 FROM qb_practice_slots WHERE session_id = p.id)
                 ORDER BY updated_at DESC, rowid DESC LIMIT 1",
                params![bank_id, mode.as_db_str(), daily, day, requested, filter_json],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            ).optional().map_err(|e| format!("读取练习进度失败：{e}"))?
        };
        if requested.is_some() && saved.is_none() && !input.force_new.unwrap_or(false) {
            return Err("该练习已结束，请重新开始".into());
        }
        let resumed = saved.is_some();
        let (id, shuffle_options, cursor) = saved.unwrap_or_else(|| (
            generate_id("prac"), filter.shuffle_options.unwrap_or(default_shuffle), None,
        ));
        if !resumed || daily {
            let ids = select_question_ids_for_mode(
                tx, &bank_id, mode, &filter, days_until_exam_date(target_exam_date.as_deref(), now), now,
            )?;
            if !resumed {
                if ids.is_empty() {
                    return Err(match mode {
                        PracticeMode::Wrong => "暂无错题",
                        PracticeMode::Favorite => "暂无收藏题目",
                        PracticeMode::Ebbinghaus => "今天的学习任务已完成",
                        _ => "当前范围没有可练习的题目，请调整筛选条件",
                    }.into());
                }
                tx.execute(
                    "UPDATE qb_practice_sessions SET status = 'completed'
                     WHERE bank_id = ?1 AND mode = ?2 AND status = 'active'
                       AND (?3 OR filter_json = ?4)",
                    params![bank_id, mode.as_db_str(), daily || dynamic, filter_json],
                ).map_err(|e| format!("归档上轮练习失败：{e}"))?;
                tx.execute(
                    "INSERT INTO qb_practice_sessions
                     (id, bank_id, mode, filter_json, question_ids_json, effective_shuffle_options,
                      current_index, answered_count, correct_count, status, started_at, updated_at, study_day)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, 0, 0, 0, 'active', ?7, ?7, ?8)",
                    params![id, bank_id, mode.as_db_str(), filter_json,
                        serde_json::to_string(&ids).map_err(|e| e.to_string())?, shuffle_options, timestamp, day],
                ).map_err(|e| format!("创建练习失败：{e}"))?;
            }
            sync_queue(tx, &id, &ids)?;
        }

        let slots = load_practice_slots(tx, &id)?;
        if slots.is_empty() {
            return Err("今天的学习任务已完成".into());
        }
        let ids: Vec<_> = slots.iter().filter(|s| !s.is_retry).map(|s| s.question_id.clone()).collect();
        let questions = load_questions_by_ids_ordered(tx, &ids, &timestamp)?;
        let current_index = slots.iter().position(|s| Some(&s.id) == cursor.as_ref())
            .or_else(|| slots.iter().position(|s| s.result.is_none())).unwrap_or(0);
        let current_slot_id = Some(slots[current_index].id.clone());
        let answered_count = slots.iter().filter(|s| s.result.is_some()).count();
        let correct_count = slots.iter().filter(|s| s.result == Some(PracticeResult::Correct)).count();
        let unknown_count = slots.iter().filter(|s| s.result == Some(PracticeResult::Unknown)).count();
        tx.execute(
            "UPDATE qb_practice_sessions SET current_index = ?1, current_slot_id = ?2,
                answered_count = ?3, correct_count = ?4, unknown_count = ?5, updated_at = ?6 WHERE id = ?7",
            params![current_index as i64, current_slot_id, answered_count as i64, correct_count as i64, unknown_count as i64, timestamp, id],
        ).map_err(|e| format!("保存继续练习位置失败：{e}"))?;
        Ok(PracticeSessionDetail {
            id, bank_id, bank_name, target_exam_date, mode, shuffle_options, current_index,
            current_slot_id, answered_count, correct_count, unknown_count, status: "active".into(),
            resumed, questions, slots,
        })
    }).await
}

/// 改期或在其他模式学习后，刷新今日未答部分。已答题、草稿、复测和当前题身份保持不变。
fn sync_queue(tx: &Transaction<'_>, session: &str, planned: &[String]) -> Result<(), String> {
    let slots = load_practice_slots(tx, session)?;
    let wanted: HashSet<_> = planned.iter().collect();
    let mut retained = HashSet::new();
    let mut position = 0;
    for slot in slots.iter().filter(|s| !s.is_retry) {
        if slot.result.is_none()
            && slot.user_answer.is_none()
            && !slot.revealed
            && !wanted.contains(&slot.question_id)
        {
            tx.execute(
                "DELETE FROM qb_practice_slots WHERE session_id = ?1 AND slot_id = ?2",
                params![session, slot.id],
            )
            .map_err(|e| format!("调整今日计划失败：{e}"))?;
        } else {
            retained.insert(&slot.question_id);
            position += 1;
        }
    }
    let mut insert = tx
        .prepare(
            "INSERT INTO qb_practice_slots (session_id, slot_id, question_id, position)
         VALUES (?1, ?2, ?2, ?3)",
        )
        .map_err(|e| format!("准备保存练习题目失败：{e}"))?;
    let mut order = slots
        .iter()
        .filter(|s| !s.is_retry && retained.contains(&s.question_id))
        .map(|s| &s.id)
        .collect::<Vec<_>>();
    for question in planned.iter().filter(|id| !retained.contains(id)) {
        insert
            .execute(params![session, question, position])
            .map_err(|e| format!("保存练习题目失败：{e}"))?;
        order.push(question);
        position += 1;
    }
    if !slots.is_empty() {
        order.extend(slots.iter().filter(|s| s.is_retry).map(|s| &s.id));
        let mut reorder = tx.prepare(
            "UPDATE qb_practice_slots SET position = ?1 WHERE session_id = ?2 AND slot_id = ?3 AND position != ?1",
        ).map_err(|e| e.to_string())?;
        for (index, slot) in order.iter().enumerate() {
            reorder
                .execute(params![index as i64, session, slot])
                .map_err(|e| e.to_string())?;
        }
    }
    Ok(())
}
