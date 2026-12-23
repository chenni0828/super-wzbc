use crate::features::tasks::models::{
    IgnoredCourseRule, IgnoredTaskRule, TaskEventType, TaskIgnoreRules, TaskItem, TaskStatus,
    TaskSyncScope, TasksListResponse,
};
use crate::shared::db::{active_owner_space_id, Database};
use rusqlite::{params, Connection, OptionalExtension, Transaction};

pub fn scope_to_str(scope: &TaskSyncScope) -> &'static str {
    match scope {
        TaskSyncScope::Near => "near",
        TaskSyncScope::Full => "full",
    }
}

fn event_type_to_str(ev: &TaskEventType) -> &'static str {
    match ev {
        TaskEventType::Work => "work",
        TaskEventType::Exam => "exam",
        TaskEventType::Other => "other",
    }
}

fn event_type_from_str(raw: &str) -> TaskEventType {
    match raw {
        "work" => TaskEventType::Work,
        "exam" => TaskEventType::Exam,
        _ => TaskEventType::Other,
    }
}

fn status_to_str(status: &TaskStatus) -> &'static str {
    match status {
        TaskStatus::Pending => "pending",
        TaskStatus::Overdue => "overdue",
        TaskStatus::Completed => "completed",
    }
}

fn status_from_str(raw: &str) -> TaskStatus {
    match raw {
        "overdue" => TaskStatus::Overdue,
        "completed" => TaskStatus::Completed,
        _ => TaskStatus::Pending,
    }
}

pub fn load_scope_cache_on_conn(
    conn: &Connection,
    scope: TaskSyncScope,
) -> Result<Option<TasksListResponse>, String> {
    let space = active_owner_space_id(conn)?;
    let scope_str = scope_to_str(&scope);
    let meta = conn
        .query_row(
            "SELECT cache_generate_time, last_synced_at, failed_courses, sync_warning
             FROM task_sync_meta
             WHERE owner_space_id = ?1 AND sync_scope = ?2",
            params![&space, scope_str],
            |row| {
                let failed: Option<i64> = row.get(2)?;
                Ok((
                    row.get::<_, Option<String>>(0)?,
                    row.get::<_, Option<String>>(1)?,
                    failed.map(|v| v.clamp(0, u32::MAX as i64) as u32),
                    row.get::<_, Option<String>>(3)?,
                ))
            },
        )
        .optional()
        .map_err(|e| format!("读取任务同步元信息（{}）失败：{}", scope_str, e))?;

    let Some((cache_generate_time, last_synced_at, failed_courses, sync_warning)) = meta else {
        return Ok(None);
    };

    // 本机渲染时按需左连接 Layer A `task_local_actions` 以恢复当前设备可用跳转链接；
    // 云端副本行在 Layer A 无记录，action_url 自然为 None，杜绝跨设备认证链接泄漏。
    let mut stmt = conn
        .prepare_cached(
            "SELECT t.task_id, t.event_type, t.title, t.course_name, t.course_id, t.source_provider,
                    t.due_at, t.time_range, t.remain_hint, t.question_num, a.action_url, t.status
             FROM task_items t
             LEFT JOIN task_local_actions a
               ON a.sync_scope = t.sync_scope AND a.task_id = t.task_id
             WHERE t.owner_space_id = ?1 AND t.sync_scope = ?2
             ORDER BY t.sort_order ASC, t.task_id ASC",
        )
        .map_err(|e| format!("准备查询任务列表语句（{}）失败：{}", scope_str, e))?;

    let iter = stmt
        .query_map(params![&space, scope_str], |row| {
            let ev_raw: String = row.get(1)?;
            let status_raw: String = row.get(11)?;
            let qnum: Option<i64> = row.get(9)?;
            Ok(TaskItem {
                id: row.get(0)?,
                event_type: event_type_from_str(&ev_raw),
                title: row.get(2)?,
                course_name: row.get(3)?,
                course_id: row.get(4)?,
                source_provider: row.get(5)?,
                due_at: row.get(6)?,
                time_range: row.get(7)?,
                remain_hint: row.get(8)?,
                question_num: qnum.map(|v| v.clamp(0, u32::MAX as i64) as u32),
                action_url: row.get(10)?,
                status: status_from_str(&status_raw),
                ignored: false,
                ignored_by_course: false,
            })
        })
        .map_err(|e| format!("查询任务列表（{}）失败：{}", scope_str, e))?;

    let mut items = Vec::new();
    let mut pending_count = 0u32;
    let mut overdue_count = 0u32;
    let mut completed_count = 0u32;

    for row_res in iter {
        let item = row_res.map_err(|e| format!("解析任务行失败：{}", e))?;
        match item.status {
            TaskStatus::Pending => pending_count += 1,
            TaskStatus::Overdue => overdue_count += 1,
            TaskStatus::Completed => completed_count += 1,
        }
        items.push(item);
    }

    Ok(Some(TasksListResponse {
        sync_scope: Some(scope),
        items,
        pending_count: Some(pending_count),
        overdue_count: Some(overdue_count),
        completed_count: Some(completed_count),
        ignored_count: Some(0),
        ignored_courses: Vec::new(),
        ignored_tasks: Vec::new(),
        cache_generate_time,
        last_synced_at,
        failed_courses,
        sync_warning,
    }))
}

