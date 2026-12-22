use crate::features::schedule::models::{
    CourseItem, PeriodTimeSlot, ScheduleSettings, UnscheduledCourseItem,
};
use crate::features::schedule::service::{default_settings, ScheduleJwxtCache, ScheduleLocalEdits};
use crate::shared::db::{portal_account_key, Database};
use crate::shared::time::now_iso_shanghai;
use rusqlite::{params, Connection, OptionalExtension, Transaction};

pub const COURSE_SOURCE_JWXT: &str = "jwxt";
pub const COURSE_SOURCE_LOCAL: &str = "local";

/// 将有序周次列表编码为 64 位位掩码（bit `w-1` 表示第 `w` 周，支持 1..=62 周），便于按周位运算过滤。
pub fn weeks_to_mask(weeks: &[u8]) -> i64 {
    let mut mask: u64 = 0;
    for &w in weeks {
        if (1..=62).contains(&w) {
            mask |= 1u64 << (w - 1);
        }
    }
    mask as i64
}

fn parse_weeks_json(raw: &str) -> Vec<u8> {
    serde_json::from_str::<Vec<u8>>(raw).unwrap_or_default()
}

pub fn load_settings_on_conn(conn: &Connection) -> Result<Option<ScheduleSettings>, String> {
    let base = conn
        .query_row(
            "SELECT academic_year, term_code, semester_label, semester_start_date,
                    total_weeks, current_week_override, show_weekend, show_non_current_week,
                    morning_sections, afternoon_sections, evening_sections, week_start_day,
                    uniform_period_duration, period_duration_minutes
             FROM schedule_settings
             WHERE id = 1",
            [],
            |row| {
                let total_weeks: i64 = row.get(4)?;
                let current_week_override: Option<i64> = row.get(5)?;
                let show_weekend: i64 = row.get(6)?;
                let show_non_current_week: i64 = row.get(7)?;
                let morning_sections: i64 = row.get(8)?;
                let afternoon_sections: i64 = row.get(9)?;
                let evening_sections: i64 = row.get(10)?;
                let week_start_day: i64 = row.get(11)?;
                let uniform_period_duration: i64 = row.get(12)?;
                let period_duration_minutes: i64 = row.get(13)?;

                Ok(ScheduleSettings {
                    academic_year: row.get(0)?,
                    term_code: row.get(1)?,
                    semester_label: row.get(2)?,
                    semester_start_date: row.get(3)?,
                    total_weeks: total_weeks.clamp(1, u8::MAX as i64) as u8,
                    current_week_override: current_week_override
                        .map(|v| v.clamp(0, u8::MAX as i64) as u8),
                    show_weekend: show_weekend != 0,
                    show_non_current_week: show_non_current_week != 0,
                    morning_sections: morning_sections.clamp(0, u8::MAX as i64) as u8,
                    afternoon_sections: afternoon_sections.clamp(0, u8::MAX as i64) as u8,
                    evening_sections: evening_sections.clamp(0, u8::MAX as i64) as u8,
                    week_start_day: week_start_day.clamp(1, 7) as u8,
                    uniform_period_duration: uniform_period_duration != 0,
                    period_duration_minutes: period_duration_minutes.clamp(1, u16::MAX as i64)
                        as u16,
                    period_times: Vec::new(),
                })
            },
        )
        .optional()
        .map_err(|e| format!("读取课表设置失败：{}", e))?;

    let Some(mut settings) = base else {
        return Ok(None);
    };

    let mut stmt = conn
        .prepare_cached(
            "SELECT section, start_time, end_time
             FROM schedule_period_times
             ORDER BY section ASC",
        )
        .map_err(|e| format!("准备查询节次时间语句失败：{}", e))?;

    let iter = stmt
        .query_map([], |row| {
            let section: i64 = row.get(0)?;
            Ok(PeriodTimeSlot {
                section: section.clamp(1, u8::MAX as i64) as u8,
                start_time: row.get(1)?,
                end_time: row.get(2)?,
            })
        })
        .map_err(|e| format!("查询节次时间失败：{}", e))?;

    for slot in iter {
        settings
            .period_times
            .push(slot.map_err(|e| format!("解析节次时间行失败：{}", e))?);
    }

    apply_timeline(conn, &mut settings)?;
    Ok(Some(settings))
}

