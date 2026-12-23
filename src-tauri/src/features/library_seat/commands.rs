use crate::features::library_seat::auto_engine::{
    AutoSeatManager, LIBRARY_SEAT_AUTO_STATUS_EVENT,
};
use crate::features::library_seat::models::{
    AutoAssistStartInput, AutoAssistStatus, LibrarySeatSnapshot, OpenOfficialPageInput,
    RefreshZoneInput, SeatActionInput,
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

#[cfg(desktop)]
const LIBRARY_SEAT_VIEWER_LABEL: &str = "library-seat-viewer";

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

/// 预约指定座位（开放时段硬拦截、进程内互斥 + 5s 去重、单次无重试 POST；成功后自动停止运行中的监控）。
#[tauri::command]
pub async fn library_seat_reserve(
    app: AppHandle,
    state: State<'_, AppState>,
    auto_manager: State<'_, AutoSeatManager>,
    input: SeatActionInput,
) -> Result<ApiResponse<LibrarySeatSnapshot>, String> {
    let res = service::reserve_seat(&state, &input.seat_id, input.zone.as_deref()).await;
    if res.ok {
        let app_clone = app.clone();
        let emitter: Arc<dyn Fn(&AutoAssistStatus) + Send + Sync> = Arc::new(move |status| {
            let _ = app_clone.emit(LIBRARY_SEAT_AUTO_STATUS_EVENT, status);
        });
        auto_manager.stop(
            "已成功预约固定座位，空位提醒已自动停止",
            Some(emitter),
        );
    }
    Ok(res)
}

/// 取消当前固定座位预约（单次无重试 POST，须经前端二次确认后显式触发）。
#[tauri::command]
pub async fn library_seat_cancel(
    state: State<'_, AppState>,
    input: SeatActionInput,
) -> Result<ApiResponse<LibrarySeatSnapshot>, String> {
    Ok(service::cancel_seat(&state, &input.seat_id, input.zone.as_deref()).await)
}

/// 获取空位提醒实时状态。
#[tauri::command]
pub async fn library_seat_auto_get_status(
    auto_manager: State<'_, AutoSeatManager>,
) -> Result<ApiResponse<AutoAssistStatus>, String> {
    Ok(ApiResponse::ok(
        auto_manager.get_status(),
        "已读取空位提醒状态",
    ))
}

/// 启动空位提醒任务（只读监控与可选定时开查，绝不自动代提交预约）。
#[tauri::command]
pub async fn library_seat_auto_start(
    app: AppHandle,
    state: State<'_, AppState>,
    auto_manager: State<'_, AutoSeatManager>,
    input: AutoAssistStartInput,
) -> Result<ApiResponse<AutoAssistStatus>, String> {
    let app_clone = app.clone();
    let emitter: Arc<dyn Fn(&AutoAssistStatus) + Send + Sync> = Arc::new(move |status| {
        let _ = app_clone.emit(LIBRARY_SEAT_AUTO_STATUS_EVENT, status);
    });
    Ok(auto_manager
        .start(state.inner().clone(), input, emitter)
        .await)
}

/// 停止当前运行中的空位提醒任务。
#[tauri::command]
pub async fn library_seat_auto_stop(
    app: AppHandle,
    auto_manager: State<'_, AutoSeatManager>,
) -> Result<ApiResponse<AutoAssistStatus>, String> {
    let app_clone = app.clone();
    let emitter: Arc<dyn Fn(&AutoAssistStatus) + Send + Sync> = Arc::new(move |status| {
        let _ = app_clone.emit(LIBRARY_SEAT_AUTO_STATUS_EVENT, status);
    });
    let snap = auto_manager.stop("已手动停止空位提醒", Some(emitter));
    Ok(ApiResponse::ok(snap, "已停止空位提醒"))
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

    #[cfg(desktop)]
    {
        let parsed = match Url::parse(target_url) {
            Ok(u) => u,
            Err(_) => return Ok(ApiResponse::validation_error("无效的官方座位预约页面地址")),
        };

        if let Some(existing) = app.get_webview_window(LIBRARY_SEAT_VIEWER_LABEL) {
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
        let _ = std::fs::create_dir_all(&profile_dir);
        let app_for_new_win = app.clone();

        let build_res = WebviewWindowBuilder::new(
            &app,
            LIBRARY_SEAT_VIEWER_LABEL,
            WebviewUrl::External(parsed),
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
            Ok(_) => Ok(ApiResponse::ok((), "已在应用内窗口打开官方座位预约页")),
            Err(err) => Ok(ApiResponse::internal_error(format!(
                "创建官方座位预约窗口失败：{}",
                err
            ))),
        };
    }

    #[cfg(target_os = "android")]
    {
        let _ = state;
        let plugin = app.android_auth().clone();
        return match plugin
            .open_auth_session(OpenAuthSessionRequest {
                title: clean_title,
                url: target_url.to_string(),
                clear_browsing_data: false,
                intercept_hosts: crate::shared::school::active_school_manifest()
                    .providers
                    .portal
                    .intercept_hosts
                    .clone(),
            })
            .await
        {
            Ok(()) => Ok(ApiResponse::ok((), "已在应用内打开官方座位预约页")),
            Err(err) => Ok(ApiResponse::internal_error(err)),
        };
    }

    #[cfg(not(any(desktop, target_os = "android")))]
    {
        let _ = (app, state, target_url, clean_title);
        Ok(ApiResponse::not_implemented(
            "当前平台暂不支持应用内打开官方座位预约页",
        ))
    }
}
