use rand::Rng;
use rusqlite::{params, Connection, OptionalExtension, Transaction, TransactionBehavior};
use sha2::{Digest, Sha256};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use crate::shared::time::now_iso_shanghai;

/// v0.3.0 全新洁净本地 SQLite 主数据库文件名（落盘于 `<app_data_dir>/profile/data/superwzbc_v3.db`）。
/// 旧版 `superwzbc.db` 原样保留不自动删除。
pub const DB_FILENAME: &str = "superwzbc_v3.db";

/// 仅用于 superwzbc_v3.db，独立于旧版 superwzbc.db 的版本序列。
pub const CURRENT_SCHEMA_VERSION: u32 = 3;
const SCHEMA: &str = include_str!("schema.sql");

/// 默认访客数据空间标识。
pub const DEFAULT_OWNER_SPACE_ID: &str = "local";

/// 校园账号本地缓存与凭证状态表（仅清除本机校园会话/明细，绝不触碰云端副本和个人学习资产）。
pub const ACCOUNT_CACHE_TABLES: &[&str] = &[
    "account_sub_sessions",
    "accounts",
    "schedule_pending_diffs",
    "schedule_attempts",
    "task_local_actions",
    "electricity_summary",
    "electricity_usage_records",
    "electricity_recharge_records",
    "library_seats",
    "library_zones",
    "library_my_seat",
];

/// 用户长期学习资产表（按子表在前、父表在后排序）。
pub const USER_ASSET_TABLES: &[&str] = &[
    "qb_practice_slots",
    "qb_review_logs",
    "qb_exam_items",
    "qb_exam_sessions",
    "qb_practice_sessions",
    "qb_learning_events",
    "qb_question_states",
    "qb_bank_exam_links",
    "qb_questions",
    "qb_banks",
];

/// Layer B 全部可同步业务表清单（不含任何认证凭证/Cookie/Token/action_url/房号/充值流水）。
pub const LAYER_B_SYNC_TABLES: &[&str] = &[
    "app_preferences",
    "campus_snapshots",
    "schedule_settings",
    "schedule_period_times",
    "schedule_terms",
    "schedule_courses",
    "schedule_unscheduled_courses",
    "schedule_hidden_courses",
    "exam_terms",
    "exam_items",
    "task_sync_meta",
    "task_items",
    "task_ignored_tasks",
    "task_ignored_courses",
    "countdown_items",
    "qb_banks",
    "qb_questions",
    "qb_bank_exam_links",
    "qb_learning_events",
    "qb_question_states",
    "qb_exam_sessions",
    "qb_exam_items",
];

/// 用于诊断日志摘要与「清除全部本地数据」扫描的全部非题库业务表（按子表在前、父表在后排序）。
pub const ALL_BUSINESS_TABLES: &[&str] = &[
    "account_sub_sessions",
    "accounts",
    "cloud_sessions",
    "local_fetch_logs",
    "sync_outbox",
    "sync_conflicts",
    "sync_state",
    "schedule_pending_diffs",
    "schedule_attempts",
    "schedule_period_times",
    "schedule_settings",
    "schedule_terms",
    "schedule_courses",
    "schedule_unscheduled_courses",
    "schedule_hidden_courses",
    "exam_items",
    "exam_terms",
    "electricity_preferences",
    "electricity_summary",
    "electricity_usage_records",
    "electricity_recharge_records",
    "task_local_actions",
    "task_items",
    "task_sync_meta",
    "task_ignored_tasks",
    "task_ignored_courses",
    "library_seats",
    "library_zones",
    "library_my_seat",
    "campus_snapshots",
    "app_preferences",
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

            for table in ALL_BUSINESS_TABLES.iter().chain(USER_ASSET_TABLES.iter()) {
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

    /// 安全清空业务表数据（仅操作当前数据库），并执行 WAL checkpoint 与 `VACUUM`。
    /// 当 `include_user_assets` 为 `false` 时默认保护 `USER_ASSET_TABLES`（题库与学习事件）。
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
                // 切回访客数据空间
                let now = now_iso_shanghai();
                let _ = tx.execute(
                    "UPDATE local_runtime_state SET active_owner_space_id = ?1, updated_at = ?2 WHERE id = 1",
                    params![DEFAULT_OWNER_SPACE_ID, now],
                );
                tx.commit()
                    .map_err(|e| format!("提交清空数据事务失败：{}", e))?;
                touched
            };

            let _ = guard.execute_batch("PRAGMA wal_checkpoint(TRUNCATE); VACUUM;");
            Ok(cleared_tables)
        })
        .await
        .map_err(|e| format!("清空本地数据库任务异常中断：{}", e))?
    }
}

