use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ClearLocalDataInput {
    /// 是否同时清理本地诊断日志（默认 true）
    pub include_logs: Option<bool>,
    /// 是否同时清空本地题库与刷题学习资产（默认 false，防止重置账号缓存时误删个人题库）
    pub include_question_banks: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClearLocalDataResult {
    pub cleared_data_files: usize,
    pub cleared_vault_files: usize,
    pub cleared_log_files: usize,
    pub cleared_cache_files: usize,
    pub webview_cleared: bool,
    pub webview_deferred_clear: bool,
    pub question_banks_cleared: bool,
    pub cleared_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FrontendLogEntry {
    pub timestamp: String,
    pub level: String,
    pub scope: String,
    pub message: String,
}

#[derive(Debug, Clone, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ExportLogsInput {
    #[serde(default)]
    pub frontend_logs: Vec<FrontendLogEntry>,
    /// Android 端导出后是否自动调起系统分享面板（默认 true）
    pub share_on_mobile: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportLogsResult {
    pub file_name: String,
    pub file_path: String,
    pub bytes: usize,
    pub line_count: usize,
    pub opened_location: bool,
    pub shared_via_system: bool,
    pub exported_at: String,
    pub content: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct FriendLinkItem {
    pub id: String,
    pub name: String,
    pub description: String,
    pub url: String,
    pub tag: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenFriendLinkInput {
    pub id: String,
}
