use crate::features::exams::models::{ExamItem, ExamReference, ExamsListResponse};
use crate::shared::db::Database;
use chrono::DateTime;
use rusqlite::{params, Connection, OptionalExtension, Transaction};
use sha2::{Digest, Sha256};

pub fn load_scope_on_conn(
    conn: &Connection,
    academic_year: &str,
    term_code: &str,
    exam_type_id: &str,
) -> Result<Option<ExamsListResponse>, String> {
    let scope = conn
        .query_row(
            "SELECT semester_label, last_synced_at, can_match_rescheduled
             FROM exam_sync_scopes
             WHERE academic_year = ?1 AND term_code = ?2 AND exam_type_id = ?3",
            params![academic_year, term_code, exam_type_id],
            |row| {
                Ok((
                    row.get::<_, Option<String>>(0)?,
                    row.get::<_, Option<String>>(1)?,
                    row.get::<_, bool>(2)?,
                ))
            },
        )
        .optional()
        .map_err(|e| format!("读取考试同步作用域失败：{}", e))?;

    let Some((semester_label, last_synced_at, can_match_rescheduled)) = scope else {
        return Ok(None);
    };

    let mut stmt = conn
        .prepare_cached(
            "SELECT exam_id, course_name, exam_name, starts_at, ends_at,
                    location, campus, exam_method, retake_flag, course_code,
                    teaching_class, college, note, exam_number
             FROM exam_items
             WHERE academic_year = ?1 AND term_code = ?2 AND exam_type_id = ?3
             ORDER BY sort_order ASC, starts_at ASC, exam_id ASC",
        )
        .map_err(|e| format!("准备查询考试列表语句失败：{}", e))?;

    let iter = stmt
        .query_map(params![academic_year, term_code, exam_type_id], |row| {
            Ok(ExamItem {
                id: row.get(0)?,
                course_name: row.get(1)?,
                exam_name: row.get(2)?,
                starts_at: row.get(3)?,
                ends_at: row.get(4)?,
                location: row.get(5)?,
                campus: row.get(6)?,
                exam_method: row.get(7)?,
                retake_flag: row.get(8)?,
                course_code: row.get(9)?,
                teaching_class: row.get(10)?,
                college: row.get(11)?,
                note: row.get(12)?,
                exam_number: row.get(13)?,
            })
        })
        .map_err(|e| format!("查询考试列表失败：{}", e))?;

    let mut items = Vec::new();
    for item in iter {
        items.push(item.map_err(|e| format!("解析考试记录行失败：{}", e))?);
    }

    Ok(Some(ExamsListResponse {
        semester_label,
        items,
        last_synced_at,
        can_match_rescheduled,
    }))
}

pub fn save_scope_on_tx(
    tx: &Transaction<'_>,
    academic_year: &str,
    term_code: &str,
    exam_type_id: &str,
    data: &ExamsListResponse,
) -> Result<(), String> {
    tx.execute(
        "INSERT INTO exam_sync_scopes (
             academic_year, term_code, exam_type_id, semester_label, last_synced_at
         )
         VALUES (?1, ?2, ?3, ?4, ?5)
         ON CONFLICT(academic_year, term_code, exam_type_id) DO UPDATE SET
             semester_label = excluded.semester_label,
             last_synced_at = excluded.last_synced_at,
             account_key = NULL,
             can_match_rescheduled = 0",
        params![
            academic_year,
            term_code,
            exam_type_id,
            data.semester_label,
            data.last_synced_at,
        ],
    )
    .map_err(|e| format!("保存考试同步作用域失败：{}", e))?;

    tx.execute(
        "DELETE FROM exam_items
         WHERE academic_year = ?1 AND term_code = ?2 AND exam_type_id = ?3",
        params![academic_year, term_code, exam_type_id],
    )
    .map_err(|e| format!("清理旧考试明细失败：{}", e))?;

    if !data.items.is_empty() {
        let mut stmt = tx
            .prepare_cached(
                "INSERT OR REPLACE INTO exam_items (
                     academic_year, term_code, exam_type_id, exam_id,
                     course_name, exam_name, starts_at, ends_at,
                     location, campus, exam_method, retake_flag, course_code,
                     teaching_class, college, note, sort_order, exam_number
                 )
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18)",
            )
            .map_err(|e| format!("准备写入考试明细语句失败：{}", e))?;

        for (idx, item) in data.items.iter().enumerate() {
            stmt.execute(params![
                academic_year,
                term_code,
                exam_type_id,
                item.id,
                item.course_name,
                item.exam_name,
                item.starts_at,
                item.ends_at,
                item.location,
                item.campus,
                item.exam_method,
                item.retake_flag,
                item.course_code,
                item.teaching_class,
                item.college,
                item.note,
                idx as i64,
                item.exam_number,
            ])
            .map_err(|e| format!("写入考试明细（{}）失败：{}", item.id, e))?;
        }
    }

    Ok(())
}

