use super::{
    append_learning_event_on_tx, ensure_question_state_row, global_recall_calibration,
    load_practice_slots, load_question_by_id_on_conn, load_question_state_on_conn,
    map_practice_slot, PRACTICE_SLOT_FIELDS,
};
use crate::features::question_bank::models::{
    MarkPracticeUnknownInput, PracticeMode, PracticeMutationResult, PracticeResult,
    PracticeSessionSlot, QuestionItem, QuestionStateView, QuestionType, RateMemoryInput,
    RateMemoryResult, SavePracticeSlotInput, SubmitAnswerInput, SubmitAnswerResult,
    UndoPracticeAnswerInput, UserAnswer, WrongReason,
};
use crate::features::question_bank::parser::grade_objective_answer;
use crate::features::question_bank::srs::{schedule_review_with_recall, SrsSnapshot};
use crate::shared::db::{active_owner_space_id, Database};
use crate::shared::time::now_shanghai;
use chrono::{DateTime, FixedOffset};
use rusqlite::{params, OptionalExtension, Transaction};

struct StoredSlot {
    view: PracticeSessionSlot,
    mode: PracticeMode,
    prior_state: Option<QuestionStateView>,
    applied_state: Option<QuestionStateView>,
}

struct Attempt {
    result: PracticeResult,
    rating: u8,
    answer: Option<UserAnswer>,
    can_override: bool,
    enqueue_retry: bool,
}

struct RecordedReview {
    log_id: i64,
    state: QuestionStateView,
}

pub async fn save_practice_slot(
    db: &Database,
    input: SavePracticeSlotInput,
) -> Result<PracticeSessionSlot, String> {
    db.write_tx(move |tx| {
        let mut slot = active_slot(tx, &input.session_id, &input.slot_id)?.view;
        if slot.result.is_some() {
            return Ok(slot);
        }
        if let Some(answer) = input.user_answer {
            slot.user_answer = answer;
        }
        if let Some(revealed) = input.revealed {
            slot.revealed = revealed;
        }
        tx.execute(
            "UPDATE qb_practice_slots SET user_answer_json = ?1, revealed = ?2
             WHERE session_id = ?3 AND slot_id = ?4",
            params![
                json_answer(slot.user_answer.as_ref())?,
                slot.revealed,
                input.session_id,
                slot.id
            ],
        )
        .map_err(|err| format!("保存练习草稿失败：{err}"))?;
        tx.execute(
            "UPDATE qb_practice_sessions SET updated_at = ?1 WHERE id = ?2",
            params![review_timestamp(now_shanghai()), input.session_id],
        )
        .map_err(|err| format!("更新练习保存时间失败：{err}"))?;
        Ok(slot)
    })
    .await
}

pub async fn submit_answer(
    db: &Database,
    input: SubmitAnswerInput,
) -> Result<SubmitAnswerResult, String> {
    db.write_tx(move |tx| {
        let now = now_shanghai();
        let now_iso = review_timestamp(now);
        let session_id = &input.session_id;
        let slot = session_question_slot(
            tx,
            session_id,
            &input.slot_id,
            &input.question_id,
            input.source_mode,
        )?;
        let question = load_question(tx, &input.question_id, &now_iso)?;
        let is_correct =
            grade_objective_answer(question.question_type, &question.answer, &input.user_answer)
                .ok_or_else(|| "作答与题型不匹配".to_string())?;
        let can_override_correct = question.question_type == QuestionType::FillBlank && !is_correct;
        let attempt = Attempt {
            result: if is_correct {
                PracticeResult::Correct
            } else {
                PracticeResult::Wrong
            },
            rating: if is_correct { 3 } else { 1 },
            answer: Some(input.user_answer),
            can_override: can_override_correct,
            enqueue_retry: input.enqueue_retry.unwrap_or(false),
        };
        let review = record_attempt(
            tx,
            (session_id, &slot),
            &question,
            input.source_mode,
            attempt,
            None,
            now,
        )?;
        Ok(SubmitAnswerResult {
            question_id: question.id,
            is_correct,
            can_override_correct,
            expected_answer: question.answer,
            explanation: question.explanation,
            state: review.state,
            review_log_id: review.log_id,
            slots: load_practice_slots(tx, session_id)?,
        })
    })
    .await
}

