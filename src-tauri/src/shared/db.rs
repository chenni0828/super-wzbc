use rusqlite::{Connection, OptionalExtension, Transaction, TransactionBehavior};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

/// 本地 SQLite 主数据库文件名（落盘于 `<app_data_dir>/data/superwzbc.db`）。
pub const DB_FILENAME: &str = "superwzbc.db";

/// 当前最新 Schema 版本号（通过 `PRAGMA user_version` 维护）。
/// 后续新增题库/刷题等业务表时，直接追加 `MIGRATION_V2` 并递增此处即可。
pub const CURRENT_SCHEMA_VERSION: u32 = 1;

/// 账号同步缓存表清单（随账号退出或全量清理删除）。
pub const ACCOUNT_CACHE_TABLES: &[&str] = &[
    "accounts",
    "account_sub_sessions",
    "schedule_sync_meta",
    "schedule_unscheduled_courses",
    "exam_items",
    "exam_sync_scopes",
    "electricity_summary",
    "electricity_usage_records",
    "electricity_recharge_records",
    "task_items",
    "task_sync_meta",
    "task_ignored_tasks",
    "task_ignored_courses",
    "library_seats",
    "library_zones",
    "library_my_seat",
];

/// 用户本地配置与手动编辑表清单（账号登出时保留，仅在「清除全部本地数据」时清空）。
pub const USER_CONFIG_TABLES: &[&str] = &[
    "schedule_settings",
    "schedule_period_times",
    "schedule_courses",
    "schedule_hidden_courses",
    "electricity_preferences",
];

/// 未来用户长期学习资产表清单（如题库、作答记录、错题本、收藏夹）。
/// 账号登出时永不清除；后续系统清理可按选项单独控制并支持 `VACUUM INTO` 热备份。
pub const USER_ASSET_TABLES: &[&str] = &[];

/// 用于诊断日志摘要与「清除全部本地数据」扫描的全部业务表（按子表在前、父表在后排序）。
pub const ALL_BUSINESS_TABLES: &[&str] = &[
    "account_sub_sessions",
    "accounts",
    "schedule_period_times",
    "schedule_settings",
    "schedule_sync_meta",
    "schedule_courses",
    "schedule_unscheduled_courses",
    "schedule_hidden_courses",
    "exam_items",
    "exam_sync_scopes",
    "electricity_preferences",
    "electricity_summary",
    "electricity_usage_records",
    "electricity_recharge_records",
    "task_items",
    "task_sync_meta",
    "task_ignored_tasks",
    "task_ignored_courses",
    "library_seats",
    "library_zones",
    "library_my_seat",
];

/// 供脱敏诊断日志使用的数据库元信息摘要（严禁包含任何业务记录内容）。
#[derive(Debug, Clone, Default)]
pub struct DbStorageSummary {
    pub schema_version: u32,
    pub db_size_bytes: u64,
    pub non_empty_tables: usize,
    pub total_business_rows: usize,
}

/// 统一 SQLite 数据库引擎：
/// - 底层采用 `rusqlite(bundled)` + WAL 模式，保证 Windows 与 Android 双端行为与扩展（含 FTS5）完全一致；
/// - 全部同步阻塞磁盘 I/O 通过 `tokio::task::spawn_blocking` 调度，不阻塞 Tokio 异步工作线程；
/// - 锁顺序约定：始终先校验 `AppState.sessions` 版本再调用 `Database`，数据库闭包内严禁反取 Tokio 异步锁。
#[derive(Clone)]
pub struct Database {
    db_path: Option<PathBuf>,
    conn: Arc<Mutex<Connection>>,
}

impl std::fmt::Debug for Database {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Database")
            .field("db_path", &self.db_path)
            .finish()
    }
}

struct Migration {
    version: u32,
    sql: &'static str,
}

const MIGRATIONS: &[Migration] = &[Migration {
    version: 1,
    sql: SCHEMA_V1_SQL,
}];

