use crate::features::cloud::models::{
    AutoCloudSyncReport, CloudLoginInput, CloudLoginReviewApplyInput, CloudLogoutInput,
    CloudLogoutPreview, CloudRegisterInput, CloudRegisterResult, CloudRuntimeConfig,
    CloudStatusOverview, CloudSyncNowInput, CloudSyncResult, ExecuteRestoreInput,
    ExecuteRestoreResult, LoginReviewPreview, McpGrantView, OfficialBankDownload,
    ResolveConflictInput, RestorePreview, SensitiveScanFinding, SyncConflictView,
    UpdateMcpGrantInput,
};
use crate::features::cloud::{review, service};
use crate::shared::storage::AppState;
use crate::shared::ApiResponse;
use tauri::State;

#[tauri::command]
pub async fn cloud_get_status(
    state: State<'_, AppState>,
    refresh_remote: Option<bool>,
) -> Result<ApiResponse<CloudStatusOverview>, String> {
    Ok(service::get_status(&state, refresh_remote.unwrap_or(false)).await)
}

#[tauri::command]
pub async fn cloud_startup_announcements(
    state: State<'_, AppState>,
) -> Result<ApiResponse<CloudStatusOverview>, String> {
    Ok(service::startup_announcements(&state).await)
}

#[tauri::command]
pub async fn cloud_save_runtime_config(
    state: State<'_, AppState>,
    config: CloudRuntimeConfig,
) -> Result<ApiResponse<CloudStatusOverview>, String> {
    let _operation = state.cloud_operation.lock().await;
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
    let _operation = state.cloud_operation.lock().await;
    Ok(service::login(&state, input).await)
}

#[tauri::command]
pub async fn cloud_prepare_login_review(
    state: State<'_, AppState>,
    guest_only: Option<bool>,
) -> Result<ApiResponse<LoginReviewPreview>, String> {
    let _operation = state.cloud_operation.lock().await;
    Ok(review::prepare_login_review(&state, guest_only.unwrap_or(true)).await)
}

#[tauri::command]
pub async fn cloud_apply_login_review(
    state: State<'_, AppState>,
    input: CloudLoginReviewApplyInput,
) -> Result<ApiResponse<CloudStatusOverview>, String> {
    let _operation = state.cloud_operation.lock().await;
    Ok(review::apply_login_review(&state, input).await)
}

#[tauri::command]
pub async fn cloud_prepare_logout(
    state: State<'_, AppState>,
) -> Result<ApiResponse<CloudLogoutPreview>, String> {
    Ok(review::prepare_logout(&state).await)
}

#[tauri::command]
pub async fn cloud_logout(
    state: State<'_, AppState>,
    input: Option<CloudLogoutInput>,
) -> Result<ApiResponse<CloudStatusOverview>, String> {
    let _operation = state.cloud_operation.lock().await;
    Ok(review::logout(&state, input).await)
}

#[tauri::command]
pub async fn cloud_claim_local_data(
    state: State<'_, AppState>,
) -> Result<ApiResponse<CloudStatusOverview>, String> {
    let _operation = state.cloud_operation.lock().await;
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
    let _operation = state.cloud_operation.lock().await;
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
    let _operation = state.cloud_operation.lock().await;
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
    let _operation = state.cloud_operation.lock().await;
    Ok(service::execute_restore(&state, input).await)
}

#[tauri::command]
pub async fn cloud_clear_campus_category(
    state: State<'_, AppState>,
    category: String,
) -> Result<ApiResponse<CloudSyncResult>, String> {
    let _operation = state.cloud_operation.lock().await;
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
    let _operation = state.cloud_operation.lock().await;
    Ok(service::update_mcp_grants(&state, input).await)
}

#[tauri::command]
pub async fn cloud_delete_account(
    state: State<'_, AppState>,
) -> Result<ApiResponse<CloudStatusOverview>, String> {
    let _operation = state.cloud_operation.lock().await;
    Ok(service::delete_cloud_account(&state).await)
}

#[tauri::command]
pub async fn cloud_run_due_syncs(
    state: State<'_, AppState>,
) -> Result<ApiResponse<AutoCloudSyncReport>, String> {
    let _operation = state.cloud_operation.lock().await;
    Ok(service::run_due_cloud_syncs(&state).await)
}

#[tauri::command]
pub async fn cloud_download_official_bank(
    state: State<'_, AppState>,
    item_id: String,
    file_id: String,
) -> Result<ApiResponse<OfficialBankDownload>, String> {
    Ok(service::download_official_bank(&state, item_id, file_id).await)
}
