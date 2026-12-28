use crate::features::account::models::{
    AccountState, AccountSyncInput, AccountSyncProgress, LogoutAccountInput, WebViewLoginInput,
};
use crate::features::account::service::{self, ACCOUNT_SYNC_PROGRESS_EVENT};
#[cfg(desktop)]
use crate::features::account::webview_auth::{CHAOXING_AUTH_WINDOW_LABEL, PORTAL_AUTH_WINDOW_LABEL};
#[cfg(desktop)]
use crate::features::library_seat::commands::LIBRARY_SEAT_VIEWER_LABEL;
use crate::shared::storage::AppState;
use crate::shared::ApiResponse;
use std::sync::Arc;
#[cfg(desktop)]
use tauri::Manager;
use tauri::{AppHandle, Emitter, State};
#[cfg(target_os = "android")]
use tauri_plugin_android_auth::AndroidAuthExt;
#[cfg(target_os = "ios")]
use tauri_plugin_ios_auth::IosAuthExt;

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

/// 退出指定平台账号并清除加密 Cookie Jar、关联 WebView 会话与对应业务缓存
#[tauri::command]
pub async fn account_logout(
    app: AppHandle,
    state: State<'_, AppState>,
    input: LogoutAccountInput,
) -> Result<ApiResponse<AccountState>, String> {
    let provider_id = input.provider_id.trim().to_string();
    if provider_id.is_empty() {
        return Ok(ApiResponse::validation_error("平台标识不能为空"));
    }

    // 退出前先关闭关联副窗口并尽力清理隔离数据目录，避免官方座位页等窗口继续复用旧校园会话
    #[cfg(desktop)]
    {
        let (labels, subdir): (&[&str], Option<&str>) = match provider_id.as_str() {
            "portal" => (
                &[PORTAL_AUTH_WINDOW_LABEL, LIBRARY_SEAT_VIEWER_LABEL],
                Some("portal"),
            ),
            "chaoxing" => (&[CHAOXING_AUTH_WINDOW_LABEL], Some("chaoxing")),
            _ => (&[], None),
        };
        for label in labels {
            if let Some(win) = app.get_webview_window(label) {
                let _ = win.clear_all_browsing_data();
                let _ = win.close();
            }
        }
        if let Some(dir_name) = subdir {
            let profile_dir = state.base_dir.join("auth_profiles").join(dir_name);
            if profile_dir.exists() {
                let _ = std::fs::remove_dir_all(&profile_dir);
            }
        }
    }

    #[cfg(target_os = "android")]
    {
        if matches!(provider_id.as_str(), "portal" | "chaoxing") {
            let _ = app.android_auth().clear_web_view_data().await;
        }
    }

    #[cfg(target_os = "ios")]
    {
        if matches!(provider_id.as_str(), "portal" | "chaoxing") {
            let _ = app.ios_auth().clear_web_view_data().await;
        }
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