impl Database {
    /// 打开（或首次创建）文件型 SQLite 数据库，配置 PRAGMA 并自动执行增量迁移。
    pub fn open(db_path: PathBuf) -> Result<Self, String> {
        if let Some(parent) = db_path.parent() {
            fs::create_dir_all(parent).map_err(|e| format!("创建数据库目录失败：{}", e))?;
        }
        let mut conn = Connection::open(&db_path)
            .map_err(|e| format!("打开本地 SQLite 数据库失败：{}", e))?;
        configure_connection(&conn, false)?;
        apply_migrations(&mut conn)?;
        Ok(Self {
            db_path: Some(db_path),
            conn: Arc::new(Mutex::new(conn)),
        })
    }

    /// 打开内存型 SQLite 数据库（主要用于单元测试）。
    pub fn open_in_memory() -> Result<Self, String> {
        let mut conn =
            Connection::open_in_memory().map_err(|e| format!("创建内存 SQLite 失败：{}", e))?;
        configure_connection(&conn, true)?;
        apply_migrations(&mut conn)?;
        Ok(Self {
            db_path: None,
            conn: Arc::new(Mutex::new(conn)),
        })
    }

    pub fn path(&self) -> Option<&Path> {
        self.db_path.as_deref()
    }

    /// 同步执行只读查询（供启动迁移等同步路径使用）。
    pub fn read_sync<T, F>(&self, f: F) -> Result<T, String>
    where
        F: FnOnce(&Connection) -> Result<T, String>,
    {
        let conn = self
            .conn
            .lock()
            .map_err(|_| "数据库互斥锁已被污染，无法读取".to_string())?;
        f(&conn)
    }

    /// 同步执行 `BEGIN IMMEDIATE` 写事务（自动提交，出错回滚）。
    pub fn write_tx_sync<T, F>(&self, f: F) -> Result<T, String>
    where
        F: FnOnce(&Transaction<'_>) -> Result<T, String>,
    {
        let mut conn = self
            .conn
            .lock()
            .map_err(|_| "数据库互斥锁已被污染，无法写入".to_string())?;
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|e| format!("开启数据库写事务失败：{}", e))?;
        let result = f(&tx)?;
        tx.commit()
            .map_err(|e| format!("提交数据库写事务失败：{}", e))?;
        Ok(result)
    }

    /// 在 Tokio 阻塞线程池中执行只读查询。
    pub async fn read<T, F>(&self, f: F) -> Result<T, String>
    where
        T: Send + 'static,
        F: FnOnce(&Connection) -> Result<T, String> + Send + 'static,
    {
        let conn = Arc::clone(&self.conn);
        tokio::task::spawn_blocking(move || {
            let guard = conn
                .lock()
                .map_err(|_| "数据库互斥锁已被污染，无法读取".to_string())?;
            f(&guard)
        })
        .await
        .map_err(|e| format!("数据库读取任务异常中断：{}", e))?
    }