pub fn save_scope_cache_with_origin_on_tx(
    tx: &Transaction<'_>,
    space: &str,
    origin: &str,
    scope: TaskSyncScope,
    list: &TasksListResponse,
) -> Result<(), String> {
    let scope_str = scope_to_str(&scope);
    tx.execute(
        "INSERT INTO task_sync_meta (
             owner_space_id, sync_scope, origin, cache_generate_time, last_synced_at, failed_courses, sync_warning
         )
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
         ON CONFLICT(owner_space_id, sync_scope) DO UPDATE SET
             origin = excluded.origin,
             cache_generate_time = excluded.cache_generate_time,
             last_synced_at = excluded.last_synced_at,
             failed_courses = excluded.failed_courses,
             sync_warning = excluded.sync_warning",
        params![
            space,
            scope_str,
            origin,
            list.cache_generate_time,
            list.last_synced_at,
            list.failed_courses.map(|v| v as i64),
            list.sync_warning,
        ],
    )
    .map_err(|e| format!("保存任务同步元信息（{}）失败：{}", scope_str, e))?;

    tx.execute(
        "DELETE FROM task_items WHERE owner_space_id = ?1 AND sync_scope = ?2",
        params![space, scope_str],
    )
    .map_err(|e| format!("清理旧任务明细（{}）失败：{}", scope_str, e))?;

    if origin == "live" {
        tx.execute(
            "DELETE FROM task_local_actions WHERE sync_scope = ?1",
            [scope_str],
        )
        .map_err(|e| format!("清理旧任务本机链接（{}）失败：{}", scope_str, e))?;
    }

    if !list.items.is_empty() {
        let mut stmt = tx
            .prepare_cached(
                "INSERT OR REPLACE INTO task_items (
                     owner_space_id, sync_scope, origin, task_id, event_type, title, course_name, course_id,
                     source_provider, due_at, time_range, remain_hint, question_num,
                     status, sort_order
                 )
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15)",
            )
            .map_err(|e| format!("准备写入任务明细语句（{}）失败：{}", scope_str, e))?;

        let mut action_stmt = tx
            .prepare_cached(
                "INSERT OR REPLACE INTO task_local_actions (sync_scope, task_id, action_url)
                 VALUES (?1, ?2, ?3)",
            )
            .map_err(|e| format!("准备写入任务本机链接语句失败：{}", e))?;

        for (idx, item) in list.items.iter().enumerate() {
            stmt.execute(params![
                space,
                scope_str,
                origin,
                item.id,
                event_type_to_str(&item.event_type),
                item.title,
                item.course_name,
                item.course_id,
                item.source_provider,
                item.due_at,
                item.time_range,
                item.remain_hint,
                item.question_num.map(|v| v as i64),
                status_to_str(&item.status),
                idx as i64,
            ])
            .map_err(|e| format!("写入任务（{}）失败：{}", item.id, e))?;

            if origin == "live" {
                if let Some(url) = item.action_url.as_deref().filter(|u| !u.trim().is_empty()) {
                    action_stmt
                        .execute(params![scope_str, item.id, url])
                        .map_err(|e| format!("写入本机任务链接（{}）失败：{}", item.id, e))?;
                }
            }
        }
    }

    Ok(())
}

