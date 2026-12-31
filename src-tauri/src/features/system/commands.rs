use crate::features::system::models::{
    ClearLocalDataInput, ClearLocalDataResult, ExportLogsInput, ExportLogsResult, FriendLinkItem,
    OpenFriendLinkInput,
};
use crate::features::system::service;
use crate::features::updater::commands::PendingUpdateState;
use crate::shared::logger::{log_info, log_warn};
use crate::shared::storage::AppState;
use crate::shared::ApiResponse;
use tauri::{AppHandle, Manager, State};
use tauri_plugin_opener::OpenerExt;

#[cfg(target_os = "android")]
use tauri_plugin_android_auth::AndroidAuthExt;
#[cfg(target_os = "ios")]
use tauri_plugin_ios_auth::IosAuthExt;

fn runtime_platform_label() -> &'static str {
    #[cfg(target_os = "windows")]
    {
        "Windows"
    }
    #[cfg(target_os = "android")]
    {
        "Android"
    }
    #[cfg(target_os = "ios")]
    {
        "iOS"
    }
    #[cfg(target_os = "macos")]
    {
        "macOS"
    }
    #[cfg(target_os = "linux")]
    {
        "Linux"
    }
    #[cfg(not(any(
        target_os = "windows",
        target_os = "android",
        target_os = "ios",
        target_os = "macos",
        target_os = "linux"
    )))]
    {
        "Other"
    }
}

/// 清除全部本地业务数据、加密会话、缓存及内置 WebView 登录态（Windows / Android 双端适配）。
#[tauri::command]
pub async fn system_clear_local_data(
    app: AppHandle,
    state: State<'_, AppState>,
    pending_update: State<'_, PendingUpdateState>,
    input: Option<ClearLocalDataInput>,
) -> Result<ApiResponse<ClearLocalDataResult>, String> {
    let req = input.unwrap_or_default();
    let include_logs = req.include_logs.unwrap_or(true);
    let include_question_banks = req.include_question_banks.unwrap_or(false);

    // 1. 清空待安装更新句柄并重置设备级更新通道偏好
    pending_update.clear().await;
    crate::features::updater::service::reset_update_channel(&state.data_dir);

    // 2. 关闭桌面端已打开的副窗口（授权窗 / 任务窗 / 图书馆官方页），释放 WebView2 目录占用
    #[cfg(desktop)]
    {
        for (label, win) in app.webview_windows() {
            if label != "main" {
                let _ = win.close();
            }
        }
    }

    // 3. 移动端立即清理内置 WebView 登录态与缓存
    #[cfg(target_os = "android")]
    let android_webview_cleared = match app.android_auth().clear_web_view_data().await {
        Ok(()) => Some(true),
        Err(err) => {
            log_warn("system", format!("Android WebView 即时清理失败：{}", err));
            Some(false)
        }
    };

    #[cfg(target_os = "ios")]
    let android_webview_cleared = match app.ios_auth().clear_web_view_data().await {
        Ok(()) => Some(true),
        Err(err) => {
            log_warn("system", format!("iOS WebView 即时清理失败：{}", err));
            Some(false)
        }
    };

    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    let android_webview_cleared: Option<bool> = None;

    let cache_dir = app.path().app_cache_dir().ok();
    match service::clear_local_data_core(
        &state,
        cache_dir.as_deref(),
        include_logs,
        include_question_banks,
        android_webview_cleared,
    )
    .await
    {
        Ok(res) => {
            let message = match (res.question_banks_cleared, res.webview_deferred_clear) {
                (true, true) => {
                    "已清除本地账号、缓存、课表与题库数据；内置网页登录态将在下次授权时自动重置"
                }
                (true, false) => "已清除全部本地账号、缓存、课表、题库与浏览数据",
                (false, true) => {
                    "已清除本地账号、缓存与课表数据（本地题库已保留）；内置网页登录态将在下次授权时自动重置"
                }
                (false, false) => "已清除本地账号、缓存、课表与浏览数据（本地题库与刷题记录已保留）",
            };
            Ok(ApiResponse::ok(res, message))
        }
        Err(err) => Ok(ApiResponse::internal_error(format!(
            "清除本地数据失败：{}",
            err
        ))),
    }
}

