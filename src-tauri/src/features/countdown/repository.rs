use crate::features::countdown::models::{
    CountdownCategory, CountdownExamCandidate, CountdownItem, CountdownRepeatRule,
};
use crate::shared::db::{active_owner_space_id, Database};
use crate::shared::time::now_iso_shanghai;
use rusqlite::{params, Connection, OptionalExtension, Row};
use std::collections::HashSet;

fn row_to_countdown_item(row: &Row<'_>) -> rusqlite::Result<CountdownItem> {
    let category_raw: String = row.get(3)?;
    let repeat_raw: String = row.get(4)?;
    let include_start_day: i64 = row.get(6)?;
    let is_pinned: i64 = row.get(7)?;
    Ok(CountdownItem {
        id: row.get(0)?,
        title: row.get(1)?,
        target_date: row.get(2)?,
        category: CountdownCategory::from_db_str(&category_raw),
        repeat_rule: CountdownRepeatRule::from_db_str(&repeat_raw),
        start_date: row.get(5)?,
        include_start_day: include_start_day != 0,
        is_pinned: is_pinned != 0,
        note: row.get(8)?,
        source_exam_ref: row.get(9)?,
        created_at: row.get(10)?,
        updated_at: row.get(11)?,
    })
}

pub fn list_items_on_conn(conn: &Connection) -> Result<Vec<CountdownItem>, String> {
    let space = active_owner_space_id(conn)?;
    let mut stmt = conn
        .prepare_cached(
            "SELECT id, title, target_date, category, repeat_rule, start_date,
                    include_start_day, is_pinned, note, source_exam_ref,
                    created_at, updated_at
             FROM countdown_items
             WHERE owner_space_id = ?1 AND deleted_at IS NULL
             ORDER BY is_pinned DESC, target_date ASC, updated_at DESC, id ASC",
        )
        .map_err(|e| format!("准备查询倒计时列表语句失败：{}", e))?;

    let rows = stmt
        .query_map([&space], row_to_countdown_item)
        .map_err(|e| format!("查询倒计时列表失败：{}", e))?;

    let mut items = Vec::new();
    for row in rows {
        items.push(row.map_err(|e| format!("解析倒计时记录失败：{}", e))?);
    }
    Ok(items)
}

pub fn get_item_on_conn(conn: &Connection, id: &str) -> Result<Option<CountdownItem>, String> {
    let space = active_owner_space_id(conn)?;
    conn.query_row(
        "SELECT id, title, target_date, category, repeat_rule, start_date,
                include_start_day, is_pinned, note, source_exam_ref,
                created_at, updated_at
         FROM countdown_items
         WHERE id = ?1 AND owner_space_id = ?2 AND deleted_at IS NULL",
        params![id, &space],
        row_to_countdown_item,
    )
    .optional()
    .map_err(|e| format!("读取倒计时记录失败：{}", e))
}

pub async fn list_items(db: &Database) -> Result<Vec<CountdownItem>, String> {
    db.read(list_items_on_conn).await
}

pub async fn upsert_item(db: &Database, item: CountdownItem) -> Result<CountdownItem, String> {
    db.write_tx(move |tx| {
        let space = active_owner_space_id(tx)?;
        if item.is_pinned {
            tx.execute(
                "UPDATE countdown_items SET is_pinned = 0
                 WHERE owner_space_id = ?1 AND is_pinned != 0 AND id != ?2 AND deleted_at IS NULL",
                params![&space, &item.id],
            )
            .map_err(|e| format!("重置旧置顶倒计时失败：{}", e))?;
        }

        let existing_created_at: Option<String> = tx
            .query_row(
                "SELECT created_at FROM countdown_items WHERE id = ?1 AND owner_space_id = ?2",
                params![&item.id, &space],
                |row| row.get(0),
            )
            .optional()
            .map_err(|e| format!("检查倒计时记录失败：{}", e))?;

        let created_at = existing_created_at.unwrap_or_else(|| item.created_at.clone());

        tx.execute(
            "INSERT INTO countdown_items (
                 id, owner_space_id, title, target_date, category, repeat_rule, start_date,
                 include_start_day, is_pinned, note, source_exam_ref,
                 created_at, updated_at, revision, deleted_at
             )
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, 1, NULL)
             ON CONFLICT(id) DO UPDATE SET
                 title = excluded.title,
                 target_date = excluded.target_date,
                 category = excluded.category,
                 repeat_rule = excluded.repeat_rule,
                 start_date = excluded.start_date,
                 include_start_day = excluded.include_start_day,
                 is_pinned = excluded.is_pinned,
                 note = excluded.note,
                 source_exam_ref = excluded.source_exam_ref,
                 updated_at = excluded.updated_at,
                 revision = countdown_items.revision + 1,
                 deleted_at = NULL",
            params![
                item.id,
                &space,
                item.title,
                item.target_date,
                item.category.as_str(),
                item.repeat_rule.as_str(),
                item.start_date,
                if item.include_start_day { 1i64 } else { 0i64 },
                if item.is_pinned { 1i64 } else { 0i64 },
                item.note,
                item.source_exam_ref,
                created_at,
                item.updated_at,
            ],
        )
        .map_err(|e| format!("保存倒计时记录失败：{}", e))?;

        get_item_on_conn(tx, &item.id)?
            .ok_or_else(|| "保存后未能读取到倒计时记录".to_string())
    })
    .await
}