pub async fn mark_practice_unknown(
    db: &Database,
    input: MarkPracticeUnknownInput,
) -> Result<PracticeMutationResult, String> {
    db.write_tx(move |tx| {
        let now = now_shanghai();
        let slot = active_slot(tx, &input.session_id, &input.slot_id)?;
        let question = load_question(tx, &slot.view.question_id, &review_timestamp(now))?;
        let attempt = Attempt {
            result: PracticeResult::Unknown,
            rating: 1,
            answer: None,
            can_override: false,
            enqueue_retry: input.enqueue_retry.unwrap_or(false),
        };
        let review = record_attempt(
            tx,
            (&input.session_id, &slot),
            &question,
            slot.mode,
            attempt,
            input.replace_log_id,
            now,
        )?;
        Ok(PracticeMutationResult {
            slots: load_practice_slots(tx, &input.session_id)?,
            state: review.state,
        })
    })
    .await
}

pub async fn rate_memory(
    db: &Database,
    input: RateMemoryInput,
) -> Result<RateMemoryResult, String> {
    db.write_tx(move |tx| {
        let now = now_shanghai();
        let session_id = &input.session_id;
        let slot = session_question_slot(
            tx,
            session_id,
            &input.slot_id,
            &input.question_id,
            input.source_mode,
        )?;
        let question = load_question(tx, &input.question_id, &review_timestamp(now))?;
        let previous = &slot.view;
        let previous_result = previous.result;
        let rating = input.rating.clamp(1, 3);
        let subjective =
            !question.question_type.is_objective() || input.source_mode == PracticeMode::Memorize;
        let override_correct = input.override_as_correct.unwrap_or(false);
        if override_correct && !previous.can_override_correct {
            return Err("这道题当前无法进行判分纠偏".to_string());
        }
        if !subjective && previous_result.is_none() {
            return Err("请先提交这道题的答案".to_string());
        }
        if previous_result == Some(PracticeResult::Unknown) {
            return Err("请先撤销「不会」再调整这题的作答".to_string());
        }
        let result = if override_correct {
            PracticeResult::Correct
        } else if subjective {
            match rating {
                1 => PracticeResult::Wrong,
                2 => PracticeResult::Partial,
                _ => PracticeResult::Correct,
            }
        } else {
            previous_result.unwrap_or(PracticeResult::Partial)
        };
        let attempt = Attempt {
            result,
            rating,
            answer: previous.user_answer.clone(),
            can_override: !override_correct && previous.can_override_correct,
            enqueue_retry: input.enqueue_retry.unwrap_or(false),
        };
        let review = record_attempt(
            tx,
            (session_id, &slot),
            &question,
            input.source_mode,
            attempt,
            input.replace_log_id,
            now,
        )?;
        Ok(RateMemoryResult {
            question_id: question.id,
            rating,
            state: review.state,
            review_log_id: review.log_id,
            slots: load_practice_slots(tx, session_id)?,
        })
    })
    .await
}

