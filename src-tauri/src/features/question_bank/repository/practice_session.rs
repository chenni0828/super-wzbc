use super::{
    active_owner_space_id, days_until_exam_date, generate_id, load_bank_daily_study_plan,
    load_practice_slots, load_questions_by_ids_ordered, now_shanghai, review_day_cutoff,
    select_question_ids_for_mode, Database, PracticeFilter, PracticeMode, PracticeResult,
    PracticeSessionDetail, StartPracticeInput,
};
use chrono::{DateTime, FixedOffset};
use rusqlite::{params, OptionalExtension, Transaction};
use std::collections::HashSet;

pub(crate) const DAILY_SESSION_EXPIRED_MSG: &str =
    "昨日学习时间已到，本轮练习已自动归档，请查看今日学习计划";

/// 将过期未完成的每日学习计划（ebbinghaus，study_day != today）真正归档为 completed。
pub(crate) async fn archive_expired_daily_sessions(
    db: &Database,
    bank_id: Option<&str>,
) -> Result<usize, String> {
    let bank_id_owned = bank_id.map(ToString::to_string);
    let now = now_shanghai();
    let today = now.date_naive().to_string();
    let now_iso = now.to_rfc3339_opts(chrono::SecondsFormat::Secs, false);
    let bank_id_for_read = bank_id_owned.clone();
    let today_for_read = today.clone();
    let has_expired: bool = db
        .read(move |conn| {
            let space = active_owner_space_id(conn)?;
            let exists: bool = if let Some(ref bid) = bank_id_for_read {
                conn.query_row(
                    "SELECT EXISTS(
                        SELECT 1 FROM qb_practice_sessions
                        WHERE owner_space_id = ?1 AND bank_id = ?2 AND mode = 'ebbinghaus'
                          AND status = 'active' AND (study_day IS NULL OR study_day <> ?3)
                     )",
                    params![&space, bid, &today_for_read],
                    |row| row.get(0),
                )
            } else {
                conn.query_row(
                    "SELECT EXISTS(
                        SELECT 1 FROM qb_practice_sessions
                        WHERE owner_space_id = ?1 AND mode = 'ebbinghaus'
                          AND status = 'active' AND (study_day IS NULL OR study_day <> ?2)
                     )",
                    params![&space, &today_for_read],
                    |row| row.get(0),
                )
            }
            .map_err(|e| format!("检查过期每日练习失败：{e}"))?;
            Ok(exists)
        })
        .await?;
    if !has_expired {
        return Ok(0);
    }
    db.write_tx(move |tx| {
        let space = active_owner_space_id(tx)?;
        let changed = if let Some(ref bid) = bank_id_owned {
            tx.execute(
                "UPDATE qb_practice_sessions SET status = 'completed', updated_at = ?1
                 WHERE owner_space_id = ?2 AND bank_id = ?3 AND mode = 'ebbinghaus'
                   AND status = 'active' AND (study_day IS NULL OR study_day <> ?4)",
                params![&now_iso, &space, bid, &today],
            )
        } else {
            tx.execute(
                "UPDATE qb_practice_sessions SET status = 'completed', updated_at = ?1
                 WHERE owner_space_id = ?2 AND mode = 'ebbinghaus'
                   AND status = 'active' AND (study_day IS NULL OR study_day <> ?3)",
                params![&now_iso, &space, &today],
            )
        }
        .map_err(|e| format!("归档过期每日练习失败：{e}"))?;
        Ok(changed)
    })
    .await
}

/// 若指定会话是已跨天的每日学习计划（ebbinghaus 且 study_day != today），立即提交归档并返回 true。
pub(crate) async fn archive_if_expired_daily_session(
    db: &Database,
    session_id: &str,
) -> Result<bool, String> {
    let sid = session_id.to_string();
    let now = now_shanghai();
    let today = now.date_naive().to_string();
    let now_iso = now.to_rfc3339_opts(chrono::SecondsFormat::Secs, false);
    let sid_for_read = sid.clone();
    let today_for_read = today.clone();
    let expired_state: Option<bool> = db
        .read(move |conn| {
            let space = active_owner_space_id(conn)?;
            let row: Option<(String, Option<String>, String)> = conn
                .query_row(
                    "SELECT mode, study_day, status FROM qb_practice_sessions
                     WHERE id = ?1 AND owner_space_id = ?2",
                    params![&sid_for_read, &space],
                    |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
                )
                .optional()
                .map_err(|e| format!("检查每日练习日期失败：{e}"))?;
            Ok(row.and_then(|(mode, study_day, status)| {
                if mode == PracticeMode::Ebbinghaus.as_db_str()
                    && study_day.as_deref() != Some(today_for_read.as_str())
                {
                    Some(status == "active")
                } else {
                    None
                }
            }))
        })
        .await?;
    let Some(needs_archive_write) = expired_state else {
        return Ok(false);
    };
    if needs_archive_write {
        db.write_tx(move |tx| {
            let space = active_owner_space_id(tx)?;
            tx.execute(
                "UPDATE qb_practice_sessions SET status = 'completed', updated_at = ?1
                 WHERE id = ?2 AND owner_space_id = ?3 AND status = 'active'",
                params![&now_iso, &sid, &space],
            )
            .map_err(|e| format!("归档昨日每日练习失败：{e}"))?;
            Ok(())
        })
        .await?;
    }
    Ok(true)
}

