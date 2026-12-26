use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalFetchPolicyView {
    pub module_id: String,
    pub label: String,
    pub provider_id: String,
    pub frequency: String,
    pub interval_minutes: Option<u32>,
    pub enabled: bool,
    pub supported: bool,
    pub last_run_at: Option<String>,
    pub last_status: Option<String>,
    pub last_message: Option<String>,
    pub next_due_at: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateFetchPolicyInput {
    pub module_id: String,
    pub frequency: String,
    pub interval_minutes: Option<u32>,
    pub enabled: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CloudSyncScopePreferences {
    pub cloud_sync_enabled: bool,
    pub question_bank: bool,
    pub schedule: bool,
    pub exams: bool,
    pub tasks: bool,
    pub electricity_summary: bool,
    pub library_seat_summary: bool,
    pub preferences: bool,
    pub auto_nightly_sync: bool,
    pub auto_progress_sync: bool,
}

impl Default for CloudSyncScopePreferences {
    fn default() -> Self {
        Self {
            cloud_sync_enabled: false,
            question_bank: true,
            schedule: false,
            exams: false,
            tasks: false,
            electricity_summary: false,
            library_seat_summary: false,
            preferences: false,
            auto_nightly_sync: true,
            auto_progress_sync: true,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncLogItem {
    pub id: i64,
    pub category: String,
    pub module_id: String,
    pub status: String,
    pub detail: String,
    pub created_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncCenterSnapshot {
    pub policies: Vec<LocalFetchPolicyView>,
    pub cloud_preferences: CloudSyncScopePreferences,
    pub logs: Vec<SyncLogItem>,
    pub pending_outbox_count: usize,
    pub open_conflict_count: usize,
    pub auto_sync_window_label: String,
    pub cloud_version: u64,
    pub cloud_signed_in: bool,
    pub last_full_sync_at: Option<String>,
    pub last_progress_sync_at: Option<String>,
    pub campus_switch_paused: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct DueCatchupReport {
    pub trigger: String,
    pub executed_modules: Vec<String>,
    pub skipped_modules: Vec<String>,
    pub failed_modules: Vec<String>,
}
