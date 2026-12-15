use crate::features::exams::models::{ExamItem, ExamsListResponse};
use crate::shared::db::Database;
use rusqlite::{params, Connection, OptionalExtension, Transaction};

pub fn load_scope_on_conn(
    conn: &Connection,
    academic_year: &str,
    term_code: &str,
    exam_type_id: &str,
) -> Result<Option<ExamsListResponse>, String> {
    let scope = conn
        .query_row(
            "SELECT semester_label, last_synced_at
             FROM exam_sync_scopes
             WHERE academic_year = ?1 AND term_code = ?2 AND exam_type_id = ?3",
            params![academic_year, term_code, exam_type_id],
            |row| Ok((row.get::<_, Option<String>>(0)?, row.get::<_, Option<String>>(1)?)),
        )
        .optional()
        .map_err(|e| format!("读取考试同步作用域失败：{}", e))?;

    let Some((semester_label, last_synced_at)) = scope else {
        return Ok(None);
    };

    let mut stmt = conn
        .prepare_cached(
            "SELECT exam_id, course_name, exam_name, starts_at, ends_at,
                    location, campus, exam_method, retake_flag, course_code,
                    teaching_class, college, note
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
             last_synced_at = excluded.last_synced_at",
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
                     teaching_class, college, note, sort_order
                 )
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17)",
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
            ])
            .map_err(|e| format!("写入考试明细（{}）失败：{}", item.id, e))?;
        }
    }

    Ok(())
}

pub fn clear_all_on_tx(tx: &Transaction<'_>) -> Result<(), String> {
    tx.execute("DELETE FROM exam_items", [])
        .map_err(|e| format!("清理考试明细表失败：{}", e))?;
    tx.execute("DELETE FROM exam_sync_scopes", [])
        .map_err(|e| format!("清理考试同步作用域表失败：{}", e))?;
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
    db.write_tx(move |tx| save_scope_on_tx(tx, &academic_year, &term_code, &exam_type_id, &data))
        .await
}

pub async fn clear_all(db: &Database) -> Result<(), String> {
    db.write_tx(clear_all_on_tx).await
}