/// 每个专项范围独立续做。保存选项顺序、题序和光标，重开时不重新抽题。
pub async fn start_or_resume_practice_session(
    db: &Database,
    input: StartPracticeInput,
) -> Result<PracticeSessionDetail, String> {
    if input.mode == PracticeMode::Ebbinghaus {
        let _ = archive_expired_daily_sessions(db, Some(&input.bank_id)).await?;
        if !input.force_new.unwrap_or(false) {
            if let Some(ref requested_id) = input.resume_session_id {
                if archive_if_expired_daily_session(db, requested_id).await? {
                    return Err(DAILY_SESSION_EXPIRED_MSG.into());
                }
            }
        }
    }
    db.write_tx(move |tx| {
        let now = now_shanghai();
        let timestamp = now.to_rfc3339_opts(chrono::SecondsFormat::Secs, false);
        let day = now.date_naive().to_string();
        let mode = input.mode;
        let bank_id = input.bank_id;
        let space = active_owner_space_id(tx)?;
        let (bank_name, target_exam_date, default_shuffle): (String, Option<String>, bool) = tx
            .query_row(
                "SELECT name, target_exam_date, shuffle_options_default FROM qb_banks
                 WHERE id = ?1 AND owner_space_id = ?2 AND deleted_at IS NULL",
                params![&bank_id, &space],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .map_err(|e| format!("读取题库失败：{e}"))?;
        let filter = input.filter.unwrap_or_default();
        let filter_json = serde_json::to_string(&filter).map_err(|e| e.to_string())?;
        let daily = mode == PracticeMode::Ebbinghaus;
        let dynamic = matches!(mode, PracticeMode::Wrong | PracticeMode::Favorite);
        let requested = input.resume_session_id.as_deref();
        let saved: Option<(String, bool, Option<String>, Option<String>)> =
            if input.force_new.unwrap_or(false) || (dynamic && requested.is_none()) {
                None
            } else {
                tx.query_row(
                    "SELECT id, effective_shuffle_options, current_slot_id, filter_json
                     FROM qb_practice_sessions p
                     WHERE bank_id = ?1 AND mode = ?2 AND status = 'active' AND study_day IS NOT NULL
                       AND (NOT ?3 OR study_day = ?4)
                       AND CASE
                             WHEN ?5 IS NOT NULL THEN id = ?5
                             WHEN ?3 THEN 1
                             ELSE filter_json = ?6
                           END
                       AND p.owner_space_id = ?7
                       AND EXISTS (
                           SELECT 1 FROM qb_practice_slots s JOIN qb_questions q ON q.id = s.question_id
                           WHERE s.session_id = p.id AND q.owner_space_id = p.owner_space_id AND q.deleted_at IS NULL
                       )
                     ORDER BY updated_at DESC, rowid DESC LIMIT 1",
                    params![bank_id, mode.as_db_str(), daily, day, requested, filter_json, &space],
                    |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
                )
                .optional()
                .map_err(|e| format!("读取练习进度失败：{e}"))?
            };
        if requested.is_some() && saved.is_none() && !input.force_new.unwrap_or(false) {
            return Err("该练习已结束，请重新开始".into());
        }
        let resumed = saved.is_some();
        let (id, shuffle_options, cursor, saved_filter_raw) = saved.unwrap_or_else(|| {
            (
                generate_id("prac"),
                filter.shuffle_options.unwrap_or(default_shuffle),
                None,
                None,
            )
        });
        let days_left = days_until_exam_date(target_exam_date.as_deref(), now);

        if !resumed {
            let ids =
                select_question_ids_for_mode(tx, &bank_id, mode, &filter, days_left, now)?;
            if ids.is_empty() {
                return Err(match mode {
                    PracticeMode::Wrong => "暂无错题",
                    PracticeMode::Favorite => "暂无收藏题目",
                    PracticeMode::Ebbinghaus if filter.extra_new_count.is_some() => {
                        "当前题库已没有更多未学新题"
                    }
                    PracticeMode::Ebbinghaus if filter.advance_review_tomorrow.unwrap_or(false) => {
                        "明日暂无待复习题目"
                    }
                    PracticeMode::Ebbinghaus => "今天的学习任务已完成",
                    _ => "当前范围没有可练习的题目，请调整筛选条件",
                }
                .into());
            }
            tx.execute(
                "UPDATE qb_practice_sessions SET status = 'completed'
                 WHERE bank_id = ?1 AND mode = ?2 AND status = 'active'
                   AND (?3 OR filter_json = ?4) AND owner_space_id = ?5",
                params![bank_id, mode.as_db_str(), daily || dynamic, filter_json, &space],
            )
            .map_err(|e| format!("归档上轮练习失败：{e}"))?;
            tx.execute(
                "INSERT INTO qb_practice_sessions
                 (id, owner_space_id, bank_id, mode, filter_json, question_ids_json, effective_shuffle_options,
                  current_index, answered_count, correct_count, status, started_at, updated_at, study_day)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 0, 0, 0, 'active', ?8, ?8, ?9)",
                params![
                    id,
                    space,
                    bank_id,
                    mode.as_db_str(),
                    filter_json,
                    serde_json::to_string(&ids).map_err(|e| e.to_string())?,
                    shuffle_options,
                    timestamp,
                    day
                ],
            )
            .map_err(|e| format!("创建练习失败：{e}"))?;
            sync_queue(tx, &id, &ids)?;
        } else if daily {
            let mut saved_filter: PracticeFilter = saved_filter_raw
                .as_deref()
                .and_then(|raw| serde_json::from_str(raw).ok())
                .unwrap_or_default();
            let append_extra = filter.extra_new_count.filter(|n| *n > 0);
            if saved_filter.extra_new_count.is_some() || append_extra.is_some() {
                sync_extra_queue(tx, &id, &bank_id, now, append_extra)?;
                if append_extra.is_some() && saved_filter.extra_new_count.is_none() {
                    saved_filter.extra_new_count = append_extra;
                    let merged_json =
                        serde_json::to_string(&saved_filter).map_err(|e| e.to_string())?;
                    tx.execute(
                        "UPDATE qb_practice_sessions SET filter_json = ?1 WHERE id = ?2",
                        params![merged_json, id],
                    )
                    .map_err(|e| format!("更新加练会话标记失败：{e}"))?;
                }
            } else {
                let ids = select_question_ids_for_mode(
                    tx,
                    &bank_id,
                    mode,
                    &saved_filter,
                    days_left,
                    now,
                )?;
                sync_queue(tx, &id, &ids)?;
            }
        }

        let slots = load_practice_slots(tx, &id)?;
        if slots.is_empty() || (daily && slots.iter().all(|s| s.result.is_some())) {
            return Err("今天的学习任务已完成".into());
        }
        let ids: Vec<_> = slots
            .iter()
            .filter(|s| !s.is_retry)
            .map(|s| s.question_id.clone())
            .collect();
        let questions = load_questions_by_ids_ordered(tx, &ids, &timestamp)?;
        let current_index = slots
            .iter()
            .position(|s| Some(&s.id) == cursor.as_ref() && (!daily || s.result.is_none()))
            .or_else(|| slots.iter().position(|s| s.result.is_none()))
            .unwrap_or(0);
        let current_slot_id = Some(slots[current_index].id.clone());
        let answered_count = slots.iter().filter(|s| s.result.is_some()).count();
        let correct_count = slots
            .iter()
            .filter(|s| s.result == Some(PracticeResult::Correct))
            .count();
        let unknown_count = slots
            .iter()
            .filter(|s| s.result == Some(PracticeResult::Unknown))
            .count();
        tx.execute(
            "UPDATE qb_practice_sessions SET current_index = ?1, current_slot_id = ?2,
                answered_count = ?3, correct_count = ?4, unknown_count = ?5, updated_at = ?6 WHERE id = ?7",
            params![
                current_index as i64,
                current_slot_id,
                answered_count as i64,
                correct_count as i64,
                unknown_count as i64,
                timestamp,
                id
            ],
        )
        .map_err(|e| format!("保存继续练习位置失败：{e}"))?;
        let plan = load_bank_daily_study_plan(tx, &bank_id, days_left, now)?;
        Ok(PracticeSessionDetail {
            id,
            bank_id,
            bank_name,
            target_exam_date,
            mode,
            study_day: Some(day),
            shuffle_options,
            current_index,
            current_slot_id,
            answered_count,
            correct_count,
            unknown_count,
            status: "active".into(),
            resumed,
            bank_unseen_count: plan.unseen,
            extra_batch_size: plan.extra_batch_size,
            questions,
            slots,
        })
    })
    .await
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
        let mut reorder = tx
            .prepare(
                "UPDATE qb_practice_slots SET position = ?1 WHERE session_id = ?2 AND slot_id = ?3 AND position != ?1",
            )
            .map_err(|e| e.to_string())?;
        for (index, slot) in order.iter().enumerate() {
            reorder
                .execute(params![index as i64, session, slot])
                .map_err(|e| e.to_string())?;
        }
    }
    Ok(())
}