pub fn save_settings_on_tx(
    tx: &Transaction<'_>,
    settings: &ScheduleSettings,
) -> Result<(), String> {
    let now = now_iso_shanghai();
    tx.execute(
        "INSERT INTO schedule_settings (
             id, academic_year, term_code, semester_label, semester_start_date,
             total_weeks, current_week_override, show_weekend, show_non_current_week,
             morning_sections, afternoon_sections, evening_sections, week_start_day,
             uniform_period_duration, period_duration_minutes, updated_at
         )
         VALUES (1, ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15)
         ON CONFLICT(id) DO UPDATE SET
             academic_year = excluded.academic_year,
             term_code = excluded.term_code,
             semester_label = excluded.semester_label,
             semester_start_date = excluded.semester_start_date,
             total_weeks = excluded.total_weeks,
             current_week_override = excluded.current_week_override,
             show_weekend = excluded.show_weekend,
             show_non_current_week = excluded.show_non_current_week,
             morning_sections = excluded.morning_sections,
             afternoon_sections = excluded.afternoon_sections,
             evening_sections = excluded.evening_sections,
             week_start_day = excluded.week_start_day,
             uniform_period_duration = excluded.uniform_period_duration,
             period_duration_minutes = excluded.period_duration_minutes,
             updated_at = excluded.updated_at",
        params![
            settings.academic_year,
            settings.term_code,
            settings.semester_label,
            settings.semester_start_date,
            settings.total_weeks as i64,
            settings.current_week_override.map(|v| v as i64),
            if settings.show_weekend { 1i64 } else { 0i64 },
            if settings.show_non_current_week {
                1i64
            } else {
                0i64
            },
            settings.morning_sections as i64,
            settings.afternoon_sections as i64,
            settings.evening_sections as i64,
            settings.week_start_day as i64,
            if settings.uniform_period_duration {
                1i64
            } else {
                0i64
            },
            settings.period_duration_minutes as i64,
            now,
        ],
    )
    .map_err(|e| format!("保存课表设置失败：{}", e))?;

    tx.execute(
        "INSERT OR REPLACE INTO schedule_timeline VALUES (?1,?2,?3,?4)",
        params![
            local_scope(tx)?,
            settings.semester_start_date,
            settings.total_weeks,
            settings.current_week_override
        ],
    )
    .map_err(|e| e.to_string())?;
    tx.execute("DELETE FROM schedule_period_times", [])
        .map_err(|e| format!("清理旧节次时间失败：{}", e))?;

    if !settings.period_times.is_empty() {
        let mut stmt = tx
            .prepare_cached(
                "INSERT OR REPLACE INTO schedule_period_times (section, start_time, end_time)
                 VALUES (?1, ?2, ?3)",
            )
            .map_err(|e| format!("准备写入节次时间语句失败：{}", e))?;

        for slot in &settings.period_times {
            stmt.execute(params![slot.section as i64, slot.start_time, slot.end_time])
                .map_err(|e| format!("写入第 {} 节时间失败：{}", slot.section, e))?;
        }
    }

    Ok(())
}

pub fn scope_for(account: &str, y: &str, t: &str) -> String {
    serde_json::json!([account, y, t]).to_string()
}

pub fn local_scope(conn: &Connection) -> Result<String, String> {
    let account = portal_account_key(conn)?.unwrap_or_default();
    let (y, t) = super::parser::infer_term_by_date(crate::shared::time::today_shanghai());
    conn.query_row("SELECT json_array(?1,COALESCE((SELECT academic_year FROM schedule_settings),?2), COALESCE((SELECT term_code FROM schedule_settings),?3))",params![account,y,t],|r|r.get(0)).map_err(|e|e.to_string())
}

