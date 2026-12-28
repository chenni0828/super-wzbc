use crate::shared::ApiResponse;
use serde::{Deserialize, Serialize};

#[cfg(target_os = "android")]
use tauri_plugin_android_auth::AndroidAuthExt;
#[cfg(target_os = "ios")]
use tauri_plugin_ios_auth::IosAuthExt;

#[derive(Debug, Clone, Copy, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppSafeAreaInsets {
    pub top: f64,
    pub right: f64,
    pub bottom: f64,
    pub left: f64,
}

/// 读取当前平台系统栏 / 挖孔安全区边距（CSS 像素 / dp）：
/// - Android 端通过 WindowInsetsCompat 读取真实状态栏、导航栏与挖孔边距，兜底部分 WebView `env(safe-area-inset-*)` 为 0 的问题；
/// - 桌面端返回全 0。
#[tauri::command]
pub async fn app_get_safe_area_insets(app: tauri::AppHandle) -> ApiResponse<AppSafeAreaInsets> {
    #[cfg(target_os = "android")]
    {
        match app.android_auth().get_safe_area_insets().await {
            Ok(insets) => {
                return ApiResponse::ok(
                    AppSafeAreaInsets {
                        top: insets.top,
                        right: insets.right,
                        bottom: insets.bottom,
                        left: insets.left,
                    },
                    "安全区边距已读取",
                );
            }
            Err(err) => return ApiResponse::internal_error(err),
        }
    }

    #[cfg(target_os = "ios")]
    {
        match app.ios_auth().get_safe_area_insets().await {
            Ok(insets) => {
                return ApiResponse::ok(
                    AppSafeAreaInsets {
                        top: insets.top,
                        right: insets.right,
                        bottom: insets.bottom,
                        left: insets.left,
                    },
                    "安全区边距已读取",
                );
            }
            Err(err) => return ApiResponse::internal_error(err),
        }
    }

    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        let _ = &app;
        ApiResponse::ok(AppSafeAreaInsets::default(), "桌面端无需额外安全区边距")
    }
}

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

    #[cfg(target_os = "ios")]
    {
        if let Err(err) = app.ios_auth().set_system_bars_theme(is_dark).await {
            return ApiResponse::internal_error(err);
        }
    }

    #[cfg(not(any(desktop, target_os = "android", target_os = "ios")))]
    let _ = (&app, is_dark);

    ApiResponse::ok((), "原生主题已同步")
}