pub async fn undo_practice_answer(
    db: &Database,
    input: UndoPracticeAnswerInput,
) -> Result<PracticeMutationResult, String> {
    db.write_tx(move |tx| {
        let now_iso = review_timestamp(now_shanghai());
        let slot = active_slot(tx, &input.session_id, &input.slot_id)?;
        let log_id = input.expected_review_log_id;
        if slot.view.review_log_id != Some(log_id) {
            return Err("这道题的作答已经更新，请重新打开练习".into());
        }
        let has_retry: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM qb_practice_slots
             WHERE session_id = ?1 AND retry_of = ?2 AND result IS NOT NULL)",
            params![input.session_id, input.slot_id], |row| row.get(0),
        ).map_err(|err| format!("读取复测记录失败：{err}"))?;
        if has_retry {
            return Err("请先撤销本题的巩固复测".into());
        }
        if !slot.view.is_retry {
            let current = load_question_state_on_conn(tx, &slot.view.question_id, &now_iso)?;
            check_latest_review(tx, &slot, &current, log_id)?;
            let prior = slot.prior_state.as_ref().ok_or_else(|| "缺少撤销所需的作答记录".to_string())?;
            write_question_review(tx, &slot.view.question_id, prior)?;
        }
        let (target_event_id, bank_id): (Option<String>, String) = tx
            .query_row(
                "SELECT learning_event_id, bank_id FROM qb_review_logs
                 WHERE id = ?1 AND owner_space_id = ?2 AND question_id = ?3",
                params![log_id, active_owner_space_id(tx)?, &slot.view.question_id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .map_err(|err| format!("读取原学习事件编号失败：{err}"))?;
        if let Some(ev_id) = target_event_id.as_deref() {
            append_learning_event_on_tx(
                tx,
                &bank_id,
                &slot.view.question_id,
                "revoke",
                Some(ev_id),
                Some(slot.mode.as_db_str()),
                None,
                None,
                None,
                &now_iso,
            )?;
        }
        tx.execute("DELETE FROM qb_review_logs WHERE id = ?1", [log_id])
            .map_err(|err| format!("撤销复习记录失败：{err}"))?;
        tx.execute(
            "UPDATE qb_practice_slots SET user_answer_json = NULL, result = NULL, rated_value = NULL,
             revealed = 0, can_override = 0, review_log_id = NULL, prior_state_json = NULL, applied_state_json = NULL
             WHERE session_id = ?1 AND slot_id = ?2", params![input.session_id, input.slot_id],
        ).map_err(|err| format!("撤销练习作答失败：{err}"))?;
        remove_pending_retry(tx, &input.session_id, &slot.view.id, true)?;
        tx.execute(
            "UPDATE qb_practice_sessions SET current_slot_id = ?1, current_index =
                (SELECT COUNT(*) FROM qb_practice_slots WHERE session_id = ?2 AND position <
                  (SELECT position FROM qb_practice_slots WHERE session_id = ?2 AND slot_id = ?1))
             WHERE id = ?2",
            params![input.slot_id, input.session_id],
        ).map_err(|err| format!("返回撤销题目失败：{err}"))?;
        update_practice_counts(tx, &input.session_id, &now_iso)?;
        Ok(PracticeMutationResult {
            slots: load_practice_slots(tx, &input.session_id)?,
            state: load_question_state_on_conn(tx, &slot.view.question_id, &now_iso)?,
        })
    }).await
}

fn active_slot(
    tx: &Transaction<'_>,
    session_id: &str,
    slot_id: &str,
) -> Result<StoredSlot, String> {
    tx.query_row(
        &format!(
            "SELECT {PRACTICE_SLOT_FIELDS}, p.mode, s.prior_state_json, s.applied_state_json
         FROM qb_practice_slots s JOIN qb_practice_sessions p ON p.id = s.session_id
         JOIN qb_banks b ON b.id = p.bank_id AND b.owner_space_id = p.owner_space_id
         JOIN qb_questions q ON q.id = s.question_id AND q.owner_space_id = p.owner_space_id
         WHERE s.session_id = ?1 AND s.slot_id = ?2 AND p.status = 'active' AND p.study_day IS NOT NULL
           AND p.owner_space_id = ?3 AND b.deleted_at IS NULL AND q.deleted_at IS NULL"
        ),
        params![session_id, slot_id, active_owner_space_id(tx)?],
        |row| {
            let mode: String = row.get(9)?;
            let prior: Option<String> = row.get(10)?;
            let applied: Option<String> = row.get(11)?;
            Ok(StoredSlot {
                view: map_practice_slot(row)?,
                mode: PracticeMode::from_db_str(&mode).unwrap_or(PracticeMode::Sequential),
                prior_state: prior.and_then(|value| serde_json::from_str(&value).ok()),
                applied_state: applied.and_then(|value| serde_json::from_str(&value).ok()),
            })
        },
    )
    .optional()
    .map_err(|err| format!("读取练习题位失败：{err}"))?
    .ok_or_else(|| "这道题的练习记录已关闭或不存在".to_string())
}

