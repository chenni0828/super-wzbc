use super::*;
use crate::shared::db::{active_owner_space_id, portal_account_key};
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashSet};

type Rows = Vec<Value>;

fn rows(courses: Vec<CourseItem>, practice: Vec<UnscheduledCourseItem>) -> Rows {
    courses
        .into_iter()
        .map(|c| json!(c))
        .chain(practice.into_iter().map(|c| json!(c)))
        .collect()
}

fn identity(c: &Value) -> String {
    if c.get("weekday").is_none() {
        return format!("practice:{}", c["name"]);
    }
    let prefix = c["id"]
        .as_str()
        .unwrap_or("")
        .rsplitn(4, ':')
        .last()
        .unwrap_or("");
    if prefix == "unknown:unknown" || prefix.is_empty() {
        format!("name:{}", c["name"])
    } else {
        format!("class:{prefix}")
    }
}

fn normalized(c: &Value) -> Value {
    let mut v = c.clone();
    v["id"] = Value::Null;
    if let Some(w) = v["weeks"].as_array_mut() {
        w.sort_by_key(|x| x.as_u64());
        w.dedup();
        if !w.is_empty()
            && v["weeksText"]
                .as_str()
                .unwrap_or("")
                .split([',', '，', '、', ';', '；'])
                .all(|part| !super::super::parser::parse_zcd_weeks(part).is_empty())
        {
            v["weeksText"] = Value::Null;
        }
    }
    v
}

#[derive(Default)]
struct Comparison {
    added: Rows,
    changes: Vec<(Rows, Rows)>,
    missing: bool,
}

fn compare(old: Rows, new: Rows) -> Comparison {
    let mut groups: BTreeMap<String, (Rows, Rows)> = BTreeMap::new();
    for row in old {
        groups.entry(identity(&row)).or_default().0.push(row)
    }
    for row in new {
        groups.entry(identity(&row)).or_default().1.push(row)
    }
    let mut result = Comparison::default();
    for (_, (mut before, mut after)) in groups {
        after.retain(|row| {
            if let Some(i) = before
                .iter()
                .position(|c| normalized(c) == normalized(row))
            {
                before.remove(i);
                false
            } else {
                true
            }
        });
        if before.is_empty() {
            result.added.extend(after)
        } else if after.is_empty() {
            result.missing = true
        } else {
            after.sort_by_key(|v| normalized(v).to_string());
            result.changes.push((before, after))
        }
    }
    result
}

fn sql(e: rusqlite::Error) -> String {
    e.to_string()
}

fn save(
    tx: &Transaction,
    space: &str,
    y: &str,
    t: &str,
    row: Value,
    pos: i64,
) -> Result<(), String> {
    if row.get("weekday").is_some() {
        let c: CourseItem = serde_json::from_value(row).map_err(|e| e.to_string())?;
        upsert_course_row_on_tx(tx, space, y, t, COURSE_SOURCE_JWXT, "live", &c, pos)
    } else {
        let c: UnscheduledCourseItem = serde_json::from_value(row).map_err(|e| e.to_string())?;
        tx.execute(
            "INSERT OR REPLACE INTO schedule_unscheduled_courses(
                 owner_space_id, academic_year, term_code, origin, course_id,
                 name, teacher, weeks_text, credits, campus, category, description, sort_order
             ) VALUES(?1,?2,?3,'live',?4,?5,?6,?7,?8,?9,?10,?11,?12)",
            params![
                space,
                y,
                t,
                c.id,
                c.name,
                c.teacher,
                c.weeks_text,
                c.credits,
                c.campus,
                c.category,
                c.description,
                pos
            ],
        )
        .map_err(sql)?;
        Ok(())
    }
}

fn existing(tx: &Transaction, space: &str, y: &str, t: &str) -> Result<Rows, String> {
    Ok(rows(
        load_courses_by_source(tx, space, COURSE_SOURCE_JWXT, y, t)?,
        load_unscheduled_courses(tx, space, y, t)?,
    ))
}

fn append(
    tx: &Transaction,
    space: &str,
    y: &str,
    t: &str,
    old: &Rows,
    items: Rows,
) -> Result<(), String> {
    let mut ids: HashSet<String> = old
        .iter()
        .filter_map(|v| v["id"].as_str().map(String::from))
        .collect();
    for mut row in items {
        let mut id = row["id"].as_str().ok_or("课程缺少编号")?.to_owned();
        while !ids.insert(id.clone()) {
            id.push('~')
        }
        row["id"] = json!(id);
        save(tx, space, y, t, row, ids.len() as i64)?;
    }
    Ok(())
}

