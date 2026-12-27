use serde::{Deserialize, Serialize};

/// 账号连接状态枚举，涵盖未登录、已登录、凭证失效、校验中与异常状态。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum AccountConnectionStatus {
    Unauthenticated,
    Authenticated,
    Expired,
    Checking,
    Error,
}

/// 同一主账号下的子服务会话状态（如智慧门户下的教务会话与电费会话）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SubServiceSession {
    pub service_id: String,
    pub label: String,
    pub host: String,
    pub status: AccountConnectionStatus,
    pub detail: Option<String>,
}

/// 单个外部账号源（智慧门户、学习通及后续扩展源）的状态契约。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountState {
    pub provider_id: String,
    pub status: AccountConnectionStatus,
    /// 学号或脱敏登录标识
    pub account_identifier: Option<String>,
    /// 学生姓名或昵称
    pub display_name: Option<String>,
    /// 班级名称（教务 xsxx.BJMC）
    pub class_name: Option<String>,
    /// 专业名称（教务 xsxx.ZYMC）
    pub major_name: Option<String>,
    pub last_verified_at: Option<String>,
    pub status_detail: Option<String>,
    pub sub_sessions: Vec<SubServiceSession>,
    /// 仅在登录成功响应中按需填充：建议前端立即展示进度并执行的同步步骤。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub recommended_sync_steps: Option<Vec<String>>,
}

/// WebView 授权登录请求：不收集或传输明文密码，由独立 WebView 完成后由后端接管 Cookie Jar。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WebViewLoginInput {
    pub provider_id: String,
    /// 可选指定只补充授权某个子服务（如 "electricity"）
    #[serde(default)]
    pub target_sub_service: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LogoutAccountInput {
    pub provider_id: String,
}

/// 登录后自动数据同步请求：支持全量模块同步或仅重试指定步骤。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountSyncInput {
    pub provider_id: String,
    #[serde(default)]
    pub step_ids: Option<Vec<String>>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum SyncStepStatus {
    Pending,
    Running,
    Succeeded,
    Skipped,
    Failed,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum SyncOverallStatus {
    Running,
    Completed,
    Partial,
    Failed,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncStepProgress {
    pub id: String,
    pub label: String,
    pub status: SyncStepStatus,
    pub detail: String,
    pub current: Option<u32>,
    pub total: Option<u32>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountSyncProgress {
    pub sync_id: String,
    pub provider_id: String,
    pub provider_name: String,
    pub status: SyncOverallStatus,
    pub percent: u8,
    pub summary: String,
    pub steps: Vec<SyncStepProgress>,
    pub updated_at: String,
}