fn session_question_slot(
    tx: &Transaction<'_>,
    session_id: &str,
    slot_id: &str,
    question_id: &str,
    mode: PracticeMode,
) -> Result<StoredSlot, String> {
    let slot = active_slot(tx, session_id, slot_id)?;
    if slot.view.question_id != question_id || slot.mode != mode {
        return Err("作答与当前练习不匹配".to_string());
    }
    Ok(slot)
}

fn load_question(
    tx: &Transaction<'_>,
    question_id: &str,
    now_iso: &str,
) -> Result<QuestionItem, String> {
    load_question_by_id_on_conn(tx, question_id, now_iso)?.ok_or_else(|| "题目不存在".to_string())
}

fn review_timestamp(now: DateTime<FixedOffset>) -> String {
    now.format("%Y-%m-%dT%H:%M:%S+08:00").to_string()
}

fn json_answer(answer: Option<&UserAnswer>) -> Result<Option<String>, String> {
    answer
        .map(serde_json::to_string)
        .transpose()
        .map_err(|err| format!("保存答案失败：{err}"))
}

fn review_state(state: &QuestionStateView) -> QuestionStateView {
    let mut snapshot = state.clone();
    snapshot.is_favorite = false;
    snapshot.is_due = false;
    snapshot
}

fn check_latest_review(
    tx: &Transaction<'_>,
    slot: &StoredSlot,
    current: &QuestionStateView,
    log_id: i64,
) -> Result<(), String> {
    let latest_question_log: Option<i64> = tx
        .query_row(
            "SELECT MAX(id) FROM qb_review_logs WHERE question_id = ?1 AND is_in_session_retry = 0",
            [&slot.view.question_id],
            |row| row.get(0),
        )
        .map_err(|err| format!("核对最新学习记录失败：{err}"))?;
    if latest_question_log != Some(log_id)
        || slot.applied_state.as_ref() != Some(&review_state(current))
    {
        return Err("该题的学习状态已有更新，请保留更新后的记录".to_string());
    }
    Ok(())
}