fn apply_timeline(conn: &Connection, s: &mut ScheduleSettings) -> Result<(), String> {
    let (y, t) = super::parser::infer_term_by_date(crate::shared::time::today_shanghai());
    let scope = scope_for(
        &portal_account_key(conn)?.unwrap_or_default(),
        s.academic_year.as_deref().unwrap_or(&y),
        s.term_code.as_deref().unwrap_or(&t),
    );
    let (start, total, w) = conn
        .query_row(
            "SELECT start_date,total,override_week FROM schedule_timeline WHERE scope=?1",
            [scope],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .optional()
        .map_err(|e| e.to_string())?
        .unwrap_or((None, 18, None));
    s.semester_start_date = start;
    s.total_weeks = total;
    s.current_week_override = w;
    Ok(())
}

fn load_courses_by_source(
    conn: &Connection,
    source: &str,
    scope: &str,
) -> Result<Vec<CourseItem>, String> {
    let mut stmt = conn
        .prepare_cached(
            "SELECT course_id, name, teacher, location, campus, course_code,
                    course_mark, course_mark_label, credits, course_nature, teaching_class,
                    weekday, start_section, end_section, weeks_json, weeks_text, note
             FROM schedule_courses
             WHERE source = ?1 AND scope = ?2
             ORDER BY sort_order ASC, weekday ASC, start_section ASC, course_id ASC",
        )
        .map_err(|e| format!("准备查询课程列表语句失败：{}", e))?;

    let iter = stmt
        .query_map([source, scope], |row| {
            let weekday: i64 = row.get(11)?;
            let start_section: i64 = row.get(12)?;
            let end_section: i64 = row.get(13)?;
            let weeks_json: String = row.get(14)?;
            Ok(CourseItem {
                id: row.get(0)?,
                name: row.get(1)?,
                teacher: row.get(2)?,
                location: row.get(3)?,
                campus: row.get(4)?,
                course_code: row.get(5)?,
                course_mark: row.get(6)?,
                course_mark_label: row.get(7)?,
                credits: row.get(8)?,
                course_nature: row.get(9)?,
                teaching_class: row.get(10)?,
                weekday: weekday.clamp(0, u8::MAX as i64) as u8,
                start_section: start_section.clamp(0, u8::MAX as i64) as u8,
                end_section: end_section.clamp(0, u8::MAX as i64) as u8,
                weeks: parse_weeks_json(&weeks_json),
                weeks_text: row.get(15)?,
                note: row.get(16)?,
            })
        })
        .map_err(|e| format!("查询课程列表失败：{}", e))?;

    let mut courses = Vec::new();
    for item in iter {
        courses.push(item.map_err(|e| format!("解析课程行失败：{}", e))?);
    }
    Ok(courses)
}

fn upsert_course_row_on_tx(
    tx: &Transaction<'_>,
    source: &str,
    scope: &str,
    course: &CourseItem,
    sort_order: i64,
) -> Result<(), String> {
    let weeks_json =
        serde_json::to_string(&course.weeks).map_err(|e| format!("序列化课程周次失败：{}", e))?;
    let weeks_mask = weeks_to_mask(&course.weeks);

    let mut stmt = tx
        .prepare_cached(
            "INSERT INTO schedule_courses (
                 source, course_id, name, teacher, location, campus, course_code,
                 course_mark, course_mark_label, credits, course_nature, teaching_class,
                 weekday, start_section, end_section, weeks_json, weeks_mask, weeks_text,
                 note, sort_order, scope
             )
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20, ?21)
             ON CONFLICT(scope, source, course_id) DO UPDATE SET
                 name = excluded.name,
                 teacher = excluded.teacher,
                 location = excluded.location,
                 campus = excluded.campus,
                 course_code = excluded.course_code,
                 course_mark = excluded.course_mark,
                 course_mark_label = excluded.course_mark_label,
                 credits = excluded.credits,
                 course_nature = excluded.course_nature,
                 teaching_class = excluded.teaching_class,
                 weekday = excluded.weekday,
                 start_section = excluded.start_section,
                 end_section = excluded.end_section,
                 weeks_json = excluded.weeks_json,
                 weeks_mask = excluded.weeks_mask,
                 weeks_text = excluded.weeks_text,
                 note = excluded.note,
                 sort_order = excluded.sort_order",
        )
        .map_err(|e| format!("准备保存课程语句失败：{}", e))?;

    stmt.execute(params![
        source,
        course.id,
        course.name,
        course.teacher,
        course.location,
        course.campus,
        course.course_code,
        course.course_mark,
        course.course_mark_label,
        course.credits,
        course.course_nature,
        course.teaching_class,
        course.weekday as i64,
        course.start_section as i64,
        course.end_section as i64,
        weeks_json,
        weeks_mask,
        course.weeks_text,
        course.note,
        sort_order,
        scope,
    ])
    .map_err(|e| format!("保存课程（{}）失败：{}", course.id, e))?;

    Ok(())
}

