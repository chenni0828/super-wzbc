use crate::features::schedule::models::{
    CourseItem, PeriodTimeSlot, ScheduleSettings, UnscheduledCourseItem,
};
use crate::features::schedule::service::{default_settings, ScheduleJwxtCache, ScheduleLocalEdits};
use crate::shared::db::{active_owner_space_id, Database};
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

pub fn active_term_on_conn(conn: &Connection) -> Result<(String, String), String> {
    let space = active_owner_space_id(conn)?;
    let (default_y, default_t) =
        super::parser::infer_term_by_date(crate::shared::time::today_shanghai());
    let row: Option<(Option<String>, Option<String>)> = conn
        .query_row(
            "SELECT academic_year, term_code FROM schedule_settings WHERE owner_space_id = ?1",
            [&space],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()
        .map_err(|e| format!("读取当前课表学期失败：{}", e))?;
    match row {
        Some((y, t)) => Ok((y.unwrap_or(default_y), t.unwrap_or(default_t))),
        None => Ok((default_y, default_t)),
    }
}

pub fn load_settings_on_conn(conn: &Connection) -> Result<Option<ScheduleSettings>, String> {
    let space = active_owner_space_id(conn)?;
    let base = conn
        .query_row(
            "SELECT academic_year, term_code, semester_label, semester_start_date,
                    total_weeks, current_week_override, show_weekend, show_non_current_week,
                    morning_sections, afternoon_sections, evening_sections, week_start_day,
                    uniform_period_duration, period_duration_minutes
             FROM schedule_settings
             WHERE owner_space_id = ?1",
            [&space],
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
             WHERE owner_space_id = ?1
             ORDER BY section ASC",
        )
        .map_err(|e| format!("准备查询节次时间语句失败：{}", e))?;

    let iter = stmt
        .query_map([&space], |row| {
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

    apply_timeline(conn, &space, &mut settings)?;
    Ok(Some(settings))
}

pub fn save_settings_on_tx(
    tx: &Transaction<'_>,
    settings: &ScheduleSettings,
) -> Result<(), String> {
    let space = active_owner_space_id(tx)?;
    let now = now_iso_shanghai();
    tx.execute(
        "INSERT INTO schedule_settings (
             owner_space_id, academic_year, term_code, semester_label, semester_start_date,
             total_weeks, current_week_override, show_weekend, show_non_current_week,
             morning_sections, afternoon_sections, evening_sections, week_start_day,
             uniform_period_duration, period_duration_minutes, revision, updated_at
         )
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, 1, ?16)
         ON CONFLICT(owner_space_id) DO UPDATE SET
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
             revision = schedule_settings.revision + 1,
             updated_at = excluded.updated_at",
        params![
            &space,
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
            &now,
        ],
    )
    .map_err(|e| format!("保存课表设置失败：{}", e))?;

    let (default_y, default_t) =
        super::parser::infer_term_by_date(crate::shared::time::today_shanghai());
    let y = settings.academic_year.as_deref().unwrap_or(&default_y);
    let t = settings.term_code.as_deref().unwrap_or(&default_t);

    tx.execute(
        "INSERT INTO schedule_terms (
             owner_space_id, academic_year, term_code, origin, semester_label,
             semester_start_date, total_weeks, current_week_override, revision, updated_at
         )
         VALUES (?1, ?2, ?3, 'manual', ?4, ?5, ?6, ?7, 1, ?8)
         ON CONFLICT(owner_space_id, academic_year, term_code) DO UPDATE SET
             semester_start_date = excluded.semester_start_date,
             total_weeks = excluded.total_weeks,
             current_week_override = excluded.current_week_override,
             revision = schedule_terms.revision + 1,
             updated_at = excluded.updated_at",
        params![
            &space,
            y,
            t,
            settings.semester_label,
            settings.semester_start_date,
            settings.total_weeks as i64,
            settings.current_week_override.map(|v| v as i64),
            &now,
        ],
    )
    .map_err(|e| format!("保存学期时间轴失败：{}", e))?;

    tx.execute(
        "DELETE FROM schedule_period_times WHERE owner_space_id = ?1",
        [&space],
    )
    .map_err(|e| format!("清理旧节次时间失败：{}", e))?;

    if !settings.period_times.is_empty() {
        let mut stmt = tx
            .prepare_cached(
                "INSERT OR REPLACE INTO schedule_period_times (owner_space_id, section, start_time, end_time)
                 VALUES (?1, ?2, ?3, ?4)",
            )
            .map_err(|e| format!("准备写入节次时间语句失败：{}", e))?;

        for slot in &settings.period_times {
            stmt.execute(params![
                &space,
                slot.section as i64,
                slot.start_time,
                slot.end_time
            ])
            .map_err(|e| format!("写入第 {} 节时间失败：{}", slot.section, e))?;
        }
    }

    Ok(())
}