pub fn save_scope_cache_on_tx(
    tx: &Transaction<'_>,
    scope: TaskSyncScope,
    list: &TasksListResponse,
) -> Result<(), String> {
    let space = active_owner_space_id(tx)?;
    save_scope_cache_with_origin_on_tx(tx, &space, "live", scope, list)
}

pub fn load_ignore_rules_on_conn(conn: &Connection) -> Result<TaskIgnoreRules, String> {
    let space = active_owner_space_id(conn)?;
    let mut task_stmt = conn
        .prepare_cached(
            "SELECT task_id, aggregate_id, title, course_name, course_id, event_type, due_at, ignored_at
             FROM task_ignored_tasks
             WHERE owner_space_id = ?1
             ORDER BY sort_order ASC, ignored_at DESC, task_id ASC",
        )
        .map_err(|e| format!("准备查询任务忽略规则语句失败：{}", e))?;

    let task_iter = task_stmt
        .query_map([&space], |row| {
            let agg: Option<i64> = row.get(1)?;
            let ev_raw: Option<String> = row.get(5)?;
            Ok(IgnoredTaskRule {
                task_id: row.get(0)?,
                aggregate_id: agg.map(|v| v != 0),
                title: row.get(2)?,
                course_name: row.get(3)?,
                course_id: row.get(4)?,
                event_type: ev_raw.as_deref().map(event_type_from_str),
                due_at: row.get(6)?,
                ignored_at: row.get(7)?,
            })
        })
        .map_err(|e| format!("查询任务忽略规则失败：{}", e))?;

    let mut ignored_tasks = Vec::new();
    for item in task_iter {
        ignored_tasks.push(item.map_err(|e| format!("解析任务忽略规则行失败：{}", e))?);
    }

    let mut course_stmt = conn
        .prepare_cached(
            "SELECT course_key, course_id, course_name, ignored_at
             FROM task_ignored_courses
             WHERE owner_space_id = ?1
             ORDER BY sort_order ASC, ignored_at DESC, course_key ASC",
        )
        .map_err(|e| format!("准备查询课程忽略规则语句失败：{}", e))?;

    let course_iter = course_stmt
        .query_map([&space], |row| {
            Ok(IgnoredCourseRule {
                key: row.get(0)?,
                course_id: row.get(1)?,
                course_name: row.get(2)?,
                ignored_at: row.get(3)?,
            })
        })
        .map_err(|e| format!("查询课程忽略规则失败：{}", e))?;

    let mut ignored_courses = Vec::new();
    for item in course_iter {
        ignored_courses.push(item.map_err(|e| format!("解析课程忽略规则行失败：{}", e))?);
    }

    Ok(TaskIgnoreRules {
        ignored_tasks,
        ignored_courses,
    })
}