pub fn clear_all_on_tx(tx: &Transaction<'_>) -> Result<(), String> {
    tx.execute("UPDATE qb_bank_exam_links SET needs_review = 1", [])
        .map_err(|e| format!("更新题库考试关联状态失败：{}", e))?;
    tx.execute("DELETE FROM exam_items", [])
        .map_err(|e| format!("清理考试明细表失败：{}", e))?;
    tx.execute("DELETE FROM exam_sync_scopes", [])
        .map_err(|e| format!("清理考试同步作用域表失败：{}", e))?;
    Ok(())
}

pub fn current_exam_account_key(conn: &Connection) -> Result<Option<String>, String> {
    let identifier: Option<String> = conn
        .query_row(
            "SELECT account_identifier FROM accounts WHERE provider_id = 'portal'",
            [],
            |row| row.get::<_, Option<String>>(0),
        )
        .optional()
        .map_err(|e| format!("读取教务账号失败：{}", e))?
        .flatten();
    Ok(identifier
        .as_deref()
        .filter(|id| !id.trim().is_empty())
        .map(|id| {
            Sha256::digest(format!("superwzbc:exam-link:{}", id))
                .iter()
                .map(|byte| format!("{:02x}", byte))
                .collect()
        }))
}

pub fn bind_bank_exam_on_tx(
    tx: &Transaction<'_>,
    bank_id: &str,
    exam: &ExamReference,
    now_iso: &str,
) -> Result<(), String> {
    let account_key =
        current_exam_account_key(tx)?.ok_or_else(|| "请先登录并同步教务考试安排".to_string())?;
    let written = tx
        .execute(
            "INSERT INTO qb_bank_exam_links (
                bank_id, account_key, academic_year, term_code, exam_type_id, exam_id,
                exam_number, course_name, course_code, exam_name, teaching_class,
                retake_flag, starts_at, ends_at, confirmed_at, needs_review
             )
             SELECT ?1, s.account_key, e.academic_year, e.term_code, e.exam_type_id, e.exam_id,
                    CASE WHEN s.can_match_rescheduled = 1 AND (
                        SELECT COUNT(*) FROM exam_items same_number
                        WHERE same_number.academic_year = e.academic_year
                          AND same_number.term_code = e.term_code
                          AND same_number.exam_type_id = e.exam_type_id
                          AND same_number.exam_number = e.exam_number
                    ) = 1 THEN e.exam_number END,
                    e.course_name, e.course_code, e.exam_name, e.teaching_class,
                    e.retake_flag, e.starts_at, e.ends_at, s.last_synced_at, 0
             FROM exam_items e
             JOIN exam_sync_scopes s USING (academic_year, term_code, exam_type_id)
             WHERE e.academic_year = ?2 AND e.term_code = ?3 AND e.exam_type_id = ?4
               AND e.exam_id = ?5 AND s.account_key = ?6 AND e.starts_at > ?7
               AND s.last_synced_at IS NOT NULL
             ON CONFLICT(bank_id) DO UPDATE SET
                 account_key = excluded.account_key,
                 academic_year = excluded.academic_year,
                 term_code = excluded.term_code,
                 exam_type_id = excluded.exam_type_id,
                 exam_id = excluded.exam_id,
                 exam_number = excluded.exam_number,
                 course_name = excluded.course_name,
                 course_code = excluded.course_code,
                 exam_name = excluded.exam_name,
                 teaching_class = excluded.teaching_class,
                 retake_flag = excluded.retake_flag,
                 starts_at = excluded.starts_at,
                 ends_at = excluded.ends_at,
                 confirmed_at = excluded.confirmed_at,
                 needs_review = 0",
            params![
                bank_id,
                exam.academic_year,
                exam.term_code,
                exam.exam_type_id,
                exam.exam_id,
                account_key,
                now_iso
            ],
        )
        .map_err(|e| format!("关联教务考试失败：{}", e))?;
    if written == 0 {
        return Err("考试安排已变化，请刷新题库后重新选择".to_string());
    }
    tx.execute(
        "UPDATE qb_banks
         SET target_exam_date = (SELECT substr(starts_at, 1, 10) FROM qb_bank_exam_links WHERE bank_id = ?1)
         WHERE id = ?1",
        [bank_id],
    )
    .map_err(|e| format!("更新题库考试日失败：{}", e))?;
    Ok(())
}