pub fn load_jwxt_cache_on_conn(
    conn: &Connection,
    scope: &str,
) -> Result<Option<ScheduleJwxtCache>, String> {
    let account = portal_account_key(conn)?.unwrap_or_default();
    let meta = conn
        .query_row(
            "SELECT academic_year, term_code, semester_label, last_synced_at
             FROM schedule_sync_meta
             WHERE account_key = ?1 AND json_array(account_key,academic_year,term_code)=?2",
            params![account, scope],
            |row| {
                Ok((
                    row.get::<_, Option<String>>(0)?,
                    row.get::<_, Option<String>>(1)?,
                    row.get::<_, Option<String>>(2)?,
                    row.get::<_, Option<String>>(3)?,
                ))
            },
        )
        .optional()
        .map_err(|e| format!("读取课表同步元信息失败：{}", e))?;

    let Some((academic_year, term_code, semester_label, last_synced_at)) = meta else {
        return Ok(None);
    };
    let courses = load_courses_by_source(conn, COURSE_SOURCE_JWXT, scope)?;
    let unscheduled_courses = load_unscheduled_courses(conn, scope)?;

    Ok(Some(ScheduleJwxtCache {
        status: None,
        academic_year,
        term_code,
        semester_label,
        courses,
        unscheduled_courses,
        last_synced_at,
    }))
}

fn load_unscheduled_courses(
    conn: &Connection,
    scope: &str,
) -> Result<Vec<UnscheduledCourseItem>, String> {
    let mut stmt = conn
        .prepare_cached(
            "SELECT course_id, name, teacher, weeks_text, credits, campus, category, description
             FROM schedule_unscheduled_courses WHERE scope=?1
             ORDER BY sort_order ASC, course_id ASC",
        )
        .map_err(|e| format!("准备查询未排课/实践课语句失败：{}", e))?;

    let iter = stmt
        .query_map([scope], |row| {
            Ok(UnscheduledCourseItem {
                id: row.get(0)?,
                name: row.get(1)?,
                teacher: row.get(2)?,
                weeks_text: row.get(3)?,
                credits: row.get(4)?,
                campus: row.get(5)?,
                category: row.get(6)?,
                description: row.get(7)?,
            })
        })
        .map_err(|e| format!("查询未排课/实践课失败：{}", e))?;

    let mut result = Vec::new();
    for item in iter {
        result.push(item.map_err(|e| format!("解析实践课行失败：{}", e))?);
    }
    Ok(result)
}

#[path = "incremental.rs"]
mod incremental;
pub use incremental::*;

/// 仅清除教务同步课表缓存，完整保留用户本地课表设置、自定义课程与隐藏标记。
pub fn clear_jwxt_cache_on_tx(tx: &Transaction<'_>) -> Result<(), String> {
    tx.execute_batch("DELETE FROM schedule_changes;DELETE FROM schedule_attempts;")
        .map_err(|e| e.to_string())?;
    tx.execute("DELETE FROM schedule_sync_meta", [])
        .map_err(|e| format!("清理课表同步元信息失败：{}", e))?;
    tx.execute(
        "DELETE FROM schedule_courses WHERE source = ?1",
        [COURSE_SOURCE_JWXT],
    )
    .map_err(|e| format!("清理教务课表缓存失败：{}", e))?;
    tx.execute("DELETE FROM schedule_unscheduled_courses", [])
        .map_err(|e| format!("清理实践课缓存失败：{}", e))?;
    Ok(())
}

