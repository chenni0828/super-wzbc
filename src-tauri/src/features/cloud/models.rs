use serde::{Deserialize, Serialize};
use serde_json::Value;

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct CloudRuntimeConfig {
    pub appwrite_endpoint: String,
    pub appwrite_project_id: String,
    pub core_api_url: String,
    pub mcp_url: String,
    pub web_app_url: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudSessionView {
    pub user_id: String,
    pub email: String,
    pub display_name: Option<String>,
    pub school_id: String,
    pub owner_space_id: String,
    pub role: String,
    pub mfa_enabled: bool,
    pub last_verified_at: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudQuotaView {
    pub date_key: String,
    pub full_used: u32,
    pub full_limit: Option<u32>,
    pub progress_used: u32,
    pub progress_limit: Option<u32>,
    pub write_paused: bool,
    pub global_level: String,
    pub max_chunk_bytes: u64,
    pub backup_retention_count: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupPointView {
    pub backup_id: String,
    pub upload_kind: Option<String>,
    pub upload_bytes: Option<u64>,
    pub version: u64,
    pub file_id: String,
    pub content_sha256: String,
    pub byte_length: u64,
    pub created_at: String,
    pub device_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OfficialBankView {
    pub item_id: String,
    pub title: String,
    pub summary: String,
    pub file_id: Option<String>,
    pub content_sha256: Option<String>,
    pub updated_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OfficialBankDownload {
  pub item_id: String,
  pub content_sha256: String,
  pub content: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudStatusOverview {
    pub configured: bool,
    pub runtime_config: CloudRuntimeConfig,
    pub active_owner_space_id: String,
    pub device_id: String,
    pub session: Option<CloudSessionView>,
    pub has_unclaimed_local_data: bool,
    pub has_local_data: bool,
    pub sync_preferences: crate::features::sync_center::models::CloudSyncScopePreferences,
    pub local_cloud_version: u64,
    pub remote_cloud_version: Option<u64>,
    pub remote_updated_at: Option<String>,
    pub quota: Option<CloudQuotaView>,
    pub backups: Vec<BackupPointView>,
    pub official_banks: Vec<OfficialBankView>,
    pub pending_outbox_count: usize,
    pub sync_plan: Option<CloudSyncPlan>,
    pub open_conflict_count: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct CloudSyncPlan {
    pub banks: usize,
    pub questions: usize,
    pub learning_events: usize,
    pub countdowns: usize,
    pub other_records: usize,
    pub eligible_progress: usize,
    pub progress_only: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct CloudSpaceDataSummary {
    pub banks: usize,
    pub questions: usize,
    pub countdowns: usize,
    pub schedule_courses: usize,
    pub schedule_unscheduled_courses: usize,
    pub campus_exams: usize,
    pub tasks: usize,
    pub tasks_pending: usize,
    pub tasks_overdue: usize,
    pub tasks_completed: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LoginReviewField {
    pub field: String,
    pub local: Value,
    pub remote: Value,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LoginReviewItem {
    pub item_id: String,
    pub category: String,
    pub entity_id: String,
    pub remote_entity_id: Option<String>,
    #[serde(default)]
    pub same_official_source: bool,
    pub title: String,
    pub source_space: String,
    pub status: String,
    pub local_updated_at: Option<String>,
    pub remote_updated_at: Option<String>,
    pub local_hash: Option<String>,
    pub remote_hash: Option<String>,
    pub fields: Vec<LoginReviewField>,
    pub recommended: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LoginReviewPreview {
    pub token: String,
    pub user_id: String,
    pub owner_space_id: String,
    #[serde(default)]
    pub mode: Option<String>,
    pub remote_head_version: u64,
    pub remote_file_id: Option<String>,
    pub generated_at: String,
    pub local_summary: CloudSpaceDataSummary,
    pub guest_summary: CloudSpaceDataSummary,
    #[serde(default)]
    pub remote_summary: Option<CloudSpaceDataSummary>,
    pub items: Vec<LoginReviewItem>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LoginMergeDecision {
    pub item_id: String,
    pub resolution: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudLoginReviewApplyInput {
    pub token: String,
    pub decisions: Vec<LoginMergeDecision>,
    #[serde(default)]
    pub clear_guest_after_apply: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudLogoutPreview {
    pub user_id: String,
    pub email: String,
    pub owner_space_id: String,
    pub summary: CloudSpaceDataSummary,
    pub unsynced_count: usize,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudLogoutInput {
    pub choice: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudRegisterInput {
    pub invite_code: String,
    pub email: String,
    pub password: String,
    pub display_name: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudRegisterResult {
    pub user_id: String,
    pub email: String,
    pub school_id: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudLoginInput {
    pub email: String,
    pub password: String,
    pub otp: Option<String>,
    #[serde(default)]
    pub recovery: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SensitiveScanFinding {
    pub entity_type: String,
    pub entity_id: String,
    pub field: String,
    pub reason: String,
    pub preview: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudSyncNowInput {
    /// "full_backup" | "progress_events"
    pub lane: String,
    #[serde(default)]
    pub ignore_sensitive_warnings: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudSyncResult {
    pub lane: String,
    pub skipped: bool,
    pub head_version: u64,
    pub content_sha256: String,
    pub byte_length: usize,
    pub sensitive_warnings: Vec<SensitiveScanFinding>,
    pub synced_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct AutoCloudSyncReport {
  pub checked_at: String,
  pub full_executed: bool,
  pub progress_executed: bool,
  pub retry_after_seconds: u32,
  pub skipped_reasons: Vec<String>,
  pub messages: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncConflictView {
    pub conflict_id: String,
    pub entity_type: String,
    pub entity_id: String,
    pub field_name: String,
    pub base_json: Option<String>,
    pub local_json: Option<String>,
    pub remote_json: Option<String>,
    pub status: String,
    pub created_at: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolveConflictInput {
    pub conflict_id: String,
    /// "keep_local" | "keep_remote" | "keep_both"
    pub resolution: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RestorePreview {
    pub file_id: String,
    pub schema_version: u32,
    pub school_id: String,
    pub exported_at: String,
    pub bank_count: usize,
    pub question_count: usize,
    pub learning_event_count: usize,
    pub exam_session_count: usize,
    pub countdown_count: usize,
    pub schedule_course_count: usize,
    pub campus_exam_count: usize,
    pub task_count: usize,
    pub has_electricity_summary: bool,
    pub has_library_seat_summary: bool,
    #[serde(default)]
    pub navigation_mobile_pinned: Option<Vec<String>>,
    #[serde(default)]
    pub navigation_desktop_pinned: Option<Vec<String>>,
    pub school_matches: bool,
    #[serde(default)]
    pub local_state_fingerprint: Option<String>,
    #[serde(default)]
    pub backup_version: Option<u64>,
    #[serde(default)]
    pub effective_version: Option<u64>,
    #[serde(default)]
    pub is_latest_backup: Option<bool>,
    #[serde(default)]
    pub appended_progress_event_count: Option<usize>,
    #[serde(default)]
    pub includes_latest_progress: Option<bool>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExecuteRestoreInput {
    pub file_id: String,
    /// "copy"（默认保留当前数据为独立副本）| "overwrite"（需用户二次确认覆盖当前空间 Layer B）
    pub mode: String,
    #[serde(default)]
    pub confirmed_overwrite: bool,
    #[serde(default)]
    pub expected_local_state_fingerprint: Option<String>,
    #[serde(default)]
    pub expected_effective_version: Option<u64>,
    #[serde(default)]
    pub expected_latest_backup: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExecuteRestoreResult {
    pub mode: String,
    pub safety_backup_path: Option<String>,
    pub restored_banks: usize,
    pub restored_questions: usize,
    pub restored_events: usize,
    pub restored_courses: usize,
    pub verified_ok: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpGrantView {
    pub user_id: String,
    pub school_id: String,
    pub revoked_before: String,
    pub allow_study: bool,
    pub allow_schedule: bool,
    pub allow_exams: bool,
    pub allow_tasks: bool,
    pub allow_countdowns: bool,
    pub updated_at: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateMcpGrantInput {
    pub allow_study: Option<bool>,
    pub allow_schedule: Option<bool>,
    pub allow_exams: Option<bool>,
    pub allow_tasks: Option<bool>,
    pub allow_countdowns: Option<bool>,
    pub revoke_all_tokens_now: Option<bool>,
}

/// 严格白名单云端同步包结构（Layer B 唯一序列化出口，零校园认证字段）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudSyncBundle {
    pub schema_version: u32,
    pub school_id: String,
    pub exported_at: String,
    pub device_id: String,
    /// 旧版 v1 不区分空题库与关闭题库同步，缺失时按有数据才覆盖处理。
    pub question_bank_included: Option<bool>,
    pub banks: Vec<Value>,
    pub questions: Vec<Value>,
    pub bank_exam_links: Vec<Value>,
    pub learning_events: Vec<Value>,
    pub question_states: Vec<Value>,
    pub exam_sessions: Vec<Value>,
    pub exam_items: Vec<Value>,
    pub countdowns: Vec<Value>,
    pub schedule: Option<Value>,
    pub exams: Option<Value>,
    pub tasks: Option<Value>,
    pub electricity_summary: Option<Value>,
    pub library_seat_summary: Option<Value>,
    pub preferences: Option<Value>,
}