/// 读取当前激活的数据空间 ID（访客模式为 `"local"`，云端登录后为 `"user:<userId>"`）。
pub fn active_owner_space_id(conn: &Connection) -> Result<String, String> {
    let found: Option<String> = conn
        .query_row(
            "SELECT active_owner_space_id FROM local_runtime_state WHERE id = 1",
            [],
            |row| row.get(0),
        )
        .optional()
        .map_err(|e| format!("读取当前数据空间失败：{}", e))?;
    Ok(found
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| DEFAULT_OWNER_SPACE_ID.to_string()))
}

/// 读取当前设备的稳定随机 Device ID（仅用于操作归属和模拟考写入权，不包含硬件指纹）。
pub fn local_device_id(conn: &Connection) -> Result<String, String> {
    let found: Option<String> = conn
        .query_row(
            "SELECT device_id FROM local_runtime_state WHERE id = 1",
            [],
            |row| row.get(0),
        )
        .optional()
        .map_err(|e| format!("读取设备标识失败：{}", e))?;
    Ok(found.unwrap_or_else(|| "dev_default".to_string()))
}

/// 切换当前活跃数据空间（并冻结旧空间的待同步队列，防止跨账号错传）。
pub fn switch_owner_space_on_tx(
    tx: &Transaction<'_>,
    new_space_id: &str,
) -> Result<String, String> {
    let old_space = active_owner_space_id(tx)?;
    let now = now_iso_shanghai();
    if old_space != new_space_id {
        tx.execute(
            "UPDATE sync_outbox SET status = 'frozen', updated_at = ?1
             WHERE owner_space_id = ?2 AND status IN ('pending', 'failed')",
            params![&now, &old_space],
        )
        .map_err(|e| format!("冻结旧空间同步队列失败：{}", e))?;
        tx.execute(
            "UPDATE sync_outbox SET status = 'pending', updated_at = ?1
             WHERE owner_space_id = ?2 AND status = 'frozen'",
            params![&now, new_space_id],
        )
        .map_err(|e| format!("恢复目标空间同步队列失败：{}", e))?;
    }
    tx.execute(
        "UPDATE local_runtime_state SET active_owner_space_id = ?1, updated_at = ?2 WHERE id = 1",
        params![new_space_id, &now],
    )
    .map_err(|e| format!("切换当前数据空间失败：{}", e))?;
    ensure_sync_state_row(tx, new_space_id)?;
    Ok(old_space)
}

/// 确保目标空间在 `sync_state` 中存在记录，并分配随机错峰自动同步分钟数（00:10..=02:40 北京时间）。
pub fn ensure_sync_state_row(tx: &Transaction<'_>, space_id: &str) -> Result<(), String> {
    let mut rng = rand::thread_rng();
    let window_minute: i64 = rng.gen_range(10..=160);
    let now = now_iso_shanghai();
    tx.execute(
        "INSERT OR IGNORE INTO sync_state (
             owner_space_id, cloud_version, auto_sync_window_minute, campus_switch_paused, updated_at
         ) VALUES (?1, 0, ?2, 0, ?3)",
        params![space_id, window_minute, now],
    )
    .map_err(|e| format!("初始化同步状态记录失败：{}", e))?;
    Ok(())
}

/// 生成本机临时教务会话防篡改校验摘要（仅用于本机并发抓课表时确认未切换校园学号，严禁落盘进 Layer B 或上传云端）。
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

fn generate_random_device_id() -> String {
    let mut rng = rand::thread_rng();
    let bytes: [u8; 12] = rng.gen();
    let hex: String = bytes.iter().map(|b| format!("{:02x}", b)).collect();
    format!("dev_{}", hex)
}

