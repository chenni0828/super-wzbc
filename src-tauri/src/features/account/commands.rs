use crate::features::account::models::{
    AccountState, AccountSyncInput, AccountSyncProgress, LogoutAccountInput, WebViewLoginInput,
};
use crate::features::account::service::{self, ACCOUNT_SYNC_PROGRESS_EVENT};
use crate::shared::storage::AppState;
use crate::shared::ApiResponse;
use std::sync::Arc;
use tauri::{AppHandle, Emitter, State};

/// 获取所有已注册账号的实时状态
#[tauri::command]
pub async fn account_list_states(
    state: State<'_, AppState>,
) -> Result<ApiResponse<Vec<AccountState>>, String> {
    Ok(service::list_states(&state).await)
}

/// 启动 WebView 授权登录流程并由后端加密接管 Cookie Jar
#[tauri::command]
pub async fn account_login(
    app: AppHandle,
    state: State<'_, AppState>,
    input: WebViewLoginInput,
) -> Result<ApiResponse<AccountState>, String> {
    if input.provider_id.trim().is_empty() {
        return Ok(ApiResponse::validation_error("平台标识不能为空"));
    }
    Ok(service::login_via_webview(&app, &state, input).await)
}

/// 登录后按平台同步数据，并通过 `account://sync-progress` 实时推送进度事件（Windows 与 Android 共用）
#[tauri::command]
pub async fn account_sync_provider(
    app: AppHandle,
    state: State<'_, AppState>,
    input: AccountSyncInput,
) -> Result<ApiResponse<AccountSyncProgress>, String> {
    if input.provider_id.trim().is_empty() {
        return Ok(ApiResponse::validation_error("平台标识不能为空"));
    }
    let app_handle = app.clone();
    let emitter = Arc::new(move |progress: &AccountSyncProgress| {
        let _ = app_handle.emit(ACCOUNT_SYNC_PROGRESS_EVENT, progress);
    });
    Ok(service::sync_provider_data_with_progress(&state, input, emitter).await)
}

/// 退出指定平台账号并清除加密 Cookie Jar 与对应业务缓存
#[tauri::command]
pub async fn account_logout(
    state: State<'_, AppState>,
    input: LogoutAccountInput,
) -> Result<ApiResponse<AccountState>, String> {
    if input.provider_id.trim().is_empty() {
        return Ok(ApiResponse::validation_error("平台标识不能为空"));
    }
    Ok(service::logout(&state, input).await)
}

/// 校验指定平台账号会话有效性（教务 HTTP 901、电费 code=2001、学习通 code=-1）
#[tauri::command]
pub async fn account_check_session(
    state: State<'_, AppState>,
    provider_id: String,
) -> Result<ApiResponse<AccountState>, String> {
    if provider_id.trim().is_empty() {
        return Ok(ApiResponse::validation_error("平台标识不能为空"));
    }
    Ok(service::check_session(&state, &provider_id).await)
}