struct BankLinkIdentity {
    bank_id: String,
    exam_id: String,
    exam_number: Option<String>,
    course_name: String,
    course_code: Option<String>,
    exam_name: String,
    teaching_class: Option<String>,
    retake_flag: Option<String>,
}

impl BankLinkIdentity {
    fn matches_course_and_kind(&self, exam: &ExamItem) -> bool {
        let same_course = match (&self.course_code, &exam.course_code) {
            (Some(previous), Some(current)) => previous == current,
            _ => self.course_name == exam.course_name,
        };
        same_course
            && self.exam_name == exam.exam_name
            && self.teaching_class == exam.teaching_class
            && self.retake_flag == exam.retake_flag
    }

    fn find_match<'a>(
        &self,
        exams: &'a [ExamItem],
        can_match_rescheduled: bool,
    ) -> Option<&'a ExamItem> {
        let mut exact_matches = exams.iter().filter(|exam| exam.id == self.exam_id);
        if let Some(exam) = exact_matches.next() {
            if exact_matches.next().is_some() {
                return None;
            }
            if self.matches_course_and_kind(exam)
                && (self.exam_number.is_none() || self.exam_number == exam.exam_number)
            {
                return Some(exam);
            }
        }
        if !can_match_rescheduled {
            return None;
        }
        // 教务未提供考试编号时，只跟随同学期、同课程、同教学班、同场次类型的唯一安排。
        let Some(number) = self.exam_number.as_deref() else {
            let mut candidates = exams.iter().filter(|exam| self.matches_course_and_kind(exam));
            let candidate = candidates.next()?;
            return candidates.next().is_none().then_some(candidate);
        };
        let mut same_numbers = exams
            .iter()
            .filter(|exam| exam.exam_number.as_deref() == Some(number));
        let exam = same_numbers.next()?;
        (same_numbers.next().is_none() && self.matches_course_and_kind(exam)).then_some(exam)
    }
}