fn seed_default_runtime_and_policies(tx: &Transaction<'_>) -> Result<(), String> {
    let now = now_iso_shanghai();
    let device_id = generate_random_device_id();
    tx.execute(
        "INSERT OR IGNORE INTO local_runtime_state (id, active_owner_space_id, device_id, updated_at)
         VALUES (1, ?1, ?2, ?3)",
        params![DEFAULT_OWNER_SPACE_ID, device_id, &now],
    )
    .map_err(|e| format!("初始化本机运行状态失败：{}", e))?;

    ensure_sync_state_row(tx, DEFAULT_OWNER_SPACE_ID)?;

    // 仅补齐缺失的策略。教务短会话默认不自动访问，保留已有用户选择。
    let defaults: &[(&str, &str, Option<i64>)] = &[
        ("account_session_check", "daily_first_open", None),
        ("schedule", "off", None),
        ("exams", "off", None),
        ("electricity", "daily_first_login", None),
        ("library_seat", "daily_first_login", None),
        ("tasks_full", "daily_first_open", None),
    ];
    for &(module_id, frequency, interval_minutes) in defaults {
        tx.execute(
            "INSERT OR IGNORE INTO local_fetch_policies (
                 module_id, frequency, interval_minutes, enabled, updated_at
             ) VALUES (?1, ?2, ?3, ?4, ?5)",
            params![module_id, frequency, interval_minutes, frequency != "off", &now],
        )
        .map_err(|e| format!("初始化默认同步策略 {} 失败：{}", module_id, e))?;
    }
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