pub fn load_local_edits_on_conn(
    conn: &Connection,
    scope: String,
) -> Result<ScheduleLocalEdits, String> {
    let custom_courses = load_courses_by_source(conn, COURSE_SOURCE_LOCAL, &scope)?;

    let mut stmt = conn
        .prepare_cached(
            "SELECT course_id FROM schedule_hidden_courses WHERE scope=?1 ORDER BY hidden_at ASC, course_id ASC",
        )
        .map_err(|e| format!("准备查询隐藏课程语句失败：{}", e))?;

    let iter = stmt
        .query_map([scope], |row| row.get::<_, String>(0))
        .map_err(|e| format!("查询隐藏课程失败：{}", e))?;

    let mut hidden_course_ids = Vec::new();
    for item in iter {
        hidden_course_ids.push(item.map_err(|e| format!("解析隐藏课程行失败：{}", e))?);
    }

    Ok(ScheduleLocalEdits {
        custom_courses,
        hidden_course_ids,
    })
}

fn find_course_meta_on_conn(
    conn: &Connection,
    course_id: &str,
    scope: &str,
) -> Result<
    Option<(
        Option<String>,
        Option<String>,
        Option<String>,
        Option<String>,
    )>,
    String,
> {
    for source in [COURSE_SOURCE_LOCAL, COURSE_SOURCE_JWXT] {
        let found = conn
            .query_row(
                "SELECT course_code, credits, course_nature, teaching_class
                 FROM schedule_courses
                 WHERE source = ?1 AND course_id = ?2 AND scope = ?3
                   AND (?1 = 'local' OR EXISTS (
                       SELECT 1 FROM schedule_sync_meta WHERE
                       json_array(account_key, academic_year, term_code) = ?4))",
                params![source, course_id, scope, scope],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
            )
            .optional()
            .map_err(|e| format!("查询课程继承元信息失败：{}", e))?;
        if found.is_some() {
            return Ok(found);
        }
    }
    Ok(None)
}

pub async fn load_settings(db: &Database) -> Result<Option<ScheduleSettings>, String> {
    db.read(load_settings_on_conn).await
}

pub async fn save_settings(db: &Database, settings: ScheduleSettings) -> Result<(), String> {
    db.write_tx(move |tx| {
        let mut settings = settings;
        let old = load_settings_on_conn(tx)?.unwrap_or_else(default_settings);
        if (old.academic_year, old.term_code)
            != (settings.academic_year.clone(), settings.term_code.clone())
        {
            apply_timeline(tx, &mut settings)?;
        }
        save_settings_on_tx(tx, &settings)
    })
    .await
}

pub async fn clear_jwxt_cache(db: &Database) -> Result<(), String> {
    db.write_tx(clear_jwxt_cache_on_tx).await
}

