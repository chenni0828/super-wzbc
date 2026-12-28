use crate::features::library_seat::models::{
    LibrarySeatSnapshot, OpenOfficialPageInput, RefreshZoneInput, SeatActionInput,
};
use crate::features::library_seat::service;
use crate::shared::storage::AppState;
use crate::shared::ApiResponse;
use std::sync::Arc;
use tauri::{AppHandle, Emitter, State};
#[cfg(desktop)]
use tauri::{webview::NewWindowResponse, Manager, Url, WebviewUrl, WebviewWindowBuilder};
#[cfg(target_os = "android")]
use tauri_plugin_android_auth::{AndroidAuthExt, OpenAuthSessionRequest};
#[cfg(target_os = "ios")]
use tauri_plugin_ios_auth::{IosAuthExt, OpenAuthSessionRequest};

#[cfg(desktop)]
pub const LIBRARY_SEAT_VIEWER_LABEL: &str = "library-seat-viewer";

/// 读取本地缓存的图书馆座位快照（我的座位考勤概要 + 6 大有效区域汇总）。
#[tauri::command]
pub async fn library_seat_get_snapshot(
    state: State<'_, AppState>,
    zone: Option<String>,
) -> Result<ApiResponse<LibrarySeatSnapshot>, String> {
    Ok(service::get_snapshot(&state, zone.as_deref()).await)
}

/// 轻量刷新「我的座位与今日签到状态」（单次 POST 约 0.3 KB）。
#[tauri::command]
pub async fn library_seat_refresh_my_seat(
    state: State<'_, AppState>,
) -> Result<ApiResponse<LibrarySeatSnapshot>, String> {
    Ok(service::refresh_my_seat(&state).await)
}

/// 刷新单个有效楼层区域的全部座位（排除测试区，桌位与座位号按数值升序归一化）。
#[tauri::command]
pub async fn library_seat_refresh_zone(
    state: State<'_, AppState>,
    input: RefreshZoneInput,
) -> Result<ApiResponse<LibrarySeatSnapshot>, String> {
    Ok(service::refresh_zone(&state, &input.zone).await)
}

/// 温和串行刷新全部 6 个有效区域的实时余座统计，并逐区推送 `library-seat://sync-progress` 进度事件。
#[tauri::command]
pub async fn library_seat_refresh_all_zones(
    app: AppHandle,
    state: State<'_, AppState>,
    zone: Option<String>,
) -> Result<ApiResponse<LibrarySeatSnapshot>, String> {
    let app_clone = app.clone();
    let on_progress = Arc::new(move |progress| {
        let _ = app_clone.emit(service::LIBRARY_SEAT_SYNC_PROGRESS_EVENT, progress);
    });
    Ok(service::refresh_all_zones_with_progress(&state, zone.as_deref(), on_progress).await)
}

/// 预约指定座位（开放时段硬拦截、进程内互斥 + 5s 去重、单次无重试 POST）。
#[tauri::command]
pub async fn library_seat_reserve(
    state: State<'_, AppState>,
    input: SeatActionInput,
) -> Result<ApiResponse<LibrarySeatSnapshot>, String> {
    Ok(service::reserve_seat(&state, &input.seat_id, input.zone.as_deref()).await)
}

/// 取消当前固定座位预约（单次无重试 POST，须经前端二次确认后显式触发）。
#[tauri::command]
pub async fn library_seat_cancel(
    state: State<'_, AppState>,
    input: SeatActionInput,
) -> Result<ApiResponse<LibrarySeatSnapshot>, String> {
    Ok(service::cancel_seat(&state, &input.seat_id, input.zone.as_deref()).await)
}

