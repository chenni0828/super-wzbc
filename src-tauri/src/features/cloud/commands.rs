use crate::features::cloud::models::{
    CloudLoginInput, CloudRecoveryResetInput, CloudRegisterInput, CloudRegisterResult,
    CloudRuntimeConfig, CloudStatusOverview, CloudSyncNowInput, CloudSyncResult,
    ExecuteRestoreInput, ExecuteRestoreResult, McpGrantView, ResolveConflictInput, RestorePreview,
    SensitiveScanFinding, SyncConflictView, UpdateMcpGrantInput,
};
use crate::features::cloud::service;
use crate::shared::storage::AppState;
use crate::shared::ApiResponse;
use serde_json::Value;
use tauri::State;

#[tauri::command]
pub async fn cloud_get_status(
    state: State<'_, AppState>,
    refresh_remote: Option<bool>,
) -> Result<ApiResponse<CloudStatusOverview>, String> {
    Ok(service::get_status(&state, refresh_remote.unwrap_or(false)).await)
}

#[tauri::command]
pub async fn cloud_save_runtime_config(
    state: State<'_, AppState>,
    config: CloudRuntimeConfig,
) -> Result<ApiResponse<CloudStatusOverview>, String> {
    Ok(service::save_runtime_config(&state, config).await)
}

#[tauri::command]
pub async fn cloud_register_with_invite(
    state: State<'_, AppState>,
    input: CloudRegisterInput,
) -> Result<ApiResponse<CloudRegisterResult>, String> {
    Ok(service::register_with_invite(&state, input).await)
}

#[tauri::command]
pub async fn cloud_login(
    state: State<'_, AppState>,
    input: CloudLoginInput,
) -> Result<ApiResponse<CloudStatusOverview>, String> {
    Ok(service::login(&state, input).await)
}

#[tauri::command]
pub async fn cloud_recover_password(
    state: State<'_, AppState>,
    input: CloudRecoveryResetInput,
) -> Result<ApiResponse<Value>, String> {
    Ok(service::recover_password(&state, input).await)
}

#[tauri::command]
pub async fn cloud_logout(
    state: State<'_, AppState>,
) -> Result<ApiResponse<CloudStatusOverview>, String> {
    Ok(service::logout(&state).await)
}

#[tauri::command]
pub async fn cloud_claim_local_data(
    state: State<'_, AppState>,
) -> Result<ApiResponse<CloudStatusOverview>, String> {
    Ok(service::claim_local_data(&state).await)
}

#[tauri::command]
pub async fn cloud_scan_sensitive_text(
    state: State<'_, AppState>,
) -> Result<ApiResponse<Vec<SensitiveScanFinding>>, String> {
    Ok(service::scan_sensitive_text(&state).await)
}

#[tauri::command]
pub async fn cloud_sync_now(
    state: State<'_, AppState>,
    input: CloudSyncNowInput,
) -> Result<ApiResponse<CloudSyncResult>, String> {
    Ok(service::sync_now(&state, input).await)
}

#[tauri::command]
pub async fn cloud_list_conflicts(
    state: State<'_, AppState>,
) -> Result<ApiResponse<Vec<SyncConflictView>>, String> {
    Ok(service::list_conflicts(&state).await)
}

#[tauri::command]
pub async fn cloud_resolve_conflict(
    state: State<'_, AppState>,
    input: ResolveConflictInput,
) -> Result<ApiResponse<Vec<SyncConflictView>>, String> {
    Ok(service::resolve_conflict(&state, input).await)
}

#[tauri::command]
pub async fn cloud_preview_restore(
    state: State<'_, AppState>,
    file_id: String,
) -> Result<ApiResponse<RestorePreview>, String> {
    Ok(service::preview_restore(&state, file_id).await)
}

#[tauri::command]
pub async fn cloud_execute_restore(
    state: State<'_, AppState>,
    input: ExecuteRestoreInput,
) -> Result<ApiResponse<ExecuteRestoreResult>, String> {
    Ok(service::execute_restore(&state, input).await)
}

#[tauri::command]
pub async fn cloud_clear_campus_category(
    state: State<'_, AppState>,
    category: String,
) -> Result<ApiResponse<CloudSyncResult>, String> {
    Ok(service::clear_campus_cloud_category(&state, category).await)
}

#[tauri::command]
pub async fn cloud_get_mcp_grants(
    state: State<'_, AppState>,
) -> Result<ApiResponse<McpGrantView>, String> {
    Ok(service::get_mcp_grants(&state).await)
}

#[tauri::command]
pub async fn cloud_update_mcp_grants(
    state: State<'_, AppState>,
    input: UpdateMcpGrantInput,
) -> Result<ApiResponse<McpGrantView>, String> {
    Ok(service::update_mcp_grants(&state, input).await)
}

#[tauri::command]
pub async fn cloud_delete_account(
    state: State<'_, AppState>,
) -> Result<ApiResponse<CloudStatusOverview>, String> {
    Ok(service::delete_cloud_account(&state).await)
}