fn record_attempt(
    tx: &Transaction<'_>,
    (session_id, slot): (&str, &StoredSlot),
    question: &QuestionItem,
    mode: PracticeMode,
    attempt: Attempt,
    replace_log_id: Option<i64>,
    now: DateTime<FixedOffset>,
) -> Result<RecordedReview, String> {
    let now_iso = review_timestamp(now);
    let previous_log = slot.view.review_log_id;
    if previous_log != replace_log_id {
        return Err("该题的作答已有更新，请返回练习后重试".to_string());
    }
    let is_retry = slot.view.is_retry;
    let mut review_at = now;
    ensure_question_state_row(tx, &question.id, &question.bank_id)?;
    let current = load_question_state_on_conn(tx, &question.id, &now_iso)?;
    let previous = if let Some(log_id) = previous_log {
        let at: String = tx
            .query_row(
                "SELECT answered_at FROM qb_review_logs WHERE id = ?1",
                [log_id],
                |row| row.get(0),
            )
            .map_err(|err| format!("读取原作答时间失败：{err}"))?;
        review_at = DateTime::parse_from_rfc3339(&at).unwrap_or(now);
        if !is_retry {
            check_latest_review(tx, slot, &current, log_id)?;
        }
        slot.prior_state
            .clone()
            .ok_or_else(|| "缺少调整所需的作答记录".to_string())?
    } else {
        review_state(&current)
    };

    let log_id = write_review_log(
        tx,
        question,
        mode,
        &attempt,
        is_retry,
        previous_log,
        &now_iso,
    )?;
    if !is_retry {
        schedule_attempt(tx, question, mode, &previous, &attempt, review_at)?;
    }
    let state = load_question_state_on_conn(tx, &question.id, &now_iso)?;
    let prior_json =
        serde_json::to_string(&previous).map_err(|err| format!("保存撤销信息失败：{err}"))?;
    let applied_json = serde_json::to_string(&review_state(&state))
        .map_err(|err| format!("保存撤销信息失败：{err}"))?;
    tx.execute(
            "UPDATE qb_practice_slots SET user_answer_json = ?1, result = ?2, rated_value = ?3,
             can_override = ?4, revealed = 1, review_log_id = ?5, prior_state_json = ?6, applied_state_json = ?7
             WHERE session_id = ?8 AND slot_id = ?9",
            params![json_answer(attempt.answer.as_ref())?, attempt.result.as_db_str(), attempt.rating,
                attempt.can_override, log_id, prior_json, applied_json, session_id, slot.view.id],
        ).map_err(|err| format!("保存练习判定失败：{err}"))?;
    if !is_retry
        && matches!(
            attempt.result,
            PracticeResult::Wrong | PracticeResult::Unknown
        )
        && attempt.enqueue_retry
    {
        enqueue_practice_retry(tx, session_id, slot)?;
    } else if attempt.result == PracticeResult::Correct
        && slot.view.result == Some(PracticeResult::Wrong)
    {
        remove_pending_retry(tx, session_id, &slot.view.id, false)?;
    }
    update_practice_counts(tx, session_id, &now_iso)?;
    Ok(RecordedReview { log_id, state })
}

fn write_review_log(
    tx: &Transaction<'_>,
    question: &QuestionItem,
    mode: PracticeMode,
    attempt: &Attempt,
    is_retry: bool,
    previous_log: Option<i64>,
    now_iso: &str,
) -> Result<i64, String> {
    let space = active_owner_space_id(tx)?;
    let correct = attempt.result == PracticeResult::Correct;
    if let Some(log_id) = previous_log {
        let mut next_event_id: Option<String> = None;
        if !is_retry {
            let prev_event_id: Option<String> = tx
                .query_row(
                    "SELECT learning_event_id FROM qb_review_logs WHERE id = ?1",
                    [log_id],
                    |row| row.get(0),
                )
                .optional()
                .map_err(|err| format!("读取原学习事件编号失败：{err}"))?
                .flatten();
            if let Some(ev_id) = prev_event_id.as_deref() {
                append_learning_event_on_tx(
                    tx,
                    &question.bank_id,
                    &question.id,
                    "revoke",
                    Some(ev_id),
                    Some(mode.as_db_str()),
                    None,
                    None,
                    None,
                    now_iso,
                )?;
            }
            next_event_id = Some(append_learning_event_on_tx(
                tx,
                &question.bank_id,
                &question.id,
                "answer",
                None,
                Some(mode.as_db_str()),
                Some(attempt.rating),
                Some(attempt.result.as_db_str()),
                None,
                now_iso,
            )?);
        }
        tx.execute(
            "UPDATE qb_review_logs
             SET rating = ?1, is_correct = ?2, result = ?3,
                 learning_event_id = COALESCE(?4, learning_event_id)
             WHERE id = ?5",
            params![
                attempt.rating,
                correct,
                attempt.result.as_db_str(),
                next_event_id,
                log_id
            ],
        )
        .map_err(|err| format!("修改复习反馈失败：{err}"))?;
        return Ok(log_id);
    }
    let event_id = if !is_retry {
        Some(append_learning_event_on_tx(
            tx,
            &question.bank_id,
            &question.id,
            "answer",
            None,
            Some(mode.as_db_str()),
            Some(attempt.rating),
            Some(attempt.result.as_db_str()),
            None,
            now_iso,
        )?)
    } else {
        None
    };
    tx.execute(
        "INSERT INTO qb_review_logs (
             owner_space_id, bank_id, question_id, source_mode, rating, is_correct,
             answered_at, result, is_in_session_retry, learning_event_id
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)",
        params![
            space,
            question.bank_id,
            question.id,
            mode.as_db_str(),
            attempt.rating,
            correct,
            now_iso,
            attempt.result.as_db_str(),
            is_retry,
            event_id,
        ],
    )
    .map_err(|err| format!("保存复习反馈失败：{err}"))?;
    Ok(tx.last_insert_rowid())
}