pub fn attempt(tx: &Transaction, y: &str, t: &str, state: &str) -> Result<(), String> {
    let space = active_owner_space_id(tx)?;
    tx.execute(
        "INSERT OR REPLACE INTO schedule_attempts(owner_space_id, academic_year, term_code, state, attempted_at)
         VALUES(?1, ?2, ?3, ?4, ?5)",
        params![space, y, t, state, now_iso_shanghai()],
    )
    .map_err(sql)?;
    Ok(())
}

pub fn merge_term(
    tx: &Transaction,
    account: &str,
    y: &str,
    t: &str,
    p: super::super::parser::ParsedJwxtSchedule,
) -> Result<usize, String> {
    if portal_account_key(tx)?.as_deref() != Some(account) {
        return Err("账号已切换".into());
    }
    let student: String = tx
        .query_row(
            "SELECT account_identifier FROM accounts WHERE provider_id='portal'",
            [],
            |r| r.get(0),
        )
        .map_err(sql)?;
    if p.profile.student_id.as_deref() != Some(student.trim())
        || p.profile.academic_year.as_deref() != Some(y)
        || p.profile.term_code.as_deref() != Some(t)
    {
        return Err("课表账号或学期不匹配".into());
    }
    let space = active_owner_space_id(tx)?;
    let new = rows(p.courses, p.unscheduled_courses);
    let empty = new.is_empty();
    // 身份、学期和内容均已确认后才在同一事务内替换该学期的云端副本。
    // 保留学期时间轴、自建课以及此次查询没有返回的另一类课程。
    for (table, present) in [
        ("schedule_courses", new.iter().any(|c| c.get("weekday").is_some())),
        ("schedule_unscheduled_courses", new.iter().any(|c| c.get("weekday").is_none())),
    ] {
        if present {
            tx.execute(
                &format!("DELETE FROM {table} WHERE owner_space_id=?1 AND academic_year=?2
                          AND term_code=?3 AND origin='cloud_replica'"),
                params![&space, y, t],
            )
            .map_err(sql)?;
        }
    }
    let old = existing(tx, &space, y, t)?;
    if empty && !old.is_empty() {
        attempt(tx, y, t, "kept")?;
        return Ok(0);
    }
    let diff = compare(old.clone(), new);
    let count = diff.added.len();
    append(tx, &space, y, t, &old, diff.added)?;

    let mut active = HashSet::new();
    for (before, after) in diff.changes {
        let a = json!(before).to_string();
        let b = json!(after).to_string();
        let prior = tx
            .prepare(
                "SELECT id, proposed FROM schedule_pending_diffs
                 WHERE owner_space_id=?1 AND academic_year=?2 AND term_code=?3 AND original=?4",
            )
            .map_err(sql)?
            .query_map(params![&space, y, t, &a], |r| {
                Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?))
            })
            .map_err(sql)?
            .collect::<Result<Vec<_>, _>>()
            .map_err(sql)?;
        let same = prior.into_iter().find(|(_, v)| {
            serde_json::from_str::<Rows>(v)
                .is_ok_and(|x| x.iter().map(normalized).eq(after.iter().map(normalized)))
        });
        let id = if let Some((id, _)) = same {
            id
        } else {
            tx.execute(
                "INSERT INTO schedule_pending_diffs(owner_space_id, academic_year, term_code, original, proposed)
                 VALUES(?1, ?2, ?3, ?4, ?5)",
                params![&space, y, t, a, b],
            )
            .map_err(sql)?;
            tx.last_insert_rowid()
        };
        active.insert(id);
    }

    let ids = tx
        .prepare(
            "SELECT id FROM schedule_pending_diffs
             WHERE owner_space_id=?1 AND academic_year=?2 AND term_code=?3",
        )
        .map_err(sql)?
        .query_map(params![&space, y, t], |r| r.get::<_, i64>(0))
        .map_err(sql)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(sql)?;
    for id in ids {
        if !active.contains(&id) {
            tx.execute("DELETE FROM schedule_pending_diffs WHERE id=?1", [id])
                .map_err(sql)?;
        }
    }

    let state = if diff.missing {
        "kept"
    } else if empty {
        "empty"
    } else {
        "ok"
    };
    attempt(tx, y, t, state)?;

    let now = now_iso_shanghai();
    tx.execute(
        "INSERT INTO schedule_terms(
             owner_space_id, academic_year, term_code, origin, semester_label,
             last_synced_at, revision, updated_at
         ) VALUES(?1, ?2, ?3, 'live', ?4, ?5, 1, ?5)
         ON CONFLICT(owner_space_id, academic_year, term_code) DO UPDATE SET
             origin = 'live',
             semester_label = excluded.semester_label,
             last_synced_at = excluded.last_synced_at,
             revision = schedule_terms.revision + 1,
             updated_at = excluded.updated_at",
        params![&space, y, t, p.semester_label, &now],
    )
    .map_err(sql)?;
    Ok(count)
}