/// 单次一致性快照读取：同时读取课表设置、教务缓存与本地编辑，消除跨文件撕裂读。
pub async fn load_snapshot_bundle(
    db: &Database,
    target: Option<(String, String)>,
) -> Result<(ScheduleSettings, ScheduleJwxtCache, ScheduleLocalEdits), String> {
    db.read(move |conn| {
        let mut settings = load_settings_on_conn(conn)?.unwrap_or_else(default_settings);
        let (y, t) = target.unwrap_or_else(|| {
            let (y, t) = super::parser::infer_term_by_date(crate::shared::time::today_shanghai());
            (
                settings.academic_year.clone().unwrap_or(y),
                settings.term_code.clone().unwrap_or(t),
            )
        });
        let scope = scope_for(&portal_account_key(conn)?.unwrap_or_default(), &y, &t);
        let mut cache = load_jwxt_cache_on_conn(conn, &scope)?.unwrap_or_default();
        cache.status = conn
            .query_row(
                "SELECT state FROM schedule_attempts WHERE scope=?1",
                [&scope],
                |r| r.get(0),
            )
            .optional()
            .map_err(|e| e.to_string())?;
        let auth: Option<String> = conn.query_row("SELECT status FROM account_sub_sessions WHERE provider_id='portal' AND service_id='jwxt'", [], |r|r.get(0)).optional().map_err(|e|e.to_string())?;
        if auth.as_deref()==Some("expired"){cache.status=Some("expired".into());}
        else if cache.status.is_none() && cache.last_synced_at.is_none() && auth.as_deref()==Some("authenticated"){cache.status=Some("pending".into());}
        settings.semester_label = Some(super::service::format_term_display(
            &y,
            &t,
            cache.semester_label.as_deref(),
        ));
        settings.academic_year = Some(y);
        settings.term_code = Some(t);
        apply_timeline(conn, &mut settings)?;
        let edits = load_local_edits_on_conn(conn, scope)?;
        Ok((settings, cache, edits))
    })
    .await
}

/// 在单个写事务内完成局部课程新增/覆写（自动继承教务原课程号/学分/性质/教学班并清除隐藏标记）。
pub async fn upsert_local_course_atomic(db: &Database, mut item: CourseItem) -> Result<(), String> {
    db.write_tx(move |tx| {
        let scope = local_scope(tx)?;
        if let Some((course_code, credits, course_nature, teaching_class)) =
            find_course_meta_on_conn(tx, &item.id, &scope)?
        {
            item.course_code = course_code;
            item.credits = credits;
            item.course_nature = course_nature;
            item.teaching_class = teaching_class;
        }

        tx.execute(
            "DELETE FROM schedule_hidden_courses WHERE course_id = ?1 AND scope = ?2",
            params![item.id, scope],
        )
        .map_err(|e| format!("移除课程隐藏标记失败：{}", e))?;

        let existing_sort: Option<i64> = tx
            .query_row(
                "SELECT sort_order FROM schedule_courses WHERE source = ?1 AND course_id = ?2 AND scope = ?3",
                params![COURSE_SOURCE_LOCAL, item.id, scope],
                |row| row.get(0),
            )
            .optional()
            .map_err(|e| format!("查询本地课程排序位失败：{}", e))?;

        let sort_order = match existing_sort {
            Some(order) => order,
            None => tx
                .query_row(
                    "SELECT COALESCE(MAX(sort_order) + 1, 0) FROM schedule_courses WHERE source = ?1 AND scope = ?2",
                    params![COURSE_SOURCE_LOCAL, scope],
                    |row| row.get::<_, i64>(0),
                )
                .unwrap_or(0),
        };

        upsert_course_row_on_tx(tx, COURSE_SOURCE_LOCAL, &scope, &item, sort_order)
    })
    .await
}

/// 在单个写事务内移除本地课程（对非 `local-` 教务课程写入隐藏标记，不修改教务原始记录）。
pub async fn delete_local_course_atomic(db: &Database, course_id: String) -> Result<(), String> {
    db.write_tx(move |tx| {
        let scope = local_scope(tx)?;
        let deleted = tx
            .execute(
                "DELETE FROM schedule_courses WHERE source = ?1 AND course_id = ?2 AND scope = ?3",
                params![COURSE_SOURCE_LOCAL, course_id, scope],
            )
            .map_err(|e| format!("删除本地课程失败：{}", e))?;

        let was_local_only = course_id.starts_with("local-") && deleted > 0;
        if !was_local_only {
            let now = now_iso_shanghai();
            tx.execute(
                "INSERT OR IGNORE INTO schedule_hidden_courses (course_id, hidden_at, scope)
                 VALUES (?1, ?2, ?3)",
                params![course_id, now, scope],
            )
            .map_err(|e| format!("写入课程隐藏标记失败：{}", e))?;
        }
        Ok(())
    })
    .await
}