fn apply_timeline(
    conn: &Connection,
    space: &str,
    s: &mut ScheduleSettings,
) -> Result<(), String> {
    let (default_y, default_t) =
        super::parser::infer_term_by_date(crate::shared::time::today_shanghai());
    let y = s.academic_year.as_deref().unwrap_or(&default_y);
    let t = s.term_code.as_deref().unwrap_or(&default_t);
    let (start, total, w) = conn
        .query_row(
            "SELECT semester_start_date, total_weeks, current_week_override
             FROM schedule_terms
             WHERE owner_space_id = ?1 AND academic_year = ?2 AND term_code = ?3",
            params![space, y, t],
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
    space: &str,
    source: &str,
    y: &str,
    t: &str,
) -> Result<Vec<CourseItem>, String> {
    let mut stmt = conn
        .prepare_cached(
            "SELECT course_id, name, teacher, location, campus, course_code,
                    course_mark, course_mark_label, credits, course_nature, teaching_class,
                    weekday, start_section, end_section, weeks_json, weeks_text, note
             FROM schedule_courses
             WHERE owner_space_id = ?1 AND academic_year = ?2 AND term_code = ?3
               AND source = ?4 AND deleted_at IS NULL
             ORDER BY sort_order ASC, weekday ASC, start_section ASC, course_id ASC",
        )
        .map_err(|e| format!("准备查询课程列表语句失败：{}", e))?;

    let iter = stmt
        .query_map(params![space, y, t, source], |row| {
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

pub(crate) fn upsert_course_row_on_tx(
    tx: &Transaction<'_>,
    space: &str,
    y: &str,
    t: &str,
    source: &str,
    origin: &str,
    course: &CourseItem,
    sort_order: i64,
) -> Result<(), String> {
    let weeks_json =
        serde_json::to_string(&course.weeks).map_err(|e| format!("序列化课程周次失败：{}", e))?;
    let weeks_mask = weeks_to_mask(&course.weeks);
    let now = now_iso_shanghai();

    let mut stmt = tx
        .prepare_cached(
            "INSERT INTO schedule_courses (
                 owner_space_id, academic_year, term_code, source, origin, course_id,
                 name, teacher, location, campus, course_code,
                 course_mark, course_mark_label, credits, course_nature, teaching_class,
                 weekday, start_section, end_section, weeks_json, weeks_mask, weeks_text,
                 note, sort_order, revision, updated_at, deleted_at
             )
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20, ?21, ?22, ?23, ?24, 1, ?25, NULL)
             ON CONFLICT(owner_space_id, academic_year, term_code, source, course_id) DO UPDATE SET
                 origin = excluded.origin,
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
                 sort_order = excluded.sort_order,
                 revision = schedule_courses.revision + 1,
                 updated_at = excluded.updated_at,
                 deleted_at = NULL",
        )
        .map_err(|e| format!("准备保存课程语句失败：{}", e))?;

    stmt.execute(params![
        space,
        y,
        t,
        source,
        origin,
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
        now,
    ])
    .map_err(|e| format!("保存课程（{}）失败：{}", course.id, e))?;

    Ok(())
}

pub fn load_jwxt_cache_on_conn(
    conn: &Connection,
    space: &str,
    y: &str,
    t: &str,
) -> Result<Option<ScheduleJwxtCache>, String> {
    let meta = conn
        .query_row(
            "SELECT semester_label, last_synced_at
             FROM schedule_terms
             WHERE owner_space_id = ?1 AND academic_year = ?2 AND term_code = ?3",
            params![space, y, t],
            |row| Ok((row.get::<_, Option<String>>(0)?, row.get::<_, Option<String>>(1)?)),
        )
        .optional()
        .map_err(|e| format!("读取课表学期元信息失败：{}", e))?;

    let courses = load_courses_by_source(conn, space, COURSE_SOURCE_JWXT, y, t)?;
    let unscheduled_courses = load_unscheduled_courses(conn, space, y, t)?;

    if meta.is_none() && courses.is_empty() && unscheduled_courses.is_empty() {
        return Ok(None);
    }

    let (semester_label, last_synced_at) = meta.unwrap_or((None, None));
    Ok(Some(ScheduleJwxtCache {
        status: None,
        academic_year: Some(y.to_string()),
        term_code: Some(t.to_string()),
        semester_label,
        courses,
        unscheduled_courses,
        last_synced_at,
    }))
}

fn load_unscheduled_courses(
    conn: &Connection,
    space: &str,
    y: &str,
    t: &str,
) -> Result<Vec<UnscheduledCourseItem>, String> {
    let mut stmt = conn
        .prepare_cached(
            "SELECT course_id, name, teacher, weeks_text, credits, campus, category, description
             FROM schedule_unscheduled_courses
             WHERE owner_space_id = ?1 AND academic_year = ?2 AND term_code = ?3
             ORDER BY sort_order ASC, course_id ASC",
        )
        .map_err(|e| format!("准备查询未排课/实践课语句失败：{}", e))?;

    let iter = stmt
        .query_map(params![space, y, t], |row| {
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

/// 仅清除本机实时抓取（`origin = 'live'`）的教务同步课表缓存，
/// 完整保留云端恢复副本（`cloud_replica`）、用户本地设置、自定义课程（`manual`）与隐藏标记。
pub fn clear_jwxt_cache_on_tx(tx: &Transaction<'_>) -> Result<(), String> {
    let space = active_owner_space_id(tx)?;
    tx.execute(
        "DELETE FROM schedule_pending_diffs WHERE owner_space_id = ?1",
        [&space],
    )
    .map_err(|e| format!("清理课表差异队列失败：{}", e))?;
    tx.execute(
        "DELETE FROM schedule_attempts WHERE owner_space_id = ?1",
        [&space],
    )
    .map_err(|e| format!("清理课表探测状态失败：{}", e))?;
    tx.execute(
        "DELETE FROM schedule_courses
         WHERE owner_space_id = ?1 AND source = ?2 AND origin = 'live'",
        params![&space, COURSE_SOURCE_JWXT],
    )
    .map_err(|e| format!("清理实时教务课表缓存失败：{}", e))?;
    tx.execute(
        "DELETE FROM schedule_unscheduled_courses
         WHERE owner_space_id = ?1 AND origin = 'live'",
        [&space],
    )
    .map_err(|e| format!("清理实时实践课缓存失败：{}", e))?;
    tx.execute(
        "UPDATE schedule_terms
         SET last_synced_at = NULL
         WHERE owner_space_id = ?1 AND origin = 'live'",
        [&space],
    )
    .map_err(|e| format!("重置课表同步时间失败：{}", e))?;
    Ok(())
}

pub fn load_local_edits_on_conn(
    conn: &Connection,
    space: &str,
    y: &str,
    t: &str,
) -> Result<ScheduleLocalEdits, String> {
    let custom_courses = load_courses_by_source(conn, space, COURSE_SOURCE_LOCAL, y, t)?;

    let mut stmt = conn
        .prepare_cached(
            "SELECT course_id FROM schedule_hidden_courses
             WHERE owner_space_id = ?1 AND academic_year = ?2 AND term_code = ?3
             ORDER BY hidden_at ASC, course_id ASC",
        )
        .map_err(|e| format!("准备查询隐藏课程语句失败：{}", e))?;

    let iter = stmt
        .query_map(params![space, y, t], |row| row.get::<_, String>(0))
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
    space: &str,
    y: &str,
    t: &str,
    course_id: &str,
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
                 WHERE owner_space_id = ?1 AND academic_year = ?2 AND term_code = ?3
                   AND source = ?4 AND course_id = ?5 AND deleted_at IS NULL",
                params![space, y, t, source, course_id],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
            )
            .optional()
            .map_err(|e| format!("查询课程继承元信息失败：{}", e))?;
        if found.is_some() {
            return Ok(found);
        }
    }
    let unscheduled = conn
        .query_row(
            "SELECT credits, category
             FROM schedule_unscheduled_courses
             WHERE owner_space_id = ?1 AND academic_year = ?2 AND term_code = ?3
               AND course_id = ?4",
            params![space, y, t, course_id],
            |row| {
                Ok((
                    None,
                    row.get::<_, Option<String>>(0)?,
                    row.get::<_, Option<String>>(1)?,
                    None,
                ))
            },
        )
        .optional()
        .map_err(|e| format!("查询未排课课程继承元信息失败：{}", e))?;
    if unscheduled.is_some() {
        return Ok(unscheduled);
    }
    Ok(None)
}

pub async fn load_settings(db: &Database) -> Result<Option<ScheduleSettings>, String> {
    db.read(load_settings_on_conn).await
}

pub async fn save_settings(db: &Database, settings: ScheduleSettings) -> Result<(), String> {
    db.write_tx(move |tx| {
        let space = active_owner_space_id(tx)?;
        let mut settings = settings;
        let old = load_settings_on_conn(tx)?.unwrap_or_else(default_settings);
        if (old.academic_year, old.term_code)
            != (settings.academic_year.clone(), settings.term_code.clone())
        {
            apply_timeline(tx, &space, &mut settings)?;
        }
        save_settings_on_tx(tx, &settings)
    })
    .await
}

pub async fn clear_jwxt_cache(db: &Database) -> Result<(), String> {
    db.write_tx(clear_jwxt_cache_on_tx).await
}

/// 单次一致性快照读取：按当前激活的 `owner_space_id` 加载课表设置、教务/云端副本缓存与本地编辑。
/// 新设备未登录教务系统时也可直接浏览云端恢复副本。
pub async fn load_snapshot_bundle(
    db: &Database,
    target: Option<(String, String)>,
) -> Result<(ScheduleSettings, ScheduleJwxtCache, ScheduleLocalEdits), String> {
    db.read(move |conn| {
        let space = active_owner_space_id(conn)?;
        let mut settings = load_settings_on_conn(conn)?.unwrap_or_else(default_settings);
        let (y, t) = target.unwrap_or_else(|| {
            let (dy, dt) = super::parser::infer_term_by_date(crate::shared::time::today_shanghai());
            (
                settings.academic_year.clone().unwrap_or(dy),
                settings.term_code.clone().unwrap_or(dt),
            )
        });
        let mut cache = load_jwxt_cache_on_conn(conn, &space, &y, &t)?.unwrap_or_default();
        cache.status = conn
            .query_row(
                "SELECT state FROM schedule_attempts
                 WHERE owner_space_id = ?1 AND academic_year = ?2 AND term_code = ?3",
                params![&space, &y, &t],
                |r| r.get(0),
            )
            .optional()
            .map_err(|e| e.to_string())?;
        let auth: Option<String> = conn
            .query_row(
                "SELECT status FROM account_sub_sessions WHERE provider_id='portal' AND service_id='jwxt'",
                [],
                |r| r.get(0),
            )
            .optional()
            .map_err(|e| e.to_string())?;
        if auth.as_deref() == Some("expired") {
            cache.status = Some("expired".into());
        } else if cache.status.is_none()
            && cache.last_synced_at.is_none()
            && auth.as_deref() == Some("authenticated")
        {
            cache.status = Some("pending".into());
        }
        settings.semester_label = Some(super::service::format_term_display(
            &y,
            &t,
            cache.semester_label.as_deref(),
        ));
        settings.academic_year = Some(y.clone());
        settings.term_code = Some(t.clone());
        apply_timeline(conn, &space, &mut settings)?;
        let edits = load_local_edits_on_conn(conn, &space, &y, &t)?;
        Ok((settings, cache, edits))
    })
    .await
}

/// 在单个写事务内完成局部课程新增/覆写（自动继承教务原课程号/学分/性质/教学班并清除隐藏标记）。
pub async fn upsert_local_course_atomic(db: &Database, mut item: CourseItem) -> Result<(), String> {
    db.write_tx(move |tx| {
        let space = active_owner_space_id(tx)?;
        let (y, t) = active_term_on_conn(tx)?;
        if let Some((course_code, credits, course_nature, teaching_class)) =
            find_course_meta_on_conn(tx, &space, &y, &t, &item.id)?
        {
            item.course_code = course_code;
            item.credits = credits;
            item.course_nature = course_nature;
            item.teaching_class = teaching_class;
        }

        tx.execute(
            "DELETE FROM schedule_hidden_courses
             WHERE owner_space_id = ?1 AND academic_year = ?2 AND term_code = ?3 AND course_id = ?4",
            params![&space, &y, &t, &item.id],
        )
        .map_err(|e| format!("移除课程隐藏标记失败：{}", e))?;

        let existing_sort: Option<i64> = tx
            .query_row(
                "SELECT sort_order FROM schedule_courses
                 WHERE owner_space_id = ?1 AND academic_year = ?2 AND term_code = ?3
                   AND source = ?4 AND course_id = ?5",
                params![&space, &y, &t, COURSE_SOURCE_LOCAL, &item.id],
                |row| row.get(0),
            )
            .optional()
            .map_err(|e| format!("查询本地课程排序位失败：{}", e))?;

        let sort_order = match existing_sort {
            Some(order) => order,
            None => tx
                .query_row(
                    "SELECT COALESCE(MAX(sort_order) + 1, 0) FROM schedule_courses
                     WHERE owner_space_id = ?1 AND academic_year = ?2 AND term_code = ?3 AND source = ?4",
                    params![&space, &y, &t, COURSE_SOURCE_LOCAL],
                    |row| row.get::<_, i64>(0),
                )
                .unwrap_or(0),
        };

        upsert_course_row_on_tx(
            tx,
            &space,
            &y,
            &t,
            COURSE_SOURCE_LOCAL,
            "manual",
            &item,
            sort_order,
        )
    })
    .await
}

/// 在单个写事务内移除本地课程（对非 `local-` 教务课程写入隐藏标记，不修改教务原始记录）。
pub async fn delete_local_course_atomic(db: &Database, course_id: String) -> Result<(), String> {
    db.write_tx(move |tx| {
        let space = active_owner_space_id(tx)?;
        let (y, t) = active_term_on_conn(tx)?;
        let now = now_iso_shanghai();
        let deleted = tx
            .execute(
                "UPDATE schedule_courses
                 SET deleted_at = ?1, revision = revision + 1, updated_at = ?1
                 WHERE owner_space_id = ?2 AND academic_year = ?3 AND term_code = ?4
                   AND source = ?5 AND course_id = ?6 AND deleted_at IS NULL",
                params![&now, &space, &y, &t, COURSE_SOURCE_LOCAL, &course_id],
            )
            .map_err(|e| format!("删除本地课程失败：{}", e))?;

        let was_local_only = course_id.starts_with("local-") && deleted > 0;
        if !was_local_only {
            tx.execute(
                "INSERT OR IGNORE INTO schedule_hidden_courses (
                     owner_space_id, academic_year, term_code, course_id, hidden_at
                 ) VALUES (?1, ?2, ?3, ?4, ?5)",
                params![&space, &y, &t, &course_id, &now],
            )
            .map_err(|e| format!("写入课程隐藏标记失败：{}", e))?;
        }
        Ok(())
    })
    .await
}
