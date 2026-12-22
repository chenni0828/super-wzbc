use sha2::{Digest, Sha256};
use rusqlite::{Connection, OptionalExtension, Transaction, TransactionBehavior};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

/// 本地 SQLite 主数据库文件名（落盘于 `<app_data_dir>/profile/data/superwzbc.db`）。
pub const DB_FILENAME: &str = "superwzbc.db";

pub const CURRENT_SCHEMA_VERSION: u32 = 10;
const SCHEMA: &str = include_str!("schema.sql");

/// 账号同步缓存表清单（随账号退出或全量清理删除）。
pub const ACCOUNT_CACHE_TABLES: &[&str] = &[
    "accounts",
    "account_sub_sessions",
    "schedule_changes", "schedule_attempts", "schedule_sync_meta",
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
    "schedule_timeline", "schedule_settings",
    "schedule_period_times",
    "schedule_courses",
    "schedule_hidden_courses",
    "electricity_preferences",
    "countdown_items",
];

/// 用户长期学习资产表清单（题库、作答记录、错题本、收藏夹、模拟考）。
/// 账号登出时永不清除；系统「清除本地所有数据」默认保留，仅在用户显式勾选时一并清空。
/// 按子表在前、父表在后排序，确保外键约束与 FTS5 触发器干净同步。
pub const USER_ASSET_TABLES: &[&str] = &[
    "qb_practice_slots",
    "qb_review_logs",
    "qb_exam_items",
    "qb_exam_sessions",
    "qb_practice_sessions",
    "qb_question_states",
    "qb_questions",
    "qb_bank_exam_links",
    "qb_banks",
];

/// 用于诊断日志摘要与「清除全部本地数据」扫描的全部业务表（按子表在前、父表在后排序）。
pub const ALL_BUSINESS_TABLES: &[&str] = &[
    "account_sub_sessions",
    "accounts",
    "schedule_period_times",
    "schedule_timeline", "schedule_settings",
    "schedule_changes", "schedule_attempts", "schedule_sync_meta",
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
    "countdown_items",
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

impl Database {
    /// 打开（或首次创建）文件型 SQLite 数据库，配置 PRAGMA 并校验数据库结构版本。
    pub fn open(db_path: PathBuf) -> Result<Self, String> {
        if let Some(parent) = db_path.parent() {
            fs::create_dir_all(parent).map_err(|e| format!("创建数据库目录失败：{}", e))?;
        }
        let mut conn = Connection::open(&db_path)
            .map_err(|e| format!("打开本地 SQLite 数据库失败：{}", e))?;
        configure_connection(&conn, false)?;
        initialize_schema(&mut conn)?;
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
        initialize_schema(&mut conn)?;
        Ok(Self {
            db_path: None,
            conn: Arc::new(Mutex::new(conn)),
        })
    }

    pub fn path(&self) -> Option<&Path> {
        self.db_path.as_deref()
    }

    /// 同步执行只读查询（供启动检查等同步路径使用）。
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

    /// 安全清空业务表数据（仅操作当前数据库），并执行 WAL checkpoint 与 `VACUUM`
    /// 以彻底回收空间、擦除磁盘已删页并避免 Windows/Android 删除打开中文件句柄冲突。
    /// 当 `include_user_assets` 为 `false` 时默认保护 `USER_ASSET_TABLES`（题库与刷题记录）。
    /// 返回本次实际清除了数据的非空业务表数量。
    pub async fn clear_all_business_data(&self, include_user_assets: bool) -> Result<usize, String> {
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
                for table in ALL_BUSINESS_TABLES.iter() {
                    let sql = format!("DELETE FROM {}", table);
                    let deleted = tx
                        .execute(&sql, [])
                        .map_err(|e| format!("清空数据表 {} 失败：{}", table, e))?;
                    if deleted > 0 {
                        touched += 1;
                    }
                }
                if include_user_assets {
                    for table in USER_ASSET_TABLES.iter() {
                        let sql = format!("DELETE FROM {}", table);
                        let deleted = tx
                            .execute(&sql, [])
                            .map_err(|e| format!("清空学习资产表 {} 失败：{}", table, e))?;
                        if deleted > 0 {
                            touched += 1;
                        }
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

pub fn portal_account_key(conn: &Connection) -> Result<Option<String>, String> {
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
            Sha256::digest(format!("superwzbc:portal:{}", id))
                .iter()
                .map(|byte| format!("{:02x}", byte))
                .collect()
        }))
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

fn initialize_schema(conn: &mut Connection) -> Result<(), String> {
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(|e| format!("无法启动数据库初始化：{e}"))?;
    let version = query_user_version(&tx)?;
    if version == CURRENT_SCHEMA_VERSION {
        return Ok(());
    }
    let mut current = version;
    if current == 7 {
        tx.execute_batch(
            "ALTER TABLE qb_banks ADD COLUMN daily_plan_mode TEXT NOT NULL DEFAULT 'auto' CHECK (daily_plan_mode IN ('auto', 'custom'));
             ALTER TABLE qb_banks ADD COLUMN exam_finish_buffer_days INTEGER NOT NULL DEFAULT 1;",
        )
        .map_err(|e| format!("迁移数据库 v7 -> v8 失败：{e}"))?;
        current = 8;
    }
    if current == 8 {
        tx.execute_batch(
            "CREATE TABLE IF NOT EXISTS countdown_items (
                 id                TEXT PRIMARY KEY,
                 title             TEXT NOT NULL,
                 target_date       TEXT NOT NULL,
                 category          TEXT NOT NULL DEFAULT 'life'
                                   CHECK (category IN ('study', 'holiday', 'life', 'anniversary')),
                 repeat_rule       TEXT NOT NULL DEFAULT 'none'
                                   CHECK (repeat_rule IN ('none', 'weekly', 'monthly', 'yearly')),
                 start_date        TEXT,
                 include_start_day INTEGER NOT NULL DEFAULT 0,
                 is_pinned         INTEGER NOT NULL DEFAULT 0,
                 note              TEXT,
                 source_exam_ref   TEXT,
                 created_at        TEXT NOT NULL,
                 updated_at        TEXT NOT NULL
             );
             CREATE INDEX IF NOT EXISTS idx_countdown_items_pin_date
                 ON countdown_items(is_pinned DESC, target_date ASC);",
        )
        .map_err(|e| format!("迁移数据库 v8 -> v9 失败：{e}"))?;
        current = 9;
    }
    if current == 9 {
        tx.execute_batch(include_str!("../features/schedule/migration.sql")).map_err(|e| format!("课表迁移失败：{e}"))?;
        tx.pragma_update(None, "user_version", CURRENT_SCHEMA_VERSION)
            .map_err(|e| e.to_string())?;
        tx.commit().map_err(|e| format!("提交数据库迁移失败：{e}"))?;
        return Ok(());
    }
    let empty: bool = tx.query_row(
        "SELECT NOT EXISTS(SELECT 1 FROM sqlite_schema WHERE name NOT GLOB 'sqlite_*')",
        [], |r| r.get(0),
    ).map_err(|e| e.to_string())?;
    if version != 0 || !empty {
        return Err(format!("当前数据目录包含不支持的数据库版本 v{version}，原文件已保留"));
    }
    tx.execute_batch(SCHEMA).map_err(|e| format!("初始化数据库失败：{e}"))?;
    tx.pragma_update(None, "user_version", CURRENT_SCHEMA_VERSION)
        .map_err(|e| e.to_string())?;
    tx.commit().map_err(|e| format!("提交数据库初始化失败：{e}"))
}
