use crate::shared::http::HttpClient;
use crate::shared::vault::{ByteSealer, CookieVault};
use serde::de::DeserializeOwned;
use serde::Serialize;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use tokio::sync::{Mutex, RwLock};

/// 只在切换会话和提交结果时加锁，网络请求期间不阻塞退出。
#[derive(Default)]
pub(crate) struct SessionVersions {
    pub portal: u64,
    pub chaoxing: u64,
}

/// 全局应用共享状态：负责数据目录读写、加密 Cookie 保险库和复用 HTTP 客户端。
#[derive(Clone)]
pub struct AppState {
    pub base_dir: PathBuf,
    pub data_dir: PathBuf,
    pub vault: CookieVault,
    pub http: HttpClient,
    pub(crate) sessions: Arc<Mutex<SessionVersions>>,
    io_lock: Arc<RwLock<()>>,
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
        let http = HttpClient::new()?;
        Ok(Self {
            base_dir,
            data_dir,
            vault,
            http,
            sessions: Arc::new(Mutex::default()),
            io_lock: Arc::new(RwLock::new(())),
        })
    }

    fn data_file_path(&self, filename: &str) -> PathBuf {
        self.data_dir.join(filename)
    }

    pub async fn read_json<T: DeserializeOwned>(&self, filename: &str) -> Result<Option<T>, String> {
        let _guard = self.io_lock.read().await;
        let path = self.data_file_path(filename);
        if !path.exists() {
            return Ok(None);
        }
        let content = fs::read_to_string(&path)
            .map_err(|e| format!("读取本地文件 {} 失败：{}", filename, e))?;
        if content.trim().is_empty() {
            return Ok(None);
        }
        let parsed = serde_json::from_str(&content)
            .map_err(|e| format!("解析本地文件 {} 失败：{}", filename, e))?;
        Ok(Some(parsed))
    }

    pub async fn write_json_atomic<T: Serialize>(
        &self,
        filename: &str,
        value: &T,
    ) -> Result<(), String> {
        let _guard = self.io_lock.write().await;
        fs::create_dir_all(&self.data_dir)
            .map_err(|e| format!("创建数据目录失败：{}", e))?;
        let target = self.data_file_path(filename);
        let tmp = tmp_path_for(&target);
        let content = serde_json::to_string_pretty(value)
            .map_err(|e| format!("序列化 {} 失败：{}", filename, e))?;
        fs::write(&tmp, content).map_err(|e| format!("写入临时文件 {} 失败：{}", filename, e))?;
        fs::rename(&tmp, &target).map_err(|e| format!("原子落盘 {} 失败：{}", filename, e))?;
        Ok(())
    }

    pub async fn remove_data_file(&self, filename: &str) -> Result<(), String> {
        let _guard = self.io_lock.write().await;
        let path = self.data_file_path(filename);
        if path.exists() {
            fs::remove_file(&path).map_err(|e| format!("删除缓存文件 {} 失败：{}", filename, e))?;
        }
        Ok(())
    }

    /// 统计数据目录中当前持久化文件数量（仅返回计数，不含任何文件内容）。
    pub async fn count_data_files(&self) -> usize {
        let _guard = self.io_lock.read().await;
        let Ok(entries) = fs::read_dir(&self.data_dir) else {
            return 0;
        };
        entries
            .flatten()
            .filter(|entry| entry.path().is_file())
            .count()
    }

    /// 在全局写锁保护下清空 `<app_data_dir>/data/` 中的全部本地数据文件，返回已删除文件数。
    pub async fn clear_all_data_files(&self) -> Result<usize, String> {
        let _guard = self.io_lock.write().await;
        if !self.data_dir.exists() {
            return Ok(0);
        }
        let entries = fs::read_dir(&self.data_dir)
            .map_err(|e| format!("读取本地数据目录失败：{}", e))?;
        let mut removed = 0usize;
        for entry in entries.flatten() {
            let path = entry.path();
            if path.is_file() {
                fs::remove_file(&path)
                    .map_err(|e| format!("删除本地数据文件 {} 失败：{}", path.display(), e))?;
                removed += 1;
            }
        }
        Ok(removed)
    }
}

fn tmp_path_for(target: &Path) -> PathBuf {
    let mut os = target.as_os_str().to_os_string();
    os.push(".tmp");
    PathBuf::from(os)
}
