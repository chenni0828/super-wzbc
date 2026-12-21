use base64::engine::general_purpose::STANDARD as BASE64_STD;
use base64::Engine;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::sync::Arc;
use tauri::{plugin::TauriPlugin, Manager, Runtime};

#[cfg(target_os = "android")]
use tauri::plugin::PluginHandle;

#[cfg(target_os = "android")]
const PLUGIN_IDENTIFIER: &str = "com.superwzbc.androidauth";

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenAuthSessionRequest {
    pub title: String,
    pub url: String,
    pub clear_browsing_data: bool,
    pub intercept_hosts: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct PollAuthSessionRequest {
    urls: Vec<String>,
}

#[derive(Debug, Clone, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct PollAuthSessionResponse {
    pub alive: bool,
    pub current_url: String,
    #[serde(default)]
    pub cookies_by_url: HashMap<String, String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct NavigateAuthSessionRequest {
    url: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct SetAuthTitleRequest {
    title: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct BytesPayload {
    data_base64: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct BytesResponse {
    data_base64: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct InstallApkRequest {
    file_path: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InstallApkResponse {
    pub launched: bool,
    pub needs_permission: bool,
    pub message: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct SetSystemBarsThemeRequest {
    dark: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct ShareFileRequest {
    file_path: String,
    mime_type: String,
    title: String,
}

#[derive(Debug, Clone, Copy, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SafeAreaInsets {
    pub top: f64,
    pub right: f64,
    pub bottom: f64,
    pub left: f64,
}

pub struct AndroidAuth<R: Runtime> {
    #[cfg(not(target_os = "android"))]
    _marker: std::marker::PhantomData<fn() -> R>,
    #[cfg(target_os = "android")]
    handle: Arc<PluginHandle<R>>,
}

impl<R: Runtime> Clone for AndroidAuth<R> {
    fn clone(&self) -> Self {
        Self {
            #[cfg(not(target_os = "android"))]
            _marker: std::marker::PhantomData,
            #[cfg(target_os = "android")]
            handle: Arc::clone(&self.handle),
        }
    }
}

impl<R: Runtime> AndroidAuth<R> {
    pub async fn open_auth_session(&self, request: OpenAuthSessionRequest) -> Result<(), String> {
        #[cfg(target_os = "android")]
        {
            self.handle
                .run_mobile_plugin_async::<()>("openAuthSession", request)
                .await
                .map_err(|e| format!("打开 Android 授权 WebView 失败：{}", e))
        }
        #[cfg(not(target_os = "android"))]
        {
            let _ = request;
            Err("AndroidAuth 插件仅在 Android 平台可用".to_string())
        }
    }

    pub async fn poll_auth_session(
        &self,
        urls: Vec<String>,
    ) -> Result<PollAuthSessionResponse, String> {
        #[cfg(target_os = "android")]
        {
            self.handle
                .run_mobile_plugin_async::<PollAuthSessionResponse>(
                    "pollAuthSession",
                    PollAuthSessionRequest { urls },
                )
                .await
                .map_err(|e| format!("轮询 Android 授权状态失败：{}", e))
        }
        #[cfg(not(target_os = "android"))]
        {
            let _ = urls;
            Err("AndroidAuth 插件仅在 Android 平台可用".to_string())
        }
    }

    pub async fn navigate_auth_session(&self, url: String) -> Result<(), String> {
        #[cfg(target_os = "android")]
        {
            self.handle
                .run_mobile_plugin_async::<()>(
                    "navigateAuthSession",
                    NavigateAuthSessionRequest { url },
                )
                .await
                .map_err(|e| format!("Android 授权页导航失败：{}", e))
        }
        #[cfg(not(target_os = "android"))]
        {
            let _ = url;
            Err("AndroidAuth 插件仅在 Android 平台可用".to_string())
        }
    }

    pub async fn set_auth_title(&self, title: String) -> Result<(), String> {
        #[cfg(target_os = "android")]
        {
            self.handle
                .run_mobile_plugin_async::<()>("setAuthTitle", SetAuthTitleRequest { title })
                .await
                .map_err(|e| format!("更新 Android 授权页标题失败：{}", e))
        }
        #[cfg(not(target_os = "android"))]
        {
            let _ = title;
            Err("AndroidAuth 插件仅在 Android 平台可用".to_string())
        }
    }

    pub async fn close_auth_session(&self) -> Result<(), String> {
        #[cfg(target_os = "android")]
        {
            self.handle
                .run_mobile_plugin_async::<()>("closeAuthSession", serde_json::json!({}))
                .await
                .map_err(|e| format!("关闭 Android 授权页失败：{}", e))
        }
        #[cfg(not(target_os = "android"))]
        {
            Err("AndroidAuth 插件仅在 Android 平台可用".to_string())
        }
    }

    pub fn protect_bytes(&self, plain: &[u8]) -> Result<Vec<u8>, String> {
        #[cfg(target_os = "android")]
        {
            let payload = BytesPayload {
                data_base64: BASE64_STD.encode(plain),
            };
            let resp: BytesResponse = self
                .handle
                .run_mobile_plugin("protectBytes", payload)
                .map_err(|e| format!("AndroidKeyStore 加密会话数据失败：{}", e))?;
            BASE64_STD
                .decode(resp.data_base64.as_bytes())
                .map_err(|e| format!("解码 AndroidKeyStore 密文失败：{}", e))
        }
        #[cfg(not(target_os = "android"))]
        {
            let _ = plain;
            Err("AndroidKeyStore 加密仅在 Android 平台可用".to_string())
        }
    }

    pub fn unprotect_bytes(&self, sealed: &[u8]) -> Result<Vec<u8>, String> {
        #[cfg(target_os = "android")]
        {
            let payload = BytesPayload {
                data_base64: BASE64_STD.encode(sealed),
            };
            let resp: BytesResponse = self
                .handle
                .run_mobile_plugin("unprotectBytes", payload)
                .map_err(|e| format!("AndroidKeyStore 解密会话数据失败：{}", e))?;
            BASE64_STD
                .decode(resp.data_base64.as_bytes())
                .map_err(|e| format!("解码 AndroidKeyStore 明文失败：{}", e))
        }
        #[cfg(not(target_os = "android"))]
        {
            let _ = sealed;
            Err("AndroidKeyStore 解密仅在 Android 平台可用".to_string())
        }
    }

    pub async fn install_apk(&self, file_path: String) -> Result<InstallApkResponse, String> {
        #[cfg(target_os = "android")]
        {
            self.handle
                .run_mobile_plugin_async::<InstallApkResponse>(
                    "installApk",
                    InstallApkRequest { file_path },
                )
                .await
                .map_err(|e| format!("调起 Android 系统安装器失败：{}", e))
        }
        #[cfg(not(target_os = "android"))]
        {
            let _ = file_path;
            Err("Android APK 安装仅在 Android 平台可用".to_string())
        }
    }

    pub async fn set_system_bars_theme(&self, dark: bool) -> Result<(), String> {
        #[cfg(target_os = "android")]
        {
            self.handle
                .run_mobile_plugin_async::<()>(
                    "setSystemBarsTheme",
                    SetSystemBarsThemeRequest { dark },
                )
                .await
                .map_err(|e| format!("同步 Android 系统栏主题失败：{}", e))
        }
        #[cfg(not(target_os = "android"))]
        {
            let _ = dark;
            Err("Android 系统栏主题同步仅在 Android 平台可用".to_string())
        }
    }

    pub async fn clear_web_view_data(&self) -> Result<(), String> {
        #[cfg(target_os = "android")]
        {
            self.handle
                .run_mobile_plugin_async::<()>("clearWebViewData", serde_json::json!({}))
                .await
                .map_err(|e| format!("清理 Android WebView 数据失败：{}", e))
        }
        #[cfg(not(target_os = "android"))]
        {
            Err("Android WebView 清理仅在 Android 平台可用".to_string())
        }
    }

    pub async fn share_file(
        &self,
        file_path: String,
        mime_type: String,
        title: String,
    ) -> Result<(), String> {
        #[cfg(target_os = "android")]
        {
            self.handle
                .run_mobile_plugin_async::<()>(
                    "shareFile",
                    ShareFileRequest {
                        file_path,
                        mime_type,
                        title,
                    },
                )
                .await
                .map_err(|e| format!("调起 Android 系统分享失败：{}", e))
        }
        #[cfg(not(target_os = "android"))]
        {
            let _ = (file_path, mime_type, title);
            Err("Android 系统文件分享仅在 Android 平台可用".to_string())
        }
    }

    pub async fn get_safe_area_insets(&self) -> Result<SafeAreaInsets, String> {
        #[cfg(target_os = "android")]
        {
            self.handle
                .run_mobile_plugin_async::<SafeAreaInsets>(
                    "getSafeAreaInsets",
                    serde_json::json!({}),
                )
                .await
                .map_err(|e| format!("读取 Android 安全区边距失败：{}", e))
        }
        #[cfg(not(target_os = "android"))]
        {
            Ok(SafeAreaInsets::default())
        }
    }
}

pub trait AndroidAuthExt<R: Runtime> {
    fn android_auth(&self) -> &AndroidAuth<R>;
}

impl<R: Runtime, T: Manager<R>> AndroidAuthExt<R> for T {
    fn android_auth(&self) -> &AndroidAuth<R> {
        self.state::<AndroidAuth<R>>().inner()
    }
}

pub fn init<R: Runtime>() -> TauriPlugin<R> {
    tauri::plugin::Builder::new("android-auth")
        .setup(|app, api| {
            #[cfg(target_os = "android")]
            {
                let handle = api.register_android_plugin(PLUGIN_IDENTIFIER, "AndroidAuthPlugin")?;
                app.manage(AndroidAuth {
                    handle: Arc::new(handle),
                });
            }
            #[cfg(not(target_os = "android"))]
            {
                let _ = api;
                app.manage(AndroidAuth::<R> {
                    _marker: std::marker::PhantomData,
                });
            }
            Ok(())
        })
        .build()
}