fn refresh_bank_exam_links(
    tx: &Transaction<'_>,
    account_key: &str,
    academic_year: &str,
    term_code: &str,
    exam_type_id: &str,
    data: &ExamsListResponse,
) -> Result<(), String> {
    let Some(confirmed_at) = data.last_synced_at.as_deref() else {
        return Ok(());
    };
    let mut stmt = tx
        .prepare(
            "SELECT bank_id, exam_id, exam_number, course_name, course_code,
                    exam_name, teaching_class, retake_flag
             FROM qb_bank_exam_links
             WHERE account_key = ?1 AND academic_year = ?2 AND term_code = ?3 AND exam_type_id = ?4",
        )
        .map_err(|e| format!("读取题库考试关联失败：{}", e))?;
    let rows = stmt
        .query_map(
            params![account_key, academic_year, term_code, exam_type_id],
            |row| {
                Ok(BankLinkIdentity {
                    bank_id: row.get(0)?,
                    exam_id: row.get(1)?,
                    exam_number: row.get(2)?,
                    course_name: row.get(3)?,
                    course_code: row.get(4)?,
                    exam_name: row.get(5)?,
                    teaching_class: row.get(6)?,
                    retake_flag: row.get(7)?,
                })
            },
        )
        .map_err(|e| format!("读取题库考试关联失败：{}", e))?;
    for row in rows {
        let link = row.map_err(|e| format!("读取题库考试关联失败：{}", e))?;
        let Some(exam) = link.find_match(&data.items, data.can_match_rescheduled) else {
            tx.execute(
                "UPDATE qb_bank_exam_links SET needs_review = 1 WHERE bank_id = ?1",
                [&link.bank_id],
            )
            .map_err(|e| format!("更新题库考试关联状态失败：{}", e))?;
            continue;
        };
        let date = DateTime::parse_from_rfc3339(&exam.starts_at)
            .map_err(|e| format!("解析关联考试时间失败：{}", e))?
            .date_naive()
            .to_string();
        let verified_number = if data.can_match_rescheduled {
            exam.exam_number.as_deref().filter(|number| {
                data.items
                    .iter()
                    .filter(|item| item.exam_number.as_deref() == Some(*number))
                    .count()
                    == 1
            })
        } else {
            link.exam_number.as_deref()
        };
        tx.execute(
            "UPDATE qb_bank_exam_links
             SET exam_id = ?1, exam_number = ?2, course_name = ?3, course_code = ?4,
                 starts_at = ?5, ends_at = ?6, confirmed_at = ?7, needs_review = 0
             WHERE bank_id = ?8",
            params![
                exam.id,
                verified_number,
                exam.course_name,
                exam.course_code,
                exam.starts_at,
                exam.ends_at,
                confirmed_at,
                link.bank_id,
            ],
        )
        .map_err(|e| format!("刷新题库考试关联失败：{}", e))?;
        tx.execute(
            "UPDATE qb_banks SET target_exam_date = ?1 WHERE id = ?2",
            params![date, link.bank_id],
        )
        .map_err(|e| format!("刷新题库考试日失败：{}", e))?;
    }
    Ok(())
}

pub async fn load_scope(
    db: &Database,
    academic_year: String,
    term_code: String,
    exam_type_id: String,
) -> Result<Option<ExamsListResponse>, String> {
    db.read(move |conn| load_scope_on_conn(conn, &academic_year, &term_code, &exam_type_id))
        .await
}

pub async fn save_scope(
    db: &Database,
    academic_year: String,
    term_code: String,
    exam_type_id: String,
    data: ExamsListResponse,
) -> Result<(), String> {
    db.write_tx(move |tx| {
        save_scope_on_tx(tx, &academic_year, &term_code, &exam_type_id, &data)?;
        if let Some(account_key) = current_exam_account_key(tx)? {
            tx.execute(
                "UPDATE exam_sync_scopes SET account_key = ?1, can_match_rescheduled = ?2
                 WHERE academic_year = ?3 AND term_code = ?4 AND exam_type_id = ?5",
                params![
                    account_key,
                    data.can_match_rescheduled,
                    academic_year,
                    term_code,
                    exam_type_id
                ],
            )
            .map_err(|e| format!("记录考试同步账号失败：{}", e))?;
            refresh_bank_exam_links(
                tx,
                &account_key,
                &academic_year,
                &term_code,
                &exam_type_id,
                &data,
            )?;
        }
        Ok(())
    })
    .await
}

pub async fn clear_all(db: &Database) -> Result<(), String> {
    db.write_tx(clear_all_on_tx).await
}