/// 恢复顺序加练会话时保留尚未作答的本批未学题，仅剔除已在其他模式刷完且未到期的题目，并按需追加新一批。
fn sync_extra_queue(
    tx: &Transaction<'_>,
    session: &str,
    bank_id: &str,
    now: DateTime<FixedOffset>,
    append_extra_count: Option<usize>,
) -> Result<(), String> {
    let slots = load_practice_slots(tx, session)?;
    let cutoff = review_day_cutoff(now);
    let due_ids: Vec<String> = {
        let mut stmt = tx
            .prepare(
                "SELECT q.id
                 FROM qb_questions q
                 JOIN qb_question_states s ON s.question_id = q.id
                 WHERE q.bank_id = ?1 AND q.deleted_at IS NULL AND s.srs_due_at IS NOT NULL AND julianday(s.srs_due_at) < julianday(?2)
                 ORDER BY julianday(s.srs_due_at) ASC, q.order_in_bank ASC, q.id ASC",
            )
            .map_err(|e| format!("查询待复习题目失败：{e}"))?;
        let collected = stmt
            .query_map(params![bank_id, cutoff], |row| row.get(0))
            .and_then(|rows| rows.collect::<rusqlite::Result<Vec<String>>>())
            .map_err(|e| format!("读取待复习题目失败：{e}"))?;
        collected
    };
    let unseen_ids: Vec<String> = {
        let mut stmt = tx
            .prepare(
                "SELECT q.id
                 FROM qb_questions q
                 LEFT JOIN qb_question_states s ON s.question_id = q.id
                 WHERE q.bank_id = ?1 AND q.deleted_at IS NULL AND COALESCE(s.attempts_count, 0) = 0
                 ORDER BY q.order_in_bank ASC, q.id ASC",
            )
            .map_err(|e| format!("查询未学新题失败：{e}"))?;
        let collected = stmt
            .query_map([bank_id], |row| row.get(0))
            .and_then(|rows| rows.collect::<rusqlite::Result<Vec<String>>>())
            .map_err(|e| format!("读取未学新题失败：{e}"))?;
        collected
    };
    let due_set: HashSet<&String> = due_ids.iter().collect();
    let unseen_set: HashSet<&String> = unseen_ids.iter().collect();

    let mut retained: HashSet<String> = HashSet::new();
    let mut order: Vec<String> = Vec::new();
    for slot in slots.iter().filter(|s| !s.is_retry) {
        let untouched = slot.result.is_none() && slot.user_answer.is_none() && !slot.revealed;
        if untouched
            && !due_set.contains(&slot.question_id)
            && !unseen_set.contains(&slot.question_id)
        {
            tx.execute(
                "DELETE FROM qb_practice_slots WHERE session_id = ?1 AND slot_id = ?2",
                params![session, slot.id],
            )
            .map_err(|e| format!("同步加练题单失败：{e}"))?;
        } else {
            retained.insert(slot.question_id.clone());
            order.push(slot.id.clone());
        }
    }

    let mut to_append: Vec<String> = Vec::new();
    for due in &due_ids {
        if !retained.contains(due) {
            retained.insert(due.clone());
            to_append.push(due.clone());
        }
    }
    if let Some(extra_count) = append_extra_count {
        let mut added = 0usize;
        for qid in &unseen_ids {
            if added >= extra_count {
                break;
            }
            if retained.insert(qid.clone()) {
                to_append.push(qid.clone());
                added += 1;
            }
        }
    }

    if !to_append.is_empty() {
        let mut insert = tx
            .prepare(
                "INSERT INTO qb_practice_slots (session_id, slot_id, question_id, position)
                 VALUES (?1, ?2, ?2, ?3)",
            )
            .map_err(|e| format!("准备追加加练题目失败：{e}"))?;
        let mut pos = order.len() as i64;
        for qid in &to_append {
            insert
                .execute(params![session, qid, pos])
                .map_err(|e| format!("追加加练题目失败：{e}"))?;
            order.push(qid.clone());
            pos += 1;
        }
    }

    order.extend(slots.iter().filter(|s| s.is_retry).map(|s| s.id.clone()));
    let mut reorder = tx
        .prepare(
            "UPDATE qb_practice_slots SET position = ?1 WHERE session_id = ?2 AND slot_id = ?3 AND position != ?1",
        )
        .map_err(|e| e.to_string())?;
    for (index, slot_id) in order.iter().enumerate() {
        reorder
            .execute(params![index as i64, session, slot_id])
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}