pub async fn toggle_pin(
    db: &Database,
    id: String,
    is_pinned: bool,
    updated_at: String,
) -> Result<Option<CountdownItem>, String> {
    db.write_tx(move |tx| {
        let space = active_owner_space_id(tx)?;
        let Some(_) = get_item_on_conn(tx, &id)? else {
            return Ok(None);
        };
        if is_pinned {
            tx.execute(
                "UPDATE countdown_items SET is_pinned = 0
                 WHERE owner_space_id = ?1 AND is_pinned != 0 AND id != ?2 AND deleted_at IS NULL",
                params![&space, &id],
            )
            .map_err(|e| format!("重置其他置顶倒计时失败：{}", e))?;
        }
        tx.execute(
            "UPDATE countdown_items
             SET is_pinned = ?1, updated_at = ?2, revision = revision + 1
             WHERE id = ?3 AND owner_space_id = ?4",
            params![if is_pinned { 1i64 } else { 0i64 }, updated_at, &id, &space],
        )
        .map_err(|e| format!("更新倒计时置顶状态失败：{}", e))?;

        get_item_on_conn(tx, &id)
    })
    .await
}

pub async fn delete_item(db: &Database, id: String) -> Result<bool, String> {
    let now = now_iso_shanghai();
    db.write_tx(move |tx| {
        let space = active_owner_space_id(tx)?;
        let affected = tx
            .execute(
                "UPDATE countdown_items
                 SET deleted_at = ?1, updated_at = ?1, revision = revision + 1
                 WHERE id = ?2 AND owner_space_id = ?3 AND deleted_at IS NULL",
                params![&now, &id, &space],
            )
            .map_err(|e| format!("删除倒计时记录失败：{}", e))?;
        Ok(affected > 0)
    })
    .await
}

/// 读取当前数据空间下尚未结束的考试安排（兼容本机同步与云端副本），供添加倒计时弹窗快捷导入。
pub async fn list_upcoming_exam_candidates(
    db: &Database,
) -> Result<Vec<CountdownExamCandidate>, String> {
    let now_iso = now_iso_shanghai();
    db.read(move |conn| {
        let space = active_owner_space_id(conn)?;
        let mut stmt = conn
            .prepare(
                "SELECT e.academic_year, e.term_code, e.exam_type_id, e.exam_id,
                        e.course_name, e.exam_name, substr(e.starts_at, 1, 10),
                        e.starts_at, e.location, e.campus
                 FROM exam_items e
                 JOIN exam_terms s USING (owner_space_id, academic_year, term_code, exam_type_id)
                 WHERE s.owner_space_id = ?1 AND e.ends_at > ?2
                 ORDER BY e.starts_at ASC, length(e.exam_type_id) ASC, e.exam_id ASC",
            )
            .map_err(|e| format!("查询考试候选失败：{}", e))?;

        let rows = stmt
            .query_map(params![&space, now_iso], |row| {
                let ay: String = row.get(0)?;
                let tc: String = row.get(1)?;
                let et: String = row.get(2)?;
                let eid: String = row.get(3)?;
                let course_name: String = row.get(4)?;
                let exam_name: String = row.get(5)?;
                let exam_date: String = row.get(6)?;
                let starts_at: String = row.get(7)?;
                let location: Option<String> = row.get(8)?;
                let campus: Option<String> = row.get(9)?;
                let full_location = match (campus, location) {
                    (Some(c), Some(l)) if !c.trim().is_empty() && !l.trim().is_empty() => {
                        Some(format!("{} {}", c.trim(), l.trim()))
                    }
                    (_, Some(l)) if !l.trim().is_empty() => Some(l.trim().to_string()),
                    (Some(c), _) if !c.trim().is_empty() => Some(c.trim().to_string()),
                    _ => None,
                };
                Ok(CountdownExamCandidate {
                    ref_key: format!("{}|{}|{}|{}", ay, tc, et, eid),
                    course_name,
                    exam_name,
                    exam_date,
                    starts_at,
                    location: full_location,
                })
            })
            .map_err(|e| format!("读取考试候选失败：{}", e))?;

        let mut seen = HashSet::new();
        let mut results = Vec::new();
        for row in rows {
            let candidate = row.map_err(|e| format!("解析考试候选失败：{}", e))?;
            if candidate.exam_date.len() != 10 {
                continue;
            }
            let dedup_key = format!(
                "{}|{}|{}",
                candidate.course_name.trim(),
                candidate.exam_date,
                candidate.exam_name.trim()
            );
            if seen.insert(dedup_key) {
                results.push(candidate);
            }
        }
        Ok(results)
    })
    .await
}
