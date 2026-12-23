use crate::features::sync_center::models::{
    CloudSyncScopePreferences, DueCatchupReport, SyncCenterSnapshot, UpdateFetchPolicyInput,
};
use crate::features::sync_center::service;
use crate::shared::storage::AppState;
use crate::shared::ApiResponse;
use tauri::State;

#[tauri::command]
pub async fn sync_center_get_snapshot(
    state: State<'_, AppState>,
) -> Result<ApiResponse<SyncCenterSnapshot>, String> {
    Ok(service::get_snapshot(&state).await)
}

#[tauri::command]
pub async fn sync_center_update_policy(
    state: State<'_, AppState>,
    input: UpdateFetchPolicyInput,
) -> Result<ApiResponse<SyncCenterSnapshot>, String> {
    Ok(service::update_policy(&state, input).await)
}

#[tauri::command]
pub async fn sync_center_update_cloud_preferences(
    state: State<'_, AppState>,
    prefs: CloudSyncScopePreferences,
) -> Result<ApiResponse<SyncCenterSnapshot>, String> {
    Ok(service::update_cloud_preferences(&state, prefs).await)
}

#[tauri::command]
pub async fn sync_center_run_due_local_fetches(
    state: State<'_, AppState>,
    trigger: Option<String>,
) -> Result<ApiResponse<DueCatchupReport>, String> {
    let resolved = trigger.unwrap_or_else(|| "app_open".to_string());
    Ok(service::run_due_local_fetches(&state, &resolved).await)
}

#[tauri::command]
pub async fn sync_center_clear_logs(
    state: State<'_, AppState>,
) -> Result<ApiResponse<SyncCenterSnapshot>, String> {
    Ok(service::clear_logs(&state).await)
}