    /// 在 Tokio 阻塞线程池中执行 `BEGIN IMMEDIATE` 写事务。
    pub async fn write_tx<T, F>(&self, f: F) -> Result<T, String>
    where
        T: Send + 'static,
        F: FnOnce(&Transaction<'_>) -> Result<T, String> + Send + 'static,
    {
        let conn = Arc::clone(&self.conn);
        tokio::task::spawn_blocking(move || {
            let mut guard = conn
                .lock()
                .map_err(|_| "数据库互斥锁已被污染，无法写入".to_string())?;
            let tx = guard
                .transaction_with_behavior(TransactionBehavior::Immediate)
                .map_err(|e| format!("开启数据库写事务失败：{}", e))?;
            let result = f(&tx)?;
            tx.commit()
                .map_err(|e| format!("提交数据库写事务失败：{}", e))?;
            Ok(result)
        })
        .await
        .map_err(|e| format!("数据库写入任务异常中断：{}", e))?
    }

    /// 读取系统内部元表 `app_meta` 指定键值。
    pub fn get_meta_sync(&self, key: &str) -> Result<Option<String>, String> {
        self.read_sync(|conn| get_meta_on_conn(conn, key))
    }

    /// 采集脱敏数据库摘要（表非空计数、总行数、文件体积与 Schema 版本），不含业务内容。
    pub async fn storage_summary(&self) -> DbStorageSummary {
        let db_path = self.db_path.clone();
        let conn = Arc::clone(&self.conn);
        tokio::task::spawn_blocking(move || {
            let db_size_bytes = db_path
                .as_deref()
                .and_then(|p| fs::metadata(p).ok())
                .map(|m| m.len())
                .unwrap_or(0);

            let Ok(guard) = conn.lock() else {
                return DbStorageSummary {
                    schema_version: 0,
                    db_size_bytes,
                    non_empty_tables: 0,
                    total_business_rows: 0,
                };
            };

            let schema_version = query_user_version(&guard).unwrap_or(0);
            let mut non_empty_tables = 0usize;
            let mut total_business_rows = 0usize;

            for table in ALL_BUSINESS_TABLES
                .iter()
                .chain(USER_ASSET_TABLES.iter())
            {
                let sql = format!("SELECT COUNT(*) FROM {}", table);
                if let Ok(count) = guard.query_row(&sql, [], |row| row.get::<_, i64>(0)) {
                    let rows = count.max(0) as usize;
                    if rows > 0 {
                        non_empty_tables += 1;
                        total_business_rows = total_business_rows.saturating_add(rows);
                    }
                }
            }

            DbStorageSummary {
                schema_version,
                db_size_bytes,
                non_empty_tables,
                total_business_rows,
            }
        })
        .await
        .unwrap_or_default()
    }

    /// 安全清空全部业务表数据（保留 `app_meta` 迁移标记），并执行 WAL checkpoint 与 `VACUUM`
    /// 以彻底回收空间、擦除磁盘已删页并避免 Windows/Android 删除打开中文件句柄冲突。
    /// 返回本次实际清除了数据的非空业务表数量。
    pub async fn clear_all_business_data(&self) -> Result<usize, String> {
        let conn = Arc::clone(&self.conn);
        tokio::task::spawn_blocking(move || {
            let mut guard = conn
                .lock()
                .map_err(|_| "数据库互斥锁已被污染，无法清空数据".to_string())?;

            let cleared_tables = {
                let tx = guard
                    .transaction_with_behavior(TransactionBehavior::Immediate)
                    .map_err(|e| format!("开启清空数据事务失败：{}", e))?;
                let mut touched = 0usize;
                for table in ALL_BUSINESS_TABLES
                    .iter()
                    .chain(USER_ASSET_TABLES.iter())
                {
                    let sql = format!("DELETE FROM {}", table);
                    let deleted = tx
                        .execute(&sql, [])
                        .map_err(|e| format!("清空数据表 {} 失败：{}", table, e))?;
                    if deleted > 0 {
                        touched += 1;
                    }
                }
                tx.commit()
                    .map_err(|e| format!("提交清空数据事务失败：{}", e))?;
                touched
            };

            // 强制将 WAL 截断并重建主库文件页，彻底清理敏感残留并收缩磁盘占用。
            let _ = guard.execute_batch("PRAGMA wal_checkpoint(TRUNCATE); VACUUM;");
            Ok(cleared_tables)
        })
        .await
        .map_err(|e| format!("清空本地数据库任务异常中断：{}", e))?
    }
}

pub fn get_meta_on_conn(conn: &Connection, key: &str) -> Result<Option<String>, String> {
    conn.query_row("SELECT value FROM app_meta WHERE key = ?1", [key], |row| {
        row.get::<_, String>(0)
    })
    .optional()
    .map_err(|e| format!("读取系统元表失败（key={}）：{}", key, e))
}

pub fn set_meta_on_tx(
    tx: &Transaction<'_>,
    key: &str,
    value: &str,
    updated_at: &str,
) -> Result<(), String> {
    tx.execute(
        "INSERT INTO app_meta (key, value, updated_at)
         VALUES (?1, ?2, ?3)
         ON CONFLICT(key) DO UPDATE SET
           value = excluded.value,
           updated_at = excluded.updated_at",
        rusqlite::params![key, value, updated_at],
    )
    .map_err(|e| format!("写入系统元表失败（key={}）：{}", key, e))?;
    Ok(())
}

fn configure_connection(conn: &Connection, in_memory: bool) -> Result<(), String> {
    let pragmas = if in_memory {
        "PRAGMA foreign_keys = ON;
         PRAGMA busy_timeout = 5000;
         PRAGMA temp_store = MEMORY;"
    } else {
        "PRAGMA foreign_keys = ON;
         PRAGMA journal_mode = WAL;
         PRAGMA synchronous = NORMAL;
         PRAGMA busy_timeout = 5000;
         PRAGMA temp_store = MEMORY;
         PRAGMA cache_size = -8000;"
    };
    conn.execute_batch(pragmas)
        .map_err(|e| format!("配置 SQLite PRAGMA 参数失败：{}", e))
}

fn query_user_version(conn: &Connection) -> Result<u32, String> {
    conn.query_row("PRAGMA user_version", [], |row| row.get::<_, u32>(0))
        .map_err(|e| format!("读取数据库 Schema 版本失败：{}", e))
}

fn apply_migrations(conn: &mut Connection) -> Result<(), String> {
    let current = query_user_version(conn)?;
    if current > CURRENT_SCHEMA_VERSION {
        return Err(format!(
            "本地数据库版本（v{}）高于当前应用支持版本（v{}），请升级应用后重试",
            current, CURRENT_SCHEMA_VERSION
        ));
    }

    for migration in MIGRATIONS {
        if migration.version <= current {
            continue;
        }
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|e| format!("开启数据库迁移事务 v{} 失败：{}", migration.version, e))?;
        tx.execute_batch(migration.sql)
            .map_err(|e| format!("执行数据库迁移脚本 v{} 失败：{}", migration.version, e))?;
        tx.pragma_update(None, "user_version", migration.version)
            .map_err(|e| format!("更新数据库版本号至 v{} 失败：{}", migration.version, e))?;
        tx.commit()
            .map_err(|e| format!("提交数据库迁移事务 v{} 失败：{}", migration.version, e))?;
    }