/// 在应用内 WebView 免登打开官方图书馆座位预约页（复用智慧门户会话，Windows / Android 双端适配）。
#[tauri::command]
pub async fn library_seat_open_official_page(
    app: AppHandle,
    state: State<'_, AppState>,
    input: Option<OpenOfficialPageInput>,
) -> Result<ApiResponse<()>, String> {
    let use_sso = input.map(|i| i.use_sso_entry).unwrap_or(false);
    let target_url = if use_sso {
        service::library_seat_sso_url()
    } else {
        service::library_seat_main_url()
    };
    let clean_title = "图书馆固定座位预约 · 官方页面".to_string();

    let should_clear_webview =
        crate::features::account::service::needs_portal_webview_clear(&state).await;

    #[cfg(desktop)]
    {
        let parsed = match Url::parse(target_url) {
            Ok(u) => u,
            Err(_) => return Ok(ApiResponse::validation_error("无效的官方座位预约页面地址")),
        };

        if let Some(existing) = app.get_webview_window(LIBRARY_SEAT_VIEWER_LABEL) {
            if should_clear_webview {
                if let Err(err) = existing.clear_all_browsing_data() {
                    let _ = existing.close();
                    return Ok(ApiResponse::internal_error(format!(
                        "退出后清理旧校园会话失败，已拒绝打开官方页：{}",
                        err
                    )));
                }
                let _ =
                    crate::features::account::service::mark_portal_webview_cleared(&state).await;
            }
            let _ = existing.set_title(&clean_title);
            if let Err(err) = existing.navigate(parsed) {
                return Ok(ApiResponse::internal_error(format!(
                    "打开官方座位预约页失败：{}",
                    err
                )));
            }
            let _ = existing.unminimize();
            let _ = existing.set_focus();
            return Ok(ApiResponse::ok((), "已在应用内窗口打开官方座位预约页"));
        }

        let profile_dir = state.base_dir.join("auth_profiles").join("portal");
        if should_clear_webview && profile_dir.exists() {
            let _ = std::fs::remove_dir_all(&profile_dir);
        }
        let _ = std::fs::create_dir_all(&profile_dir);
        let app_for_new_win = app.clone();
        let initial_url = if should_clear_webview {
            Url::parse("about:blank").unwrap_or_else(|_| parsed.clone())
        } else {
            parsed.clone()
        };

        let build_res = WebviewWindowBuilder::new(
            &app,
            LIBRARY_SEAT_VIEWER_LABEL,
            WebviewUrl::External(initial_url),
        )
        .title(&clean_title)
        .data_directory(profile_dir)
        .inner_size(1140.0, 780.0)
        .center()
        .resizable(true)
        .on_new_window(move |url, _features| {
            if crate::features::account::webview_auth::should_intercept_new_window_url(&url) {
                if let Some(win) = app_for_new_win.get_webview_window(LIBRARY_SEAT_VIEWER_LABEL) {
                    let _ = win.navigate(url);
                }
                return NewWindowResponse::Deny;
            }
            NewWindowResponse::Allow
        })
        .build();

        return match build_res {
            Ok(win) => {
                if should_clear_webview {
                    if let Err(err) = win.clear_all_browsing_data() {
                        let _ = win.close();
                        return Ok(ApiResponse::internal_error(format!(
                            "退出后清理旧校园会话失败，已拒绝打开官方页：{}",
                            err
                        )));
                    }
                    let _ = crate::features::account::service::mark_portal_webview_cleared(&state)
                        .await;
                    if let Err(err) = win.navigate(parsed) {
                        return Ok(ApiResponse::internal_error(format!(
                            "打开官方座位预约页失败：{}",
                            err
                        )));
                    }
                }
                Ok(ApiResponse::ok((), "已在应用内窗口打开官方座位预约页"))
            }
            Err(err) => Ok(ApiResponse::internal_error(format!(
                "创建官方座位预约窗口失败：{}",
                err
            ))),
        };
    }

    #[cfg(target_os = "android")]
    {
        let plugin = app.android_auth().clone();
        return match plugin
            .open_auth_session(OpenAuthSessionRequest {
                title: clean_title,
                url: target_url.to_string(),
                clear_browsing_data: should_clear_webview,
                intercept_hosts: crate::shared::school::active_school_manifest()
                    .providers
                    .portal
                    .intercept_hosts
                    .clone(),
            })
            .await
        {
            Ok(()) => {
                if should_clear_webview {
                    let _ = crate::features::account::service::mark_portal_webview_cleared(&state)
                        .await;
                }
                Ok(ApiResponse::ok((), "已在应用内打开官方座位预约页"))
            }
            Err(err) => Ok(ApiResponse::internal_error(err)),
        };
    }

    #[cfg(target_os = "ios")]
    {
        let plugin = app.ios_auth().clone();
        return match plugin
            .open_auth_session(OpenAuthSessionRequest {
                title: clean_title,
                url: target_url.to_string(),
                clear_browsing_data: should_clear_webview,
                intercept_hosts: crate::shared::school::active_school_manifest()
                    .providers
                    .portal
                    .intercept_hosts
                    .clone(),
            })
            .await
        {
            Ok(()) => {
                if should_clear_webview {
                    let _ = crate::features::account::service::mark_portal_webview_cleared(&state)
                        .await;
                }
                Ok(ApiResponse::ok((), "已在应用内打开官方座位预约页"))
            }
            Err(err) => Ok(ApiResponse::internal_error(err)),
        };
    }

    #[cfg(not(any(desktop, target_os = "android", target_os = "ios")))]
    {
        let _ = (app, state, target_url, clean_title);
        Ok(ApiResponse::not_implemented(
            "当前平台暂不支持应用内打开官方座位预约页",
        ))
    }
}