fn initialize_schema(conn: &mut Connection) -> Result<(), String> {
    let tx = conn
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(|e| format!("无法启动数据库初始化：{e}"))?;
    let version = query_user_version(&tx)?;
    let mut effective_version = version;
    if effective_version == 1 {
        // v1 的跳转链接没有账号归属。仅迁移能唯一匹配本机实时任务的记录，
        // 同一编号出现在多个空间时等待下次刷新重建，避免串用其他账号的链接。
        tx.execute_batch(
            "ALTER TABLE task_local_actions RENAME TO task_local_actions_v1;
             CREATE TABLE task_local_actions (
                 owner_space_id TEXT NOT NULL DEFAULT 'local',
                 sync_scope TEXT NOT NULL CHECK (sync_scope = 'full'),
                 task_id TEXT NOT NULL,
                 action_url TEXT NOT NULL,
                 PRIMARY KEY (owner_space_id, sync_scope, task_id)
             );
             INSERT INTO task_local_actions (owner_space_id, sync_scope, task_id, action_url)
             SELECT MIN(t.owner_space_id), a.sync_scope, a.task_id, a.action_url
             FROM task_local_actions_v1 a
             JOIN task_items t ON t.sync_scope = a.sync_scope AND t.task_id = a.task_id
             WHERE t.origin = 'live'
             GROUP BY a.sync_scope, a.task_id HAVING COUNT(*) = 1;
             DROP TABLE task_local_actions_v1;",
        )
        .map_err(|e| format!("迁移本机任务链接失败：{e}"))?;
        effective_version = 2;
    }
    if effective_version == 2 {
        // v3 为 qb_banks 增加可空官方题库来源元数据列，支持跨设备/跨空间精确判断云题库版本与更新。
        tx.execute_batch(
            "ALTER TABLE qb_banks ADD COLUMN official_item_id TEXT;
             ALTER TABLE qb_banks ADD COLUMN official_version INTEGER;
             ALTER TABLE qb_banks ADD COLUMN official_content_sha256 TEXT;",
        )
        .map_err(|e| format!("迁移官方题库元数据列失败：{e}"))?;
        effective_version = 3;
    }
    if effective_version == 0
        && tx
            .query_row(
                "SELECT NOT EXISTS(SELECT 1 FROM sqlite_schema WHERE name NOT GLOB 'sqlite_*')",
                [],
                |r| r.get::<_, bool>(0),
            )
            .map_err(|e| e.to_string())?
    {
        tx.execute_batch(SCHEMA)
            .map_err(|e| format!("初始化 v0.3.10 数据库失败：{e}"))?;
    } else if effective_version != CURRENT_SCHEMA_VERSION {
        return Err(format!(
            "当前 v0.3.10 数据目录包含不兼容的数据库版本 v{version}，原文件已保留"
        ));
    }
    seed_default_runtime_and_policies(&tx)?;
    crate::features::question_bank::repository::study_history::migrate_local_spaces(&tx)?;
    tx.execute_batch(
        "DELETE FROM task_items WHERE sync_scope <> 'full';
         DELETE FROM task_local_actions WHERE sync_scope <> 'full';
         DELETE FROM task_sync_meta WHERE sync_scope <> 'full';
         DELETE FROM local_fetch_policies WHERE module_id = 'tasks_near';
         DELETE FROM local_fetch_logs WHERE module_id = 'tasks_near';",
    )
    .map_err(|e| format!("清理已移除的临近待办数据失败：{e}"))?;
    if version != CURRENT_SCHEMA_VERSION {
        tx.pragma_update(None, "user_version", CURRENT_SCHEMA_VERSION)
            .map_err(|e| e.to_string())?;
    }
    tx.commit()
        .map_err(|e| format!("提交数据库初始化失败：{e}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn clean_schema_initializes_and_isolates_privacy_fields() {
        let db = Database::open_in_memory().expect("open clean db");
        db.read_sync(|conn| {
            assert_eq!(query_user_version(conn)?, CURRENT_SCHEMA_VERSION);
            assert_eq!(active_owner_space_id(conn)?, "local");
            assert!(local_device_id(conn)?.starts_with("dev_"));

            // 校验 Layer B 业务表不含任何 account_key / action_url / course_name 历史列
            let task_cols: Vec<String> = conn
                .prepare("PRAGMA table_info(task_items)")
                .unwrap()
                .query_map([], |r| r.get(1))
                .unwrap()
                .collect::<Result<_, _>>()
                .unwrap();
            assert!(!task_cols.iter().any(|c| c == "action_url"));

            let link_cols: Vec<String> = conn
                .prepare("PRAGMA table_info(qb_bank_exam_links)")
                .unwrap()
                .query_map([], |r| r.get(1))
                .unwrap()
                .collect::<Result<_, _>>()
                .unwrap();
            assert!(!link_cols.iter().any(|c| c == "account_key"));

            let bank_cols: Vec<String> = conn
                .prepare("PRAGMA table_info(qb_banks)")
                .unwrap()
                .query_map([], |r| r.get(1))
                .unwrap()
                .collect::<Result<_, _>>()
                .unwrap();
            assert!(!bank_cols.iter().any(|c| c == "course_name"));
            Ok(())
        })
        .expect("schema invariants hold");
    }

    #[test]
    fn soft_delete_reimport_and_fts5_exclusion_work_cleanly() {
        let db = Database::open_in_memory().expect("open clean v1 db");
        db.write_tx_sync(|tx| {
            let now = now_iso_shanghai();
            tx.execute(
                "INSERT INTO qb_banks (id, owner_space_id, name, created_at, updated_at)
                 VALUES ('b1', 'local', '马原', ?1, ?1)",
                [&now],
            )
            .map_err(|e| e.to_string())?;
            tx.execute(
                "INSERT INTO qb_questions (
                     id, owner_space_id, bank_id, question_type, stem, answer_json, fingerprint, created_at, updated_at
                 ) VALUES ('q1', 'local', 'b1', 'single_choice', '辩证唯物主义核心命题', '\"A\"', 'fp_1', ?1, ?1)",
                [&now],
            )
            .map_err(|e| e.to_string())?;
            // FTS 命中
            let hits: i64 = tx
                .query_row(
                    "SELECT COUNT(*) FROM qb_questions_fts WHERE qb_questions_fts MATCH '\"核心命题\"'",
                    [],
                    |r| r.get(0),
                )
                .map_err(|e| e.to_string())?;
            assert_eq!(hits, 1);

            // 追加一条学习事件（不应随删题丢失）
            tx.execute(
                "INSERT INTO qb_learning_events (
                     event_id, owner_space_id, device_id, bank_id, question_id, event_type, result, occurred_at
                 ) VALUES ('ev1', 'local', 'dev_1', 'b1', 'q1', 'answer', 'correct', ?1)",
                [&now],
            )
            .map_err(|e| e.to_string())?;

            // 软删除 q1 -> 从 FTS 中移除，但事件保留，且可重新导入相同 fingerprint 的新题 q2
            tx.execute(
                "UPDATE qb_questions SET deleted_at = ?1 WHERE id = 'q1'",
                [&now],
            )
            .map_err(|e| e.to_string())?;
            let hits_after: i64 = tx
                .query_row(
                    "SELECT COUNT(*) FROM qb_questions_fts WHERE qb_questions_fts MATCH '\"核心命题\"'",
                    [],
                    |r| r.get(0),
                )
                .map_err(|e| e.to_string())?;
            assert_eq!(hits_after, 0);

            tx.execute(
                "INSERT INTO qb_questions (
                     id, owner_space_id, bank_id, question_type, stem, answer_json, fingerprint, created_at, updated_at
                 ) VALUES ('q2', 'local', 'b1', 'single_choice', '辩证唯物主义核心命题', '\"A\"', 'fp_1', ?1, ?1)",
                [&now],
            )
            .map_err(|e| e.to_string())?;
            let events: i64 = tx
                .query_row("SELECT COUNT(*) FROM qb_learning_events", [], |r| r.get(0))
                .map_err(|e| e.to_string())?;
            assert_eq!(events, 1);
            Ok(())
        })
        .expect("soft delete and FTS5 test passed");
    }

    #[test]
    fn switching_owner_space_freezes_previous_outbox() {
        let db = Database::open_in_memory().expect("open clean v1 db");
        db.write_tx_sync(|tx| {
            let now = now_iso_shanghai();
            tx.execute(
                "INSERT INTO sync_outbox (
                     op_id, owner_space_id, lane, entity_type, entity_id, op_type, payload_json, created_at, updated_at
                 ) VALUES ('op1', 'local', 'full_backup', 'qb_bank', 'b1', 'upsert', '{}', ?1, ?1)",
                [&now],
            )
            .map_err(|e| e.to_string())?;
            switch_owner_space_on_tx(tx, "user:u_100")?;
            let status: String = tx
                .query_row("SELECT status FROM sync_outbox WHERE op_id = 'op1'", [], |r| {
                    r.get(0)
                })
                .map_err(|e| e.to_string())?;
            assert_eq!(status, "frozen");
            assert_eq!(active_owner_space_id(tx)?, "user:u_100");
            Ok(())
        })
        .expect("space isolation test passed");
    }

    #[test]
    fn cloud_replica_visible_without_campus_login_and_preserved_on_logout() {
        let db = Database::open_in_memory().expect("open clean v1 db");
        let now = now_iso_shanghai();
        db.write_tx_sync(|tx| {
            // 模拟新设备（未登录教务/学习通）从云端恢复课表副本与电费脱敏摘要副本
            tx.execute(
                "INSERT INTO schedule_terms (owner_space_id, academic_year, term_code, origin, semester_label, last_synced_at, updated_at)
                 VALUES ('local', '2026', '3', 'cloud_replica', '2026-2027 第1学期', ?1, ?1)",
                [&now],
            ).map_err(|e| e.to_string())?;
            tx.execute(
                "INSERT INTO schedule_courses (
                     owner_space_id, academic_year, term_code, source, origin, course_id,
                     name, weekday, start_section, end_section, weeks_json, weeks_mask, updated_at
                 ) VALUES ('local', '2026', '3', 'jwxt', 'cloud_replica', 'c_cloud', '高等数学', 1, 1, 2, '[1,2]', 3, ?1)",
                [&now],
            ).map_err(|e| e.to_string())?;
            tx.execute(
                "INSERT INTO schedule_courses (
                     owner_space_id, academic_year, term_code, source, origin, course_id,
                     name, weekday, start_section, end_section, weeks_json, weeks_mask, updated_at
                 ) VALUES ('local', '2026', '3', 'jwxt', 'live', 'c_live', '本机实时课', 2, 3, 4, '[1,2]', 3, ?1)",
                [&now],
            ).map_err(|e| e.to_string())?;
            tx.execute(
                "INSERT INTO campus_snapshots (owner_space_id, snapshot_type, origin, payload_json, synced_at, updated_at)
                 VALUES ('local', 'electricity_summary', 'cloud_replica', '{\"remainingKwh\":42.5,\"lastSyncedAt\":\"2026-12-22T08:00:00+08:00\"}', ?1, ?1)",
                [&now],
            ).map_err(|e| e.to_string())?;

            // 执行校园账号退出清理：仅清除 live 缓存，保留 cloud_replica
            crate::features::schedule::repository::clear_jwxt_cache_on_tx(tx)?;
            crate::features::electricity::repository::clear_cache_on_tx(tx)?;

            let cache = crate::features::schedule::repository::load_jwxt_cache_on_conn(tx, "local", "2026", "3")?
                .expect("cloud replica schedule must remain readable without campus login");
            assert_eq!(cache.courses.len(), 1);
            assert_eq!(cache.courses[0].id, "c_cloud");

            let elec = crate::features::electricity::repository::load_summary_on_conn(tx)?
                .expect("cloud replica electricity summary must remain readable");
            assert_eq!(elec.remaining_kwh, Some(42.5));
            assert!(elec.room_label.is_none());
            Ok(())
        })
        .expect("cloud replica visibility and logout preservation test passed");
    }
}