pub fn resolve(
    tx: &Transaction,
    id: i64,
    y: &str,
    t: &str,
    pair: Option<(usize, usize)>,
) -> Result<bool, String> {
    let space = active_owner_space_id(tx)?;
    let (a, b): (String, String) = tx
        .query_row(
            "SELECT original, proposed FROM schedule_pending_diffs
             WHERE owner_space_id=?1 AND academic_year=?2 AND term_code=?3 AND id=?4 AND dismissed=0",
            params![&space, y, t, id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .map_err(|_| "差异已失效，请刷新")?;
    let Some((i, j)) = pair else {
        tx.execute("UPDATE schedule_pending_diffs SET dismissed=1 WHERE id=?1", [id])
            .map_err(sql)?;
        return Ok(false);
    };
    let mut before: Rows = serde_json::from_str(&a).map_err(|e| e.to_string())?;
    let mut after: Rows = serde_json::from_str(&b).map_err(|e| e.to_string())?;
    let old = existing(tx, &space, y, t)?;
    if i >= before.len() || j >= after.len() || before.iter().any(|v| !old.contains(v)) {
        return Err("原课表已变更，请刷新".into());
    }
    let original = before.remove(i);
    let mut row = after.remove(j);
    row["id"] = original["id"].clone();
    save(
        tx,
        &space,
        y,
        t,
        row,
        old.iter().position(|x| *x == original).unwrap() as i64,
    )?;
    tx.execute("DELETE FROM schedule_pending_diffs WHERE id=?1", [id])
        .map_err(sql)?;
    if before.is_empty() {
        append(tx, &space, y, t, &old, after)?
    } else if !after.is_empty() {
        tx.execute(
            "INSERT INTO schedule_pending_diffs(owner_space_id, academic_year, term_code, original, proposed)
             VALUES(?1, ?2, ?3, ?4, ?5)",
            params![&space, y, t, json!(before).to_string(), json!(after).to_string()],
        )
        .map_err(sql)?;
    }
    let active = active_term_on_conn(tx)?;
    Ok(active.0 == y && active.1 == t)
}

pub fn overview(conn: &Connection) -> Result<Value, String> {
    let space = active_owner_space_id(conn)?;
    let (active_year, active_term) = active_term_on_conn(conn)?;
    let mut terms = Vec::new();
    let mut term_summaries = Vec::new();
    let mut changes = Vec::new();
    let mut stmt = conn
        .prepare(
            "SELECT t.academic_year, t.term_code, a.state
             FROM schedule_terms t
             LEFT JOIN schedule_attempts a
               ON a.owner_space_id = t.owner_space_id
              AND a.academic_year = t.academic_year
              AND a.term_code = t.term_code
             WHERE t.owner_space_id = ?1
             ORDER BY t.academic_year, CAST(t.term_code AS INTEGER)",
        )
        .map_err(sql)?;
    for row in stmt
        .query_map([&space], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, Option<String>>(2)?,
            ))
        })
        .map_err(sql)?
    {
        terms.push(row.map_err(sql)?)
    }

    let mut summary_stmt = conn
        .prepare(
            "WITH all_keys AS (
                 SELECT academic_year, term_code FROM schedule_terms WHERE owner_space_id = ?1
                 UNION
                 SELECT academic_year, term_code FROM schedule_attempts WHERE owner_space_id = ?1
                 UNION
                 SELECT academic_year, term_code FROM schedule_courses WHERE owner_space_id = ?1 AND deleted_at IS NULL
                 UNION
                 SELECT academic_year, term_code FROM schedule_unscheduled_courses WHERE owner_space_id = ?1
             )
             SELECT
                 k.academic_year,
                 k.term_code,
                 t.semester_label,
                 t.last_synced_at,
                 a.state,
                 (
                     SELECT COUNT(DISTINCT c.course_id)
                     FROM schedule_courses c
                     WHERE c.owner_space_id = ?1
                       AND c.academic_year = k.academic_year
                       AND c.term_code = k.term_code
                       AND c.deleted_at IS NULL
                       AND NOT EXISTS (
                           SELECT 1 FROM schedule_hidden_courses h
                           WHERE h.owner_space_id = c.owner_space_id
                             AND h.academic_year = c.academic_year
                             AND h.term_code = c.term_code
                             AND h.course_id = c.course_id
                       )
                 ) AS course_count,
                 (
                     SELECT COUNT(*)
                     FROM schedule_unscheduled_courses u
                     WHERE u.owner_space_id = ?1
                       AND u.academic_year = k.academic_year
                       AND u.term_code = k.term_code
                       AND NOT EXISTS (
                           SELECT 1 FROM schedule_hidden_courses h
                           WHERE h.owner_space_id = u.owner_space_id
                             AND h.academic_year = u.academic_year
                             AND h.term_code = u.term_code
                             AND h.course_id = u.course_id
                       )
                       AND NOT EXISTS (
                           SELECT 1 FROM schedule_courses lc
                           WHERE lc.owner_space_id = u.owner_space_id
                             AND lc.academic_year = u.academic_year
                             AND lc.term_code = u.term_code
                             AND lc.source = 'local'
                             AND lc.course_id = u.course_id
                             AND lc.deleted_at IS NULL
                       )
                 ) AS unscheduled_count
             FROM all_keys k
             LEFT JOIN schedule_terms t
               ON t.owner_space_id = ?1
              AND t.academic_year = k.academic_year
              AND t.term_code = k.term_code
             LEFT JOIN schedule_attempts a
               ON a.owner_space_id = ?1
              AND a.academic_year = k.academic_year
              AND a.term_code = k.term_code
             ORDER BY k.academic_year, CAST(k.term_code AS INTEGER)",
        )
        .map_err(sql)?;
    for row in summary_stmt
        .query_map([&space], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, Option<String>>(2)?,
                r.get::<_, Option<String>>(3)?,
                r.get::<_, Option<String>>(4)?,
                r.get::<_, i64>(5)?,
                r.get::<_, i64>(6)?,
            ))
        })
        .map_err(sql)?
    {
        let (y, t, raw_label, last_synced_at, state, course_count, unscheduled_count) =
            row.map_err(sql)?;
        let semester_label =
            super::super::service::format_term_display(&y, &t, raw_label.as_deref());
        term_summaries.push(json!({
            "academicYear": y,
            "termCode": t,
            "semesterLabel": semester_label,
            "state": state,
            "courseCount": course_count.max(0),
            "unscheduledCount": unscheduled_count.max(0),
            "lastSyncedAt": last_synced_at,
        }));
    }

    let mut stmt = conn
        .prepare(
            "SELECT id, academic_year, term_code, original, proposed
             FROM schedule_pending_diffs
             WHERE owner_space_id = ?1 AND dismissed = 0
             ORDER BY id",
        )
        .map_err(sql)?;
    let mut cursor = stmt.query([&space]).map_err(sql)?;
    while let Some(row) = cursor.next().map_err(sql)? {
        let parse = |i: usize| -> Result<Value, String> {
            serde_json::from_str(&row.get::<_, String>(i).map_err(sql)?).map_err(|e| e.to_string())
        };
        changes.push(json!({
            "id": row.get::<_, i64>(0).map_err(sql)?,
            "year": row.get::<_, String>(1).map_err(sql)?,
            "term": row.get::<_, String>(2).map_err(sql)?,
            "before": parse(3)?,
            "after": parse(4)?,
        }));
    }
    Ok(json!({
        "activeTerm": [active_year, active_term],
        "terms": terms,
        "termSummaries": term_summaries,
        "changes": changes,
    }))
}