fn schedule_attempt(
    tx: &Transaction<'_>,
    question: &QuestionItem,
    mode: PracticeMode,
    previous: &QuestionStateView,
    attempt: &Attempt,
    review_at: DateTime<FixedOffset>,
) -> Result<(), String> {
    let (date, threshold): (Option<String>, u32) = tx
        .query_row(
            "SELECT target_exam_date, wrong_auto_resolve_streak FROM qb_banks WHERE id = ?1",
            [&question.bank_id],
            |row| Ok((row.get(0)?, row.get::<_, i64>(1)?.max(1) as u32)),
        )
        .map_err(|err| format!("读取题库设置失败：{err}"))?;
    let baseline = SrsSnapshot {
        stage: previous.srs_stage,
        ease: previous.srs_ease,
        interval_minutes: previous.srs_interval_minutes,
        consecutive_correct: previous.consecutive_correct,
        is_wrong: previous.is_wrong,
    };
    let recall_scale = global_recall_calibration(tx, review_at).interval_scale;
    // 错答即使自评为记住，也要在次日复习，不能跳过巩固。
    let rating = match attempt.result {
        PracticeResult::Wrong | PracticeResult::Unknown => 1,
        _ => attempt.rating,
    };
    let outcome = schedule_review_with_recall(
        baseline,
        rating,
        threshold,
        date.as_deref(),
        review_at,
        recall_scale,
    );
    let mut next = previous.clone();
    next.attempts_count = next.attempts_count.saturating_add(1);
    next.correct_count = next
        .correct_count
        .saturating_add((attempt.result == PracticeResult::Correct) as u32);
    next.wrong_count = next
        .wrong_count
        .saturating_add((attempt.result == PracticeResult::Wrong) as u32);
    next.last_result = Some(
        if mode == PracticeMode::Memorize && attempt.result == PracticeResult::Correct {
            "memorized"
        } else {
            attempt.result.as_db_str()
        }
        .to_string(),
    );
    next.last_answered_at = Some(review_timestamp(review_at));
    next.srs_stage = outcome.next_stage;
    next.srs_ease = outcome.next_ease;
    next.srs_interval_minutes = outcome.interval_minutes;
    next.srs_due_at = Some(outcome.due_at_iso);
    (next.is_wrong, next.wrong_reason, next.consecutive_correct) = match attempt.result {
        PracticeResult::Wrong => (true, Some(WrongReason::Wrong), 0),
        PracticeResult::Unknown => (true, Some(WrongReason::Unknown), 0),
        _ if outcome.is_wrong => (
            true,
            previous.wrong_reason.or(Some(WrongReason::Wrong)),
            outcome.consecutive_correct,
        ),
        _ => (false, None, outcome.consecutive_correct),
    };
    write_question_review(tx, &question.id, &next)?;
    Ok(())
}

