use crate::shared::db::{Database, DB_FILENAME};
use crate::shared::http::HttpClient;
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
    // 登录已验证的在修课程供紧随其后的一次待办获取使用，仅保留在当前会话内存中。
    pub verified_courses: Option<(std::time::Instant, Vec<crate::features::tasks::parser::CourseCardRef>)>,
}

/// 全局应用共享状态：负责统一 SQLite 数据库引擎、加密 Cookie 保险库和复用 HTTP 客户端。
#[derive(Clone)]
pub struct AppState {
    pub base_dir: PathBuf,
    pub data_dir: PathBuf,
    pub db: Database,
    pub vault: CookieVault,
    pub http: HttpClient,
    pub(crate) schedule_updated: Option<Arc<dyn Fn(bool) + Send + Sync>>,
    pub(crate) schedule: Arc<Mutex<crate::features::schedule::service::Batch>>,
    pub(crate) sessions: Arc<Mutex<SessionVersions>>,
    /// 串行化云端写操作与账号切换，防止跨账号套用下载结果或回执。
    pub(crate) cloud_operation: Arc<Mutex<()>>,
    pub(crate) local_fetch_operation: Arc<Mutex<()>>,
}

impl AppState {
    pub fn new(base_dir: PathBuf) -> Result<Self, String> {
        let vault = CookieVault::new(&base_dir.join("profile"));
        Self::with_vault(base_dir, vault)
    }

    pub fn new_with_sealer(
        base_dir: PathBuf,
        sealer: Arc<dyn ByteSealer>,
    ) -> Result<Self, String> {
        let vault = CookieVault::with_sealer(&base_dir.join("profile"), sealer);
        Self::with_vault(base_dir, vault)
    }

    fn with_vault(base_dir: PathBuf, vault: CookieVault) -> Result<Self, String> {
        let data_dir = base_dir.join("profile").join("data");
        fs::create_dir_all(&data_dir).map_err(|e| format!("初始化数据目录失败：{}", e))?;
        let db = Database::open(data_dir.join(DB_FILENAME))?;
        let http = HttpClient::new()?;
        Ok(Self {
            base_dir,
            data_dir,
            db,
            vault,
            http,
            schedule_updated: None,
            schedule: Default::default(),
            sessions: Arc::new(Mutex::default()),
            cloud_operation: Arc::new(Mutex::new(())),
            local_fetch_operation: Arc::new(Mutex::new(())),
        })
    }

    /// 统计当前存在业务数据的非空 SQLite 表数量（仅返回计数，不含任何业务内容）。
    pub async fn count_data_tables(&self) -> usize {
        self.db.storage_summary().await.non_empty_tables
    }

    /// 仅清理当前数据目录中的业务表，默认保留学习资产。
    pub async fn clear_all_local_data(&self, include_user_assets: bool) -> Result<usize, String> {
        self.db.clear_all_business_data(include_user_assets).await
    }
}