pub fn save_ignore_rules_on_tx(
    tx: &Transaction<'_>,
    rules: &TaskIgnoreRules,
) -> Result<(), String> {
    let space = active_owner_space_id(tx)?;
    tx.execute(
        "DELETE FROM task_ignored_tasks WHERE owner_space_id = ?1",
        [&space],
    )
    .map_err(|e| format!("清理旧任务忽略规则失败：{}", e))?;

    if !rules.ignored_tasks.is_empty() {
        let mut stmt = tx
            .prepare_cached(
                "INSERT OR REPLACE INTO task_ignored_tasks (
                     owner_space_id, task_id, aggregate_id, title, course_name, course_id, event_type,
                     due_at, ignored_at, sort_order
                 )
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)",
            )
            .map_err(|e| format!("准备写入任务忽略规则语句失败：{}", e))?;

        for (idx, rule) in rules.ignored_tasks.iter().enumerate() {
            stmt.execute(params![
                &space,
                rule.task_id,
                rule.aggregate_id.map(|b| if b { 1i64 } else { 0i64 }),
                rule.title,
                rule.course_name,
                rule.course_id,
                rule.event_type.as_ref().map(event_type_to_str),
                rule.due_at,
                rule.ignored_at,
                idx as i64,
            ])
            .map_err(|e| format!("写入任务忽略规则（{}）失败：{}", rule.task_id, e))?;
        }
    }

    tx.execute(
        "DELETE FROM task_ignored_courses WHERE owner_space_id = ?1",
        [&space],
    )
    .map_err(|e| format!("清理旧课程忽略规则失败：{}", e))?;

    if !rules.ignored_courses.is_empty() {
        let mut stmt = tx
            .prepare_cached(
                "INSERT OR REPLACE INTO task_ignored_courses (
                     owner_space_id, course_key, course_id, course_name, ignored_at, sort_order
                 )
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            )
            .map_err(|e| format!("准备写入课程忽略规则语句失败：{}", e))?;

        for (idx, rule) in rules.ignored_courses.iter().enumerate() {
            stmt.execute(params![
                &space,
                rule.key,
                rule.course_id,
                rule.course_name,
                rule.ignored_at,
                idx as i64,
            ])
            .map_err(|e| format!("写入课程忽略规则（{}）失败：{}", rule.key, e))?;
        }
    }

    Ok(())
}

/// 仅清除本机实时抓取的任务缓存与 `task_local_actions` 跳转链接，保留云端恢复副本与忽略规则。
pub fn clear_all_on_tx(tx: &Transaction<'_>) -> Result<(), String> {
    let space = active_owner_space_id(tx)?;
    tx.execute("DELETE FROM task_local_actions", [])
        .map_err(|e| format!("清理任务本机链接表失败：{}", e))?;
    tx.execute(
        "DELETE FROM task_items WHERE owner_space_id = ?1 AND origin = 'live'",
        [&space],
    )
    .map_err(|e| format!("清理实时任务明细表失败：{}", e))?;
    tx.execute(
        "DELETE FROM task_sync_meta WHERE owner_space_id = ?1 AND origin = 'live'",
        [&space],
    )
    .map_err(|e| format!("清理实时任务同步元表失败：{}", e))?;
    Ok(())
}

pub async fn load_scope_cache(
    db: &Database,
    scope: TaskSyncScope,
) -> Result<Option<TasksListResponse>, String> {
    db.read(move |conn| load_scope_cache_on_conn(conn, scope))
        .await
}

pub async fn load_near_and_full_caches(
    db: &Database,
) -> Result<(Option<TasksListResponse>, Option<TasksListResponse>), String> {
    db.read(|conn| {
        let near = load_scope_cache_on_conn(conn, TaskSyncScope::Near)?;
        let full = load_scope_cache_on_conn(conn, TaskSyncScope::Full)?;
        Ok((near, full))
    })
    .await
}

pub async fn save_scope_cache(
    db: &Database,
    scope: TaskSyncScope,
    list: TasksListResponse,
) -> Result<(), String> {
    db.write_tx(move |tx| save_scope_cache_on_tx(tx, scope, &list))
        .await
}

pub async fn load_ignore_rules(db: &Database) -> Result<TaskIgnoreRules, String> {
    db.read(load_ignore_rules_on_conn).await
}

pub async fn save_ignore_rules(db: &Database, rules: TaskIgnoreRules) -> Result<(), String> {
    db.write_tx(move |tx| save_ignore_rules_on_tx(tx, &rules))
        .await
}

pub async fn clear_all(db: &Database) -> Result<(), String> {
    db.write_tx(clear_all_on_tx).await
}
