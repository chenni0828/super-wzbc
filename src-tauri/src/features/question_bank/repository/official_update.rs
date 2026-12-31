use super::{active_owner_space_id, params, Connection, DraftQuestion, QuestionType};
use superwzbc_qb_core::official_update::{plan_update, InstalledQuestion, UpdatePlan};

pub fn plan_on_conn(
    conn: &Connection,
    bank_id: &str,
    incoming: &[DraftQuestion],
) -> Result<UpdatePlan, String> {
    let space = active_owner_space_id(conn)?;
    let mut stmt = conn.prepare(
        "SELECT q.id, q.order_in_bank, q.question_type, q.type_label, q.chapter, q.section,
                q.stem, q.options_json, q.answer_json, q.explanation, q.fingerprint,
                (COALESCE(q.user_note, '') <> '' OR COALESCE(s.attempts_count, 0) > 0
                 OR COALESCE(s.is_wrong, 0) <> 0 OR COALESCE(s.is_favorite, 0) <> 0
                 OR s.srs_due_at IS NOT NULL OR s.last_answered_at IS NOT NULL
                 OR q.id IN (SELECT question_id FROM qb_learning_events WHERE owner_space_id=?1 AND bank_id=?2)
                 OR q.id IN (SELECT p.question_id FROM qb_practice_slots p
                     JOIN qb_practice_sessions a ON p.session_id=a.id WHERE a.owner_space_id=?1 AND a.bank_id=?2
                     AND (p.user_answer_json IS NOT NULL OR p.result IS NOT NULL
                          OR (a.status='active' AND (a.answered_count>0 OR a.current_index>0
                              OR EXISTS (SELECT 1 FROM qb_practice_slots draft
                                  WHERE draft.session_id=a.id
                                    AND (draft.user_answer_json IS NOT NULL OR draft.result IS NOT NULL))))))
                 OR q.id IN (SELECT i.question_id FROM qb_exam_items i
                     JOIN qb_exam_sessions e ON i.exam_id=e.id WHERE e.owner_space_id=?1 AND e.bank_id=?2))
         FROM qb_questions q
         LEFT JOIN qb_question_states s ON s.question_id=q.id AND s.owner_space_id=q.owner_space_id
         WHERE q.owner_space_id=?1 AND q.bank_id=?2 AND q.deleted_at IS NULL
           AND q.fingerprint LIKE 'official:%'"
    ).map_err(|e| e.to_string())?;
    let mut rows = stmt
        .query(params![space, bank_id])
        .map_err(|e| e.to_string())?;
    let mut installed = Vec::new();
    while let Some(row) = rows.next().map_err(|e| e.to_string())? {
        let read = |i| row.get::<_, String>(i).map_err(|e| e.to_string());
        let options = row.get::<_, Option<String>>(7).map_err(|e| e.to_string())?;
        let question = DraftQuestion {
            question_type: QuestionType::from_db_str(&read(2)?).ok_or("本地题型无效")?,
            type_label: read(3)?,
            chapter: read(4)?,
            section: read(5)?,
            stem: read(6)?,
            options: serde_json::from_str(options.as_deref().unwrap_or("[]"))
                .map_err(|_| "本地题目选项无效，已取消更新")?,
            answer: serde_json::from_str(&read(8)?).map_err(|_| "本地题目答案无效，已取消更新")?,
            explanation: row.get(9).map_err(|e| e.to_string())?,
            fingerprint: read(10)?,
        };
        installed.push(InstalledQuestion {
            id: read(0)?,
            order_in_bank: row.get(1).map_err(|e| e.to_string())?,
            protected: row.get(11).map_err(|e| e.to_string())?,
            question,
        });
    }
    plan_update(bank_id, installed, incoming)
}
