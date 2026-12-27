use super::{active_owner_space_id, load_question_state_on_conn, now_iso_shanghai, now_shanghai};
use crate::features::question_bank::models::{LearningEvent, LearningEventType, PracticeResult};
use rusqlite::{params, Connection};
use superwzbc_qb_core::history::{reschedule_first, today_counts, StudyHistory, Time};

/// 同步事件是可跨设备还原的历史。旧版没有事件编号的正式日志只作为兼容补充。
pub(crate) fn load_events(
    conn: &Connection,
    space: &str,
    bank: Option<&str>,
) -> Result<Vec<LearningEvent>, String> {
    let mut events = Vec::new();
    {
        let mut stmt = conn
            .prepare(
                "SELECT e.event_id, e.bank_id, e.question_id, e.event_type, e.target_event_id,
                        e.source_mode, e.rating, e.result, e.bool_value, e.device_id, e.occurred_at
                 FROM qb_learning_events e
                 JOIN qb_banks b ON b.id=e.bank_id AND b.owner_space_id=e.owner_space_id
                 LEFT JOIN qb_questions q ON q.id=e.question_id AND q.bank_id=b.id AND q.owner_space_id=e.owner_space_id
                 WHERE e.owner_space_id=?1 AND (?2 IS NULL OR e.bank_id=?2) AND b.deleted_at IS NULL
                   AND (e.event_type IN ('bank_progress_reset','revoke') OR (q.id IS NOT NULL AND q.deleted_at IS NULL))
                 UNION ALL
                 SELECT 'legacy-log:' || l.id, l.bank_id, l.question_id, 'answer', NULL, l.source_mode,
                        l.rating, COALESCE(l.result, CASE WHEN l.is_correct=1 THEN 'correct' ELSE 'wrong' END),
                        NULL, 'local', l.answered_at
                 FROM qb_review_logs l
                 JOIN qb_questions q ON q.id=l.question_id AND q.owner_space_id=l.owner_space_id
                 JOIN qb_banks b ON b.id=q.bank_id AND b.owner_space_id=q.owner_space_id
                 WHERE l.owner_space_id=?1 AND (?2 IS NULL OR l.bank_id=?2)
                   AND q.deleted_at IS NULL AND b.deleted_at IS NULL AND l.is_in_session_retry=0
                   AND l.learning_event_id IS NULL
                   AND NOT EXISTS (SELECT 1 FROM qb_learning_events e WHERE e.owner_space_id=l.owner_space_id
                       AND e.bank_id=l.bank_id AND e.question_id=l.question_id
                       AND e.event_type='answer' AND julianday(e.occurred_at)=julianday(l.answered_at))",
            )
            .map_err(|err| err.to_string())?;
        let rows = stmt
            .query_map(params![space, bank], |row| {
                let event_type_raw: String = row.get(3)?;
                let event_type = match event_type_raw.as_str() {
                    "answer" | "attempt" | "memory_rate" => Some(LearningEventType::Attempt),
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
                let result = result_raw.as_deref().and_then(PracticeResult::from_db);
                let is_favorite = row.get::<_, Option<i64>>(8)?.map(|value| value != 0);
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
    Ok(events)
}

/// 批量读取已有状态。恢复旧备份时，缺失的正式事件不能清掉已保存的历史。
pub(crate) fn snapshots(
    conn: &Connection,
    space: &str,
    bank: Option<&str>,
    now_iso: &str,
) -> Result<std::collections::HashMap<String, (String, super::QuestionStateView)>, String> {
    let mut stmt = conn
        .prepare(
            "SELECT s.attempts_count,s.correct_count,s.wrong_count,s.consecutive_correct,
                s.is_wrong,s.is_favorite,s.last_result,s.last_answered_at,
                s.srs_stage,s.srs_ease,s.srs_interval_minutes,s.srs_due_at,s.wrong_reason,
                s.question_id,s.bank_id
         FROM qb_question_states s
         JOIN qb_questions q ON q.id=s.question_id AND q.owner_space_id=s.owner_space_id
         JOIN qb_banks b ON b.id=q.bank_id AND b.owner_space_id=q.owner_space_id
         WHERE s.owner_space_id=?1 AND (?2 IS NULL OR s.bank_id=?2)
           AND b.deleted_at IS NULL AND q.deleted_at IS NULL
           AND (s.attempts_count>0 OR s.is_favorite=1 OR s.is_wrong=1)",
        )
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map(params![space, bank], |row| {
            Ok((
                row.get(13)?,
                (row.get(14)?, super::read_question_state(row, now_iso)?),
            ))
        })
        .map_err(|e| e.to_string())?;
    rows.collect::<rusqlite::Result<_>>()
        .map_err(|e| format!("读取学习状态失败：{e}"))
}

pub(super) fn counts(
    conn: &Connection,
    bank: Option<&str>,
    now: Time,
) -> Result<(u32, u32), String> {
    let space = active_owner_space_id(conn)?;
    let events = load_events(conn, &space, bank)?;
    let mut stmt = conn
        .prepare(
            "SELECT s.question_id, s.attempts_count, s.last_answered_at FROM qb_question_states s
         JOIN qb_questions q ON q.id=s.question_id AND q.owner_space_id=s.owner_space_id
         JOIN qb_banks b ON b.id=q.bank_id AND b.owner_space_id=q.owner_space_id
         WHERE s.owner_space_id=?1 AND (?2 IS NULL OR s.bank_id=?2)
           AND b.deleted_at IS NULL AND q.deleted_at IS NULL AND s.attempts_count > 0
           AND date(s.last_answered_at,'+8 hours')=?3",
        )
        .map_err(|e| e.to_string())?;
    let snapshots = stmt
        .query_map(params![space, bank, now.date_naive().to_string()], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, u32>(1)?,
                row.get::<_, Option<String>>(2)?,
            ))
        })
        .and_then(|rows| rows.collect::<rusqlite::Result<Vec<_>>>())
        .map_err(|e| e.to_string())?;
    Ok(today_counts(
        &events,
        snapshots
            .iter()
            .map(|(id, count, last)| (id.as_str(), *count, last.as_deref())),
        now.date_naive(),
    ))
}

pub(super) fn apply_recorded_answers(
    tx: &rusqlite::Transaction<'_>,
    bank_id: &str,
    now: Time,
    pending: std::collections::HashMap<String, (String, super::QuestionStateView)>,
) -> Result<(), String> {
    if pending.is_empty() {
        return Ok(());
    }
    let space = active_owner_space_id(tx)?;
    let (exam, threshold): (Option<String>, u32) = tx
        .query_row(
            "SELECT target_exam_date, wrong_auto_resolve_streak FROM qb_banks
         WHERE id=?1 AND owner_space_id=?2 AND deleted_at IS NULL",
            params![bank_id, space],
            |r| Ok((r.get(0)?, r.get::<_, i64>(1)?.max(1) as u32)),
        )
        .map_err(|e| format!("读取题库设置失败：{e}"))?;
    let events = load_events(tx, &space, None)?;
    let states = superwzbc_qb_core::history::apply_recorded_answers(
        &events,
        now,
        bank_id,
        exam.as_deref(),
        threshold,
        pending,
    )?;
    for (id, state) in states {
        super::practice_answer::write_question_review(tx, &id, &state)?;
    }
    Ok(())
}

pub(crate) fn migrate_first_reviews(conn: &Connection, space: &str) -> Result<(), String> {
    let mut stmt = conn.prepare(
        "SELECT s.question_id, b.target_exam_date FROM qb_question_states s
         JOIN qb_banks b ON b.id=s.bank_id AND b.owner_space_id=s.owner_space_id
         JOIN qb_questions q ON q.id=s.question_id AND q.owner_space_id=s.owner_space_id
         WHERE s.owner_space_id=?1 AND s.attempts_count=1 AND b.deleted_at IS NULL AND q.deleted_at IS NULL"
    ).map_err(|e| e.to_string())?;
    let ids = stmt
        .query_map([space], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, Option<String>>(1)?))
        })
        .and_then(|rows| rows.collect::<rusqlite::Result<Vec<_>>>())
        .map_err(|e| e.to_string())?;
    if ids.is_empty() {
        return Ok(());
    }
    let events = load_events(conn, space, None)?;
    let history = StudyHistory::new(&events, now_shanghai());
    let first = history.first_reviews();
    let now = now_iso_shanghai();
    for (id, exam) in ids {
        let mut state = load_question_state_on_conn(conn, &id, &now)?;
        if !reschedule_first(&mut state, first.get(id.as_str()).copied(), exam.as_deref()) {
            continue;
        }
        conn.execute(
            "UPDATE qb_question_states SET srs_stage=?1, srs_interval_minutes=?2, srs_due_at=?3
             WHERE owner_space_id=?4 AND question_id=?5 AND attempts_count=1",
            params![
                state.srs_stage,
                state.srs_interval_minutes,
                state.srs_due_at,
                space,
                id
            ],
        )
        .map_err(|e| format!("迁移首轮题目复习日期失败：{e}"))?;
        // 已答槽位用快照判断能否纠偏和撤销，跟随排期更新，保留原作答内容。
        conn.execute(
            "UPDATE qb_practice_slots SET applied_state_json=json_set(applied_state_json,
             '$.srsStage',?1,'$.srsIntervalMinutes',?2,'$.srsDueAt',?3)
             WHERE question_id=?4 AND json_valid(applied_state_json)
               AND json_extract(applied_state_json,'$.lastAnsweredAt')=?5
               AND json_extract(applied_state_json,'$.attemptsCount')=1",
            params![
                state.srs_stage,
                state.srs_interval_minutes,
                state.srs_due_at,
                id,
                state.last_answered_at
            ],
        )
        .map_err(|e| format!("迁移练习断点失败：{e}"))?;
    }
    Ok(())
}

/// 一次性数据迁移，按空间隔离。标记保存在不进入备份的本机内部偏好中。
pub(crate) fn migrate_local_spaces(conn: &Connection) -> Result<(), String> {
    let mut stmt = conn
        .prepare(
            "SELECT DISTINCT s.owner_space_id FROM qb_question_states s
         WHERE s.attempts_count=1 AND NOT EXISTS (
             SELECT 1 FROM app_preferences p WHERE p.owner_space_id=s.owner_space_id
               AND p.pref_key='cloud.local.qb_first_review_v2')",
        )
        .map_err(|e| e.to_string())?;
    let spaces = stmt
        .query_map([], |row| row.get::<_, String>(0))
        .and_then(|rows| rows.collect::<rusqlite::Result<Vec<_>>>())
        .map_err(|e| e.to_string())?;
    for space in spaces {
        migrate_first_reviews(conn, &space)?;
        conn.execute(
            "INSERT OR IGNORE INTO app_preferences(owner_space_id,pref_key,value_json,updated_at)
            VALUES (?1,'cloud.local.qb_first_review_v2','true',?2)",
            params![space, now_iso_shanghai()],
        )
        .map_err(|e| e.to_string())?;
    }
    Ok(())
}
