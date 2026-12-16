use crate::shared::db::{Database, DB_FILENAME};
use crate::shared::http::HttpClient;
use crate::shared::legacy_migration::migrate_legacy_json_if_needed;
use crate::shared::vault::{ByteSealer, CookieVault};
use std::fs;
use std::path::PathBuf;
use std::sync::Arc;
use tokio::sync::Mutex;

/// 只在切换会话和提交结果时加锁，网络请求期间不阻塞退出。
#[derive(Default)]
pub(crate) struct SessionVersions {
    pub portal: u64,
    pub chaoxing: u64,
}

/// 全局应用共享状态：负责统一 SQLite 数据库引擎、加密 Cookie 保险库和复用 HTTP 客户端。
#[derive(Clone)]
pub struct AppState {
    pub base_dir: PathBuf,
    pub data_dir: PathBuf,
    pub db: Database,
    pub vault: CookieVault,
    pub http: HttpClient,
    pub(crate) sessions: Arc<Mutex<SessionVersions>>,
}

impl AppState {
    pub fn new(base_dir: PathBuf) -> Result<Self, String> {
        let vault = CookieVault::new(&base_dir);
        Self::with_vault(base_dir, vault)
    }

    pub fn new_with_sealer(
        base_dir: PathBuf,
        sealer: Arc<dyn ByteSealer>,
    ) -> Result<Self, String> {
        let vault = CookieVault::with_sealer(&base_dir, sealer);
        Self::with_vault(base_dir, vault)
    }

    fn with_vault(base_dir: PathBuf, vault: CookieVault) -> Result<Self, String> {
        let data_dir = base_dir.join("data");
        fs::create_dir_all(&data_dir).map_err(|e| format!("初始化数据目录失败：{}", e))?;
        let db = Database::open(data_dir.join(DB_FILENAME))?;
        migrate_legacy_json_if_needed(&data_dir, &db)?;
        let http = HttpClient::new()?;
        Ok(Self {
            base_dir,
            data_dir,
            db,
            vault,
            http,
            sessions: Arc::new(Mutex::default()),
        })
    }

    /// 统计当前存在业务数据的非空 SQLite 表数量（仅返回计数，不含任何业务内容）。
    pub async fn count_data_tables(&self) -> usize {
        self.db.storage_summary().await.non_empty_tables
    }

    /// 清空 SQLite 业务表（保留迁移标记并执行 WAL checkpoint + VACUUM），
    /// 同时清理 `<app_data_dir>/data/` 下可能遗留的历史 `.json` / `.tmp` 文件（绝不删除正在打开的 `.db` 文件）。
    /// `include_user_assets` 为 `false` 时默认保留个人学习资产表（题库与刷题记录）。
    /// 返回已清理的非空业务表与遗留文件总数。
    pub async fn clear_all_local_data(&self, include_user_assets: bool) -> Result<usize, String> {
        let cleared_tables = self.db.clear_all_business_data(include_user_assets).await?;
        let cleared_stray_files = self.clear_stray_legacy_files()?;
        Ok(cleared_tables.saturating_add(cleared_stray_files))
    }

    fn clear_stray_legacy_files(&self) -> Result<usize, String> {
        if !self.data_dir.exists() {
            return Ok(0);
        }
        let entries = fs::read_dir(&self.data_dir)
            .map_err(|e| format!("读取本地数据目录失败：{}", e))?;
        let mut removed = 0usize;
        for entry in entries.flatten() {
            let path = entry.path();
            if !path.is_file() {
                continue;
            }
            let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
                continue;
            };
            // 保护主数据库文件及其 WAL/SHM 伴生文件，仅清扫历史遗留的 JSON 或临时文件。
            if name == DB_FILENAME
                || name.starts_with(&format!("{}-", DB_FILENAME))
                || name.ends_with(".db")
                || name.ends_with(".db-wal")
                || name.ends_with(".db-shm")
            {
                continue;
            }
            if name.ends_with(".json") || name.ends_with(".tmp") {
                fs::remove_file(&path)
                    .map_err(|e| format!("删除历史数据文件 {} 失败：{}", path.display(), e))?;
                removed += 1;
            }
        }
        Ok(removed)
    }
}