    Ok(())
}

const SCHEMA_V1_SQL: &str = r#"
-- =====================================================================
-- 0. 系统元表
-- =====================================================================
CREATE TABLE IF NOT EXISTS app_meta (
    key        TEXT PRIMARY KEY,
    value      TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

-- =====================================================================
-- 1. 个人中心与多账号（account）
-- =====================================================================
CREATE TABLE IF NOT EXISTS accounts (
    provider_id        TEXT PRIMARY KEY,
    status             TEXT NOT NULL,
    account_identifier TEXT,
    display_name       TEXT,
    class_name         TEXT,
    major_name         TEXT,
    last_verified_at   TEXT,
    status_detail      TEXT,
    clear_webview_next INTEGER NOT NULL DEFAULT 0,
    updated_at         TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS account_sub_sessions (
    provider_id TEXT NOT NULL REFERENCES accounts(provider_id) ON DELETE CASCADE,
    service_id  TEXT NOT NULL,
    label       TEXT NOT NULL,
    host        TEXT NOT NULL,
    status      TEXT NOT NULL,
    detail      TEXT,
    sort_order  INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (provider_id, service_id)
);

-- =====================================================================
-- 2. 课表与学期设置（schedule）
-- =====================================================================
CREATE TABLE IF NOT EXISTS schedule_settings (
    id                      INTEGER PRIMARY KEY CHECK (id = 1),
    academic_year           TEXT,
    term_code               TEXT,
    semester_label          TEXT,
    semester_start_date     TEXT,
    total_weeks             INTEGER NOT NULL DEFAULT 18,
    current_week_override   INTEGER,
    show_weekend            INTEGER NOT NULL DEFAULT 1,
    show_non_current_week   INTEGER NOT NULL DEFAULT 0,
    morning_sections        INTEGER NOT NULL DEFAULT 4,
    afternoon_sections      INTEGER NOT NULL DEFAULT 4,
    evening_sections        INTEGER NOT NULL DEFAULT 4,
    week_start_day          INTEGER NOT NULL DEFAULT 1,
    uniform_period_duration INTEGER NOT NULL DEFAULT 0,
    period_duration_minutes INTEGER NOT NULL DEFAULT 45,
    updated_at              TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS schedule_period_times (
    section    INTEGER PRIMARY KEY,
    start_time TEXT NOT NULL,
    end_time   TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS schedule_sync_meta (
    id             INTEGER PRIMARY KEY CHECK (id = 1),
    academic_year  TEXT,
    term_code      TEXT,
    semester_label TEXT,
    last_synced_at TEXT
);

CREATE TABLE IF NOT EXISTS schedule_courses (
    source            TEXT NOT NULL CHECK (source IN ('jwxt', 'local')),
    course_id         TEXT NOT NULL,
    name              TEXT NOT NULL,
    teacher           TEXT,
    location          TEXT,
    campus            TEXT,
    course_code       TEXT,
    course_mark       TEXT,
    course_mark_label TEXT,
    credits           TEXT,
    course_nature     TEXT,
    teaching_class    TEXT,
    weekday           INTEGER NOT NULL,
    start_section     INTEGER NOT NULL,
    end_section       INTEGER NOT NULL,
    weeks_json        TEXT NOT NULL,
    weeks_mask        INTEGER NOT NULL DEFAULT 0,
    weeks_text        TEXT,
    note              TEXT,
    sort_order        INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (source, course_id)
);

CREATE INDEX IF NOT EXISTS idx_schedule_courses_weekday
    ON schedule_courses(source, weekday, start_section);

CREATE TABLE IF NOT EXISTS schedule_unscheduled_courses (
    course_id   TEXT PRIMARY KEY,
    name        TEXT NOT NULL,
    teacher     TEXT,
    weeks_text  TEXT,
    credits     TEXT,
    campus      TEXT,
    category    TEXT,
    description TEXT,
    sort_order  INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS schedule_hidden_courses (
    course_id TEXT PRIMARY KEY,
    hidden_at TEXT NOT NULL
);

-- =====================================================================
-- 3. 教务考试安排（exams）
-- =====================================================================
CREATE TABLE IF NOT EXISTS exam_sync_scopes (
    academic_year  TEXT NOT NULL,
    term_code      TEXT NOT NULL,
    exam_type_id   TEXT NOT NULL DEFAULT '',
    semester_label TEXT,
    last_synced_at TEXT,
    PRIMARY KEY (academic_year, term_code, exam_type_id)
);

CREATE TABLE IF NOT EXISTS exam_items (
    academic_year  TEXT NOT NULL,
    term_code      TEXT NOT NULL,
    exam_type_id   TEXT NOT NULL DEFAULT '',
    exam_id        TEXT NOT NULL,
    course_name    TEXT NOT NULL,
    exam_name      TEXT NOT NULL,
    starts_at      TEXT NOT NULL,
    ends_at        TEXT NOT NULL,
    location       TEXT,
    campus         TEXT,
    exam_method    TEXT,
    retake_flag    TEXT,
    course_code    TEXT,
    teaching_class TEXT,
    college        TEXT,
    note           TEXT,
    sort_order     INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (academic_year, term_code, exam_type_id, exam_id),
    FOREIGN KEY (academic_year, term_code, exam_type_id)
        REFERENCES exam_sync_scopes(academic_year, term_code, exam_type_id)
        ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_exam_items_starts_at
    ON exam_items(starts_at);

-- =====================================================================
-- 4. 宿舍电费（electricity）
-- =====================================================================
CREATE TABLE IF NOT EXISTS electricity_preferences (
    id                 INTEGER PRIMARY KEY CHECK (id = 1),
    custom_room_alias  TEXT,
    tariff_cny_per_kwh REAL,
    updated_at         TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS electricity_summary (
    id                     INTEGER PRIMARY KEY CHECK (id = 1),
    room_label             TEXT,
    remaining_kwh          REAL,
    avg_daily_kwh          REAL,
    estimated_days_left    INTEGER,
    predicted_depletion_at TEXT,
    total_used_kwh         REAL,
    total_recharged_kwh    REAL,
    latest_reading_date    TEXT,
    last_synced_at         TEXT
);

CREATE TABLE IF NOT EXISTS electricity_usage_records (
    record_id         TEXT PRIMARY KEY,
    date              TEXT NOT NULL,
    kind              TEXT NOT NULL,
    delta_kwh         REAL NOT NULL,
    balance_after_kwh REAL NOT NULL,
    sort_order        INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_electricity_usage_date
    ON electricity_usage_records(date DESC, sort_order ASC);

CREATE TABLE IF NOT EXISTS electricity_recharge_records (
    record_id  TEXT PRIMARY KEY,
    timestamp  TEXT NOT NULL,
    amount_cny REAL NOT NULL,
    room       TEXT NOT NULL,
    status     TEXT NOT NULL,
    sort_order INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_electricity_recharge_ts
    ON electricity_recharge_records(timestamp DESC, sort_order ASC);

-- =====================================================================
-- 5. 学习通待办任务（tasks）
-- =====================================================================
CREATE TABLE IF NOT EXISTS task_sync_meta (
    sync_scope          TEXT PRIMARY KEY CHECK (sync_scope IN ('near', 'full')),
    cache_generate_time TEXT,
    last_synced_at      TEXT,
    failed_courses      INTEGER,
    sync_warning        TEXT
);

CREATE TABLE IF NOT EXISTS task_items (
    sync_scope      TEXT NOT NULL CHECK (sync_scope IN ('near', 'full')),
    task_id         TEXT NOT NULL,
    event_type      TEXT NOT NULL,
    title           TEXT NOT NULL,
    course_name     TEXT,
    course_id       TEXT,
    source_provider TEXT NOT NULL,
    due_at          TEXT,
    time_range      TEXT,
    remain_hint     TEXT,
    question_num    INTEGER,
    action_url      TEXT,
    status          TEXT NOT NULL,
    sort_order      INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (sync_scope, task_id)
);

CREATE INDEX IF NOT EXISTS idx_task_items_scope_due
    ON task_items(sync_scope, status, due_at);

CREATE INDEX IF NOT EXISTS idx_task_items_course
    ON task_items(course_id);

CREATE TABLE IF NOT EXISTS task_ignored_tasks (
    task_id      TEXT PRIMARY KEY,
    aggregate_id INTEGER,
    title        TEXT NOT NULL,
    course_name  TEXT,
    course_id    TEXT,
    event_type   TEXT,
    due_at       TEXT,
    ignored_at   TEXT NOT NULL,
    sort_order   INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS task_ignored_courses (
    course_key  TEXT PRIMARY KEY,
    course_id   TEXT,
    course_name TEXT NOT NULL,
    ignored_at  TEXT NOT NULL,
    sort_order  INTEGER NOT NULL DEFAULT 0
);

-- =====================================================================
-- 6. 图书馆固定座位（library_seat）
-- =====================================================================
CREATE TABLE IF NOT EXISTS library_my_seat (
    id                      INTEGER PRIMARY KEY CHECK (id = 1),
    has_seat                INTEGER NOT NULL DEFAULT 0,
    zone                    TEXT,
    subarea                 TEXT,
    seat_number             TEXT,
    seat_label              TEXT,
    seat_id                 TEXT,
    start_time              TEXT,
    days_since_start        INTEGER,
    total_attendance_days   INTEGER,
    absence_days            INTEGER,
    remaining_absence_quota INTEGER,
    attendance_target_days  INTEGER NOT NULL DEFAULT 22,
    cycle_total_days        INTEGER NOT NULL DEFAULT 30,
    check_in_time           TEXT,
    checked_in_today        INTEGER NOT NULL DEFAULT 0,
    my_seat_synced_at       TEXT,
    last_selected_zone      TEXT,
    cache_last_synced_at    TEXT
);

CREATE TABLE IF NOT EXISTS library_zones (
    zone            TEXT PRIMARY KEY,
    building        TEXT NOT NULL,
    available_count INTEGER NOT NULL DEFAULT 0,
    total_count     INTEGER NOT NULL DEFAULT 0,
    fetched_at      TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS library_seats (
    zone        TEXT NOT NULL REFERENCES library_zones(zone) ON DELETE CASCADE,
    seat_id     TEXT NOT NULL,
    building    TEXT NOT NULL,
    subarea     TEXT NOT NULL,
    desk        TEXT NOT NULL,
    seat_number TEXT NOT NULL,
    status      TEXT NOT NULL,
    PRIMARY KEY (zone, seat_id)
);

CREATE INDEX IF NOT EXISTS idx_library_seats_zone_status
    ON library_seats(zone, status);

CREATE INDEX IF NOT EXISTS idx_library_seats_lookup
    ON library_seats(zone, subarea, seat_number);
"#;
