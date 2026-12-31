use super::{
    active_owner_space_id, days_until_exam_date, generate_id, load_bank_daily_study_plan,
    load_practice_slots, load_questions_by_ids_ordered, now_shanghai, select_question_ids_for_mode,
    DailyKind, Database, PracticeMode, PracticeResult, PracticeSessionDetail, PracticeSessionSlot,
    StartPracticeInput,
};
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
        let daily = mode == PracticeMode::Ebbinghaus;
        let dynamic = matches!(mode, PracticeMode::Wrong | PracticeMode::Favorite);
        let mut filter = input.filter.unwrap_or_default();
        if daily {
            match filter.daily_kind {
                None => return Err("请选择学习或复习".into()),
                Some(DailyKind::Review) => filter.extra_new_count = None,
                Some(DailyKind::Study) => filter.extra_new_count = filter.extra_new_count.filter(|n| *n > 0),
            }
        }
        let days_left = days_until_exam_date(target_exam_date.as_deref(), now);
        if mode == PracticeMode::Memorize {
            let ids = select_question_ids_for_mode(tx, &bank_id, mode, &filter, None)?;
            if ids.is_empty() {
                return Err("当前范围没有可预习的题目".into());
            }
            let questions = load_questions_by_ids_ordered(tx, &ids, &timestamp)?;
            let slots = ids.into_iter().map(|qid| PracticeSessionSlot {
                id: qid.clone(), question_id: qid, is_retry: false, user_answer: None,
                result: None, rated_value: None, can_override_correct: false, revealed: false,
                review_log_id: None,
            }).collect();
            return Ok(PracticeSessionDetail {
                id: generate_id("preview"), bank_id, bank_name, target_exam_date, mode,
                shuffle_options: filter.shuffle_options.unwrap_or(default_shuffle),
                filter, study_day: None, current_index: 0, current_slot_id: None, answered_count: 0,
                correct_count: 0, unknown_count: 0, status: "preview".into(), resumed: false,
                bank_unseen_count: 0, extra_batch_size: 0, questions, slots,
            });
        }
        let kind = filter.daily_kind.map(DailyKind::as_str);
        let filter_json = serde_json::to_string(&filter).map_err(|e| e.to_string())?;
        let requested = input.resume_session_id.as_deref();
        let saved: Option<(String, bool, Option<String>, Option<String>)> =
            if (!daily && input.force_new.unwrap_or(false)) || (dynamic && requested.is_none()) {
                None
            } else {
                tx.query_row(
                    "SELECT id, effective_shuffle_options, current_slot_id, filter_json
                     FROM qb_practice_sessions p
                     WHERE bank_id = ?1 AND mode = ?2 AND status = 'active' AND study_day IS NOT NULL
                       AND (NOT ?3 OR (study_day = ?4 AND json_extract(filter_json, '$.dailyKind') = ?8))
                       AND CASE
                             WHEN ?5 IS NOT NULL THEN id = ?5
                             WHEN ?3 THEN 1
                             ELSE filter_json = ?6
                           END
                       AND p.owner_space_id = ?7
                       AND (NOT ?9 OR json_extract(filter_json, '$.extraNewCount') > 0 OR EXISTS (
                           SELECT 1 FROM qb_practice_slots t WHERE t.session_id = p.id AND t.retry_of IS NOT NULL
                             AND t.position >= 0 AND t.result IS NULL
                       ))
                       AND EXISTS (
                           SELECT 1 FROM qb_practice_slots s JOIN qb_questions q ON q.id = s.question_id
                           WHERE s.session_id = p.id AND q.owner_space_id = p.owner_space_id AND q.deleted_at IS NULL
                             AND (NOT ?3 OR (s.result IS NULL AND s.position >= 0))
                       )
                     ORDER BY updated_at DESC, rowid DESC LIMIT 1",
                    params![bank_id, mode.as_db_str(), daily, day, requested, filter_json, &space, kind,
                        daily && filter.extra_new_count.is_some_and(|n| n > 0)],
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
        let (plan, reviews) = load_bank_daily_study_plan(tx, &bank_id, days_left, now)?;
        let plans = Some((&plan, &reviews));

        if !resumed {
            if daily && plan.new_remaining > 0 && filter.extra_new_count.is_some() {
                return Err("请先完成今日新题计划".into());
            }
            let ids =
                select_question_ids_for_mode(tx, &bank_id, mode, &filter, plans)?;
            if ids.is_empty() {
                return Err(match mode {
                    PracticeMode::Wrong => "暂无错题",
                    PracticeMode::Favorite => "暂无收藏题目",
                    PracticeMode::Ebbinghaus if filter.extra_new_count.is_some() => {
                        "当前题库已没有更多未学新题"
                    }
                    PracticeMode::Ebbinghaus if filter.daily_kind == Some(DailyKind::Review) => {
                        "今天没有到期的复习题"
                    }
                    PracticeMode::Ebbinghaus => "今天的学习任务已完成",
                    _ => "当前范围没有可练习的题目，请调整筛选条件",
                }
                .into());
            }
            tx.execute(
                "UPDATE qb_practice_sessions SET status = 'completed'
                 WHERE bank_id = ?1 AND mode = ?2 AND status = 'active'
                   AND (CASE WHEN ?6 THEN json_extract(filter_json, '$.dailyKind') = ?7
                        ELSE ?3 OR filter_json = ?4 END) AND owner_space_id = ?5",
                params![bank_id, mode.as_db_str(), dynamic, filter_json, &space, daily, kind],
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
        } else {
            filter = saved_filter_raw.as_deref()
                .and_then(|raw| serde_json::from_str(raw).ok())
                .unwrap_or_default();
            if daily {
                // 加练期间调高目标，保留本轮作答和复测，只补齐新的计划差额。
                if plan.new_remaining > 0 && filter.extra_new_count.take().is_some() {
                    tx.execute(
                        "UPDATE qb_practice_sessions SET filter_json = ?1 WHERE id = ?2",
                        params![serde_json::to_string(&filter).map_err(|e| e.to_string())?, id],
                    ).map_err(|e| format!("更新学习目标失败：{e}"))?;
                }
                let mut remaining = filter.clone();
                if let Some(batch) = filter.extra_new_count {
                    let done = load_practice_slots(tx, &id)?.iter()
                        .filter(|s| !s.is_retry && s.result.is_some()).count();
                    remaining.extra_new_count = Some(batch.saturating_sub(done));
                }
                let ids = if remaining.extra_new_count == Some(0) {
                    Vec::new()
                } else {
                    select_question_ids_for_mode(tx, &bank_id, mode, &remaining, plans)?
                };
                sync_queue(tx, &id, &ids)?;
            }
        }

        let slots = load_practice_slots(tx, &id)?;
        if slots.is_empty() || (daily && slots.iter().all(|s| s.result.is_some())) {
            return Err(if filter.daily_kind == Some(DailyKind::Review) {
                "今天没有到期的复习题"
            } else {
                "今天的学习任务已完成"
            }.into());
        }
        let ids: Vec<_> = slots
            .iter()
            .filter(|s| !s.is_retry)
            .map(|s| s.question_id.clone())
            .collect();
        let mut questions = load_questions_by_ids_ordered(tx, &ids, &timestamp)?;
        if !reviews.adjusted.is_empty() {
            for question in &mut questions {
                reviews.project(&question.id, &mut question.state, now.date_naive());
            }
        }
        let current_index = slots
            .iter()
            .position(|s| Some(&s.id) == cursor.as_ref() && (!daily || s.result.is_none()))
            .or_else(|| slots.iter().position(|s| s.result.is_none()))
            .unwrap_or(0);
        let current_slot_id = Some(slots[current_index].id.clone());
        let answered_count = slots.iter().filter(|s| !s.is_retry && s.result.is_some()).count();
        let correct_count = slots
            .iter()
            .filter(|s| !s.is_retry && s.result == Some(PracticeResult::Correct))
            .count();
        let unknown_count = slots
            .iter()
            .filter(|s| !s.is_retry && s.result == Some(PracticeResult::Unknown))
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
        Ok(PracticeSessionDetail {
            id,
            bank_id,
            bank_name,
            target_exam_date,
            mode,
            filter,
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
        if slot.result.is_none() && !wanted.contains(&slot.question_id) {
            // 暂停已不在当前计划内的题位，日内重新入选时恢复草稿。
            tx.execute(
                "UPDATE qb_practice_slots SET position = -1 WHERE session_id = ?1 AND slot_id = ?2",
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
         VALUES (?1, ?2, ?2, ?3)
         ON CONFLICT(session_id, slot_id) DO UPDATE SET position = excluded.position",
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