/// 导出脱敏诊断日志：桌面端导出至下载目录并在资源管理器中定位，Android 端写入缓存并调起系统分享面板。
#[tauri::command]
pub async fn system_export_logs(
    app: AppHandle,
    state: State<'_, AppState>,
    input: Option<ExportLogsInput>,
) -> Result<ApiResponse<ExportLogsResult>, String> {
    let req = input.unwrap_or_default();
    let app_version = app.package_info().version.to_string();
    let platform = runtime_platform_label();
    let (content, line_count) =
        service::build_diagnostic_log_content(&state, &app_version, platform, &req.frontend_logs)
            .await;
    let file_name = service::build_export_log_filename();

    #[cfg(desktop)]
    {
        let (export_dir, keep_previous) = match app.path().download_dir() {
            Ok(dir) => (dir, true),
            Err(_) => (state.base_dir.join("exports"), false),
        };
        let export_path =
            match service::write_exported_log_file(&export_dir, &file_name, &content, keep_previous)
            {
                Ok(path) => path,
                Err(err) => return Ok(ApiResponse::internal_error(err)),
            };

        let opened_location = app.opener().reveal_item_in_dir(&export_path).is_ok();
        log_info(
            "system",
            format!(
                "已导出桌面端诊断日志（lines={}, bytes={}, revealed={}）",
                line_count,
                content.len(),
                opened_location
            ),
        );
        let result = service::build_export_result(
            file_name,
            export_path.clone(),
            content,
            line_count,
            opened_location,
            false,
        );
        let msg = if opened_location {
            format!("日志已导出并定位：{}", export_path.display())
        } else {
            format!("日志已导出至：{}", export_path.display())
        };
        return Ok(ApiResponse::ok(result, msg));
    }

    #[cfg(target_os = "android")]
    {
        let export_dir = app
            .path()
            .app_cache_dir()
            .unwrap_or_else(|_| state.base_dir.clone())
            .join("exports");
        let export_path = match service::write_exported_log_file(&export_dir, &file_name, &content, false) {
            Ok(path) => path,
            Err(err) => return Ok(ApiResponse::internal_error(err)),
        };

        let should_share = req.share_on_mobile.unwrap_or(true);
        let mut shared_via_system = false;
        if should_share {
            let path_str = export_path.to_string_lossy().to_string();
            match app
                .android_auth()
                .share_file(
                    path_str,
                    "text/plain".to_string(),
                    "导出 SuperWZBC 诊断日志".to_string(),
                )
                .await
            {
                Ok(()) => shared_via_system = true,
                Err(err) => {
                    log_warn("system", format!("Android 调起系统分享日志失败：{}", err));
                }
            }
        }

        log_info(
            "system",
            format!(
                "已生成 Android 诊断日志（lines={}, bytes={}, shared={}）",
                line_count,
                content.len(),
                shared_via_system
            ),
        );
        let result = service::build_export_result(
            file_name,
            export_path,
            content,
            line_count,
            false,
            shared_via_system,
        );
        let msg = if shared_via_system {
            "已生成脱敏日志并调起系统分享面板"
        } else {
            "已生成脱敏日志，可直接复制内容进行反馈"
        };
        return Ok(ApiResponse::ok(result, msg));
    }

    #[cfg(target_os = "ios")]
    {
        let export_dir = app
            .path()
            .app_cache_dir()
            .unwrap_or_else(|_| state.base_dir.clone())
            .join("exports");
        let export_path =
            match service::write_exported_log_file(&export_dir, &file_name, &content, false) {
                Ok(path) => path,
                Err(err) => return Ok(ApiResponse::internal_error(err)),
            };

        let should_share = req.share_on_mobile.unwrap_or(true);
        let mut shared_via_system = false;
        if should_share {
            let path_str = export_path.to_string_lossy().to_string();
            match app
                .ios_auth()
                .share_file(
                    path_str,
                    "text/plain".to_string(),
                    "导出 SuperWZBC 诊断日志".to_string(),
                )
                .await
            {
                Ok(()) => shared_via_system = true,
                Err(err) => {
                    log_warn("system", format!("iOS 调起系统分享日志失败：{}", err));
                }
            }
        }

        log_info(
            "system",
            format!(
                "已生成 iOS 诊断日志（lines={}, bytes={}, shared={}）",
                line_count,
                content.len(),
                shared_via_system
            ),
        );
        let result = service::build_export_result(
            file_name,
            export_path,
            content,
            line_count,
            false,
            shared_via_system,
        );
        let msg = if shared_via_system {
            "已生成脱敏日志并调起系统分享面板"
        } else {
            "已生成脱敏日志，可直接复制内容进行反馈"
        };
        return Ok(ApiResponse::ok(result, msg));
    }

    #[cfg(not(any(desktop, target_os = "android", target_os = "ios")))]
    {
        let export_dir = state.base_dir.join("exports");
        let export_path =
            match service::write_exported_log_file(&export_dir, &file_name, &content, false) {
                Ok(path) => path,
                Err(err) => return Ok(ApiResponse::internal_error(err)),
            };
        let result =
            service::build_export_result(file_name, export_path, content, line_count, false, false);
        Ok(ApiResponse::ok(result, "已导出脱敏诊断日志"))
    }
}

/// 获取友情链接清单（单点白名单真相源）。
#[tauri::command]
pub async fn system_list_friend_links() -> Result<ApiResponse<Vec<FriendLinkItem>>, String> {
    let links = service::list_friend_links();
    if links.is_empty() {
        Ok(ApiResponse::empty(links, "暂未配置友情链接"))
    } else {
        Ok(ApiResponse::ok(links, "已加载友情链接列表"))
    }
}

/// 通过系统默认浏览器打开白名单中的友情链接（Windows / Android 双端适配）。
#[tauri::command]
pub async fn system_open_friend_link(
    app: AppHandle,
    input: OpenFriendLinkInput,
) -> Result<ApiResponse<()>, String> {
    let target_url = match service::resolve_friend_link_url(&input.id) {
        Ok(url) => url,
        Err(err) => return Ok(ApiResponse::validation_error(err)),
    };

    match app.opener().open_url(target_url, None::<&str>) {
        Ok(()) => {
            log_info("system", format!("已通过系统浏览器打开友情链接 id={}", input.id));
            Ok(ApiResponse::ok((), "已在系统浏览器中打开项目链接"))
        }
        Err(err) => {
            log_warn("system", format!("打开友情链接 id={} 失败：{}", input.id, err));
            Ok(ApiResponse::internal_error(format!(
                "调用系统浏览器打开链接失败：{}",
                err
            )))
        }
    }
}
