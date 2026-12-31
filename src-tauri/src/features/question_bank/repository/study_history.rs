use super::active_owner_space_id;
use crate::features::question_bank::models::{LearningEvent, LearningEventType, PracticeResult};
use rusqlite::{params, Connection};
use superwzbc_qb_core::history::{today_counts, Time};

/// 三端只使用可按事件编号去重和撤销的同步历史。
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
                   AND (e.event_type IN ('bank_progress_reset','revoke') OR (q.id IS NOT NULL AND q.deleted_at IS NULL))",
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

/// 批量读取已有状态。缺失的正式事件不能清掉已保存的历史。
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
    let threshold = tx
        .query_row(
            "SELECT wrong_auto_resolve_streak FROM qb_banks
         WHERE id=?1 AND owner_space_id=?2 AND deleted_at IS NULL",
            params![bank_id, space],
            |r| Ok(r.get::<_, i64>(0)?.max(1) as u32),
        )
        .map_err(|e| format!("读取题库设置失败：{e}"))?;
    let events = load_events(tx, &space, None)?;
    let states = superwzbc_qb_core::history::apply_recorded_answers(
        &events, now, bank_id, threshold, pending,
    )?;
    for (id, state) in states {
        super::practice_answer::write_question_review(tx, &id, &state)?;
    }
    Ok(())
}