fn write_question_review(
    tx: &Transaction<'_>,
    question_id: &str,
    state: &QuestionStateView,
) -> Result<(), String> {
    tx.execute(
        "UPDATE qb_question_states SET attempts_count = ?1, correct_count = ?2, wrong_count = ?3,
         consecutive_correct = ?4, is_wrong = ?5, wrong_reason = ?6, last_result = ?7, last_answered_at = ?8,
         srs_stage = ?9, srs_ease = ?10, srs_interval_minutes = ?11, srs_due_at = ?12 WHERE question_id = ?13",
        params![state.attempts_count, state.correct_count, state.wrong_count, state.consecutive_correct,
            state.is_wrong, state.wrong_reason.map(WrongReason::as_db_str), state.last_result, state.last_answered_at,
            state.srs_stage, state.srs_ease, state.srs_interval_minutes, state.srs_due_at, question_id],
    ).map_err(|err| format!("保存答题学习状态失败：{err}"))?;
    Ok(())
}

fn enqueue_practice_retry(
    tx: &Transaction<'_>,
    session_id: &str,
    slot: &StoredSlot,
) -> Result<(), String> {
    let retry_id = format!("{}::retry", slot.view.question_id);
    let already_queued: bool = tx
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM qb_practice_slots WHERE session_id = ?1 AND slot_id = ?2)",
            params![session_id, retry_id],
            |row| row.get(0),
        )
        .map_err(|err| format!("查找复测安排失败：{err}"))?;
    if already_queued {
        return Ok(());
    }
    let position: i64 = tx
        .query_row(
            "SELECT COALESCE(
           (SELECT position FROM qb_practice_slots WHERE session_id = ?1 AND NOT ?3 AND position >
              (SELECT position FROM qb_practice_slots WHERE session_id = ?1 AND slot_id = ?2)
            ORDER BY position LIMIT 1 OFFSET 3),
           MAX(position) + 1, 0)
         FROM qb_practice_slots WHERE session_id = ?1",
            // 今日学习的复测放到本轮末尾，保持正式复习与新学的顺序。
            params![
                session_id,
                slot.view.id,
                slot.mode == PracticeMode::Ebbinghaus
            ],
            |row| row.get(0),
        )
        .map_err(|err| format!("计算复测位置失败：{err}"))?;
    tx.execute(
        "UPDATE qb_practice_slots SET position = position + 1 WHERE session_id = ?1 AND position >= ?2",
        params![session_id, position],
    ).map_err(|err| format!("安排复测顺序失败：{err}"))?;
    tx.execute(
        "INSERT INTO qb_practice_slots (session_id, slot_id, question_id, position, retry_of) VALUES (?1, ?2, ?3, ?4, ?5)",
        params![session_id, retry_id, slot.view.question_id, position, slot.view.id],
    ).map_err(|err| format!("保存复测安排失败：{err}"))?;
    Ok(())
}

fn remove_pending_retry(
    tx: &Transaction<'_>,
    session_id: &str,
    parent_id: &str,
    undo: bool,
) -> Result<(), String> {
    tx.execute(
        "DELETE FROM qb_practice_slots WHERE session_id = ?1 AND retry_of = ?2 AND result IS NULL
         AND (?3 OR user_answer_json IS NULL)",
        params![session_id, parent_id, undo],
    )
    .map_err(|err| format!("移除待复测题目失败：{err}"))?;
    Ok(())
}

fn update_practice_counts(
    tx: &Transaction<'_>,
    session_id: &str,
    now_iso: &str,
) -> Result<(), String> {
    tx.execute(
        "UPDATE qb_practice_sessions SET
           answered_count = (SELECT COUNT(*) FROM qb_practice_slots WHERE session_id = ?2 AND result IS NOT NULL),
           correct_count = (SELECT COUNT(*) FROM qb_practice_slots WHERE session_id = ?2 AND result = 'correct'),
           unknown_count = (SELECT COUNT(*) FROM qb_practice_slots WHERE session_id = ?2 AND result = 'unknown'),
           updated_at = ?1 WHERE id = ?2",
        params![now_iso, session_id],
    ).map_err(|err| format!("更新练习进度失败：{err}"))?;
    Ok(())
}
