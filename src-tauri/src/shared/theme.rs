use crate::shared::ApiResponse;

#[cfg(target_os = "android")]
use tauri_plugin_android_auth::AndroidAuthExt;

/// 跨端同步原生窗口/系统栏深浅色主题：
/// - 桌面端（Windows 等）：通过 `WebviewWindow::set_theme` 同步原生标题栏；
/// - Android 端：通过自研插件 `setSystemBarsTheme` 同步 Edge-to-Edge 状态栏与导航栏图标深浅。
#[tauri::command]
pub async fn app_set_native_theme(app: tauri::AppHandle, theme: String) -> ApiResponse<()> {
    let normalized = theme.trim().to_ascii_lowercase();
    let is_dark = match normalized.as_str() {
        "dark" => true,
        "light" => false,
        _ => return ApiResponse::validation_error("不支持的主题值，仅支持 light 或 dark"),
    };

    #[cfg(desktop)]
    {
        use tauri::Manager;
        if let Some(window) = app.get_webview_window("main") {
            let target = if is_dark {
                tauri::Theme::Dark
            } else {
                tauri::Theme::Light
            };
            if let Err(err) = window.set_theme(Some(target)) {
                return ApiResponse::internal_error(format!("同步桌面窗口主题失败：{}", err));
            }
        }
    }

    #[cfg(target_os = "android")]
    {
        if let Err(err) = app.android_auth().set_system_bars_theme(is_dark).await {
            return ApiResponse::internal_error(err);
        }
    }

    #[cfg(not(any(desktop, target_os = "android")))]
    let _ = (&app, is_dark);

    ApiResponse::ok((), "原生主题已同步")
}
