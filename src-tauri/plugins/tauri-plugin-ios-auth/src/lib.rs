#[cfg(target_os = "ios")]
use base64::engine::general_purpose::STANDARD as BASE64_STD;
#[cfg(target_os = "ios")]
use base64::Engine;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
#[cfg(target_os = "ios")]
use std::sync::Arc;
use tauri::{plugin::TauriPlugin, Manager, Runtime};

#[cfg(target_os = "ios")]
use tauri::plugin::PluginHandle;

#[cfg(target_os = "ios")]
tauri::ios_plugin_binding!(init_plugin_ios_auth);

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenAuthSessionRequest {
    pub title: String,
    pub url: String,
    pub clear_browsing_data: bool,
    pub intercept_hosts: Vec<String>,
}

#[cfg(target_os = "ios")]
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct PollAuthSessionRequest {
    urls: Vec<String>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IosCookieItem {
    pub name: String,
    pub value: String,
    pub domain: String,
    pub path: String,
    pub secure: bool,
    pub http_only: bool,
}

#[derive(Debug, Clone, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct PollAuthSessionResponse {
    pub alive: bool,
    pub current_url: String,
    #[serde(default)]
    pub cookies_by_url: HashMap<String, Vec<IosCookieItem>>,
}

#[cfg(target_os = "ios")]
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct NavigateAuthSessionRequest {
    url: String,
}

#[cfg(target_os = "ios")]
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct SetAuthTitleRequest {
    title: String,
}

#[cfg(target_os = "ios")]
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct BytesPayload {
    data_base64: String,
}

#[cfg(target_os = "ios")]
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct BytesResponse {
    data_base64: String,
}

#[cfg(target_os = "ios")]
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct SetSystemBarsThemeRequest {
    dark: bool,
}

#[cfg(target_os = "ios")]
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

pub struct IosAuth<R: Runtime> {
    #[cfg(not(target_os = "ios"))]
    _marker: std::marker::PhantomData<fn() -> R>,
    #[cfg(target_os = "ios")]
    handle: Arc<PluginHandle<R>>,
}

impl<R: Runtime> Clone for IosAuth<R> {
    fn clone(&self) -> Self {
        Self {
            #[cfg(not(target_os = "ios"))]
            _marker: std::marker::PhantomData,
            #[cfg(target_os = "ios")]
            handle: Arc::clone(&self.handle),
        }
    }
}

impl<R: Runtime> IosAuth<R> {
    pub async fn open_auth_session(&self, request: OpenAuthSessionRequest) -> Result<(), String> {
        #[cfg(target_os = "ios")]
        {
            self.handle
                .run_mobile_plugin_async::<()>("openAuthSession", request)
                .await
                .map_err(|e| format!("打开 iOS 授权 WebView 失败：{}", e))
        }
        #[cfg(not(target_os = "ios"))]
        {
            let _ = request;
            Err("IosAuth 插件仅在 iOS 平台可用".to_string())
        }
    }

    pub async fn poll_auth_session(
        &self,
        urls: Vec<String>,
    ) -> Result<PollAuthSessionResponse, String> {
        #[cfg(target_os = "ios")]
        {
            self.handle
                .run_mobile_plugin_async::<PollAuthSessionResponse>(
                    "pollAuthSession",
                    PollAuthSessionRequest { urls },
                )
                .await
                .map_err(|e| format!("轮询 iOS 授权状态失败：{}", e))
        }
        #[cfg(not(target_os = "ios"))]
        {
            let _ = urls;
            Err("IosAuth 插件仅在 iOS 平台可用".to_string())
        }
    }

    pub async fn navigate_auth_session(&self, url: String) -> Result<(), String> {
        #[cfg(target_os = "ios")]
        {
            self.handle
                .run_mobile_plugin_async::<()>(
                    "navigateAuthSession",
                    NavigateAuthSessionRequest { url },
                )
                .await
                .map_err(|e| format!("iOS 授权页导航失败：{}", e))
        }
        #[cfg(not(target_os = "ios"))]
        {
            let _ = url;
            Err("IosAuth 插件仅在 iOS 平台可用".to_string())
        }
    }

    pub async fn set_auth_title(&self, title: String) -> Result<(), String> {
        #[cfg(target_os = "ios")]
        {
            self.handle
                .run_mobile_plugin_async::<()>("setAuthTitle", SetAuthTitleRequest { title })
                .await
                .map_err(|e| format!("更新 iOS 授权页标题失败：{}", e))
        }
        #[cfg(not(target_os = "ios"))]
        {
            let _ = title;
            Err("IosAuth 插件仅在 iOS 平台可用".to_string())
        }
    }

    pub async fn close_auth_session(&self) -> Result<(), String> {
        #[cfg(target_os = "ios")]
        {
            self.handle
                .run_mobile_plugin_async::<()>("closeAuthSession", serde_json::json!({}))
                .await
                .map_err(|e| format!("关闭 iOS 授权页失败：{}", e))
        }
        #[cfg(not(target_os = "ios"))]
        {
            Err("IosAuth 插件仅在 iOS 平台可用".to_string())
        }
    }

    pub fn protect_bytes(&self, plain: &[u8]) -> Result<Vec<u8>, String> {
        #[cfg(target_os = "ios")]
        {
            let payload = BytesPayload {
                data_base64: BASE64_STD.encode(plain),
            };
            let resp: BytesResponse = self
                .handle
                .run_mobile_plugin("protectBytes", payload)
                .map_err(|e| format!("iOS Keychain 加密会话数据失败：{}", e))?;
            BASE64_STD
                .decode(resp.data_base64.as_bytes())
                .map_err(|e| format!("解码 iOS Keychain 密文失败：{}", e))
        }
        #[cfg(not(target_os = "ios"))]
        {
            let _ = plain;
            Err("iOS Keychain 加密仅在 iOS 平台可用".to_string())
        }
    }

    pub fn unprotect_bytes(&self, sealed: &[u8]) -> Result<Vec<u8>, String> {
        #[cfg(target_os = "ios")]
        {
            let payload = BytesPayload {
                data_base64: BASE64_STD.encode(sealed),
            };
            let resp: BytesResponse = self
                .handle
                .run_mobile_plugin("unprotectBytes", payload)
                .map_err(|e| format!("iOS Keychain 解密会话数据失败：{}", e))?;
            BASE64_STD
                .decode(resp.data_base64.as_bytes())
                .map_err(|e| format!("解码 iOS Keychain 明文失败：{}", e))
        }
        #[cfg(not(target_os = "ios"))]
        {
            let _ = sealed;
            Err("iOS Keychain 解密仅在 iOS 平台可用".to_string())
        }
    }

    pub async fn set_system_bars_theme(&self, dark: bool) -> Result<(), String> {
        #[cfg(target_os = "ios")]
        {
            self.handle
                .run_mobile_plugin_async::<()>(
                    "setSystemBarsTheme",
                    SetSystemBarsThemeRequest { dark },
                )
                .await
                .map_err(|e| format!("同步 iOS 系统栏主题失败：{}", e))
        }
        #[cfg(not(target_os = "ios"))]
        {
            let _ = dark;
            Err("iOS 系统栏主题同步仅在 iOS 平台可用".to_string())
        }
    }

    pub async fn clear_web_view_data(&self) -> Result<(), String> {
        #[cfg(target_os = "ios")]
        {
            self.handle
                .run_mobile_plugin_async::<()>("clearWebViewData", serde_json::json!({}))
                .await
                .map_err(|e| format!("清理 iOS WebView 数据失败：{}", e))
        }
        #[cfg(not(target_os = "ios"))]
        {
            Err("iOS WebView 清理仅在 iOS 平台可用".to_string())
        }
    }

    pub async fn share_file(
        &self,
        file_path: String,
        mime_type: String,
        title: String,
    ) -> Result<(), String> {
        #[cfg(target_os = "ios")]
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
                .map_err(|e| format!("调起 iOS 系统分享面板失败：{}", e))
        }
        #[cfg(not(target_os = "ios"))]
        {
            let _ = (file_path, mime_type, title);
            Err("iOS 系统文件分享仅在 iOS 平台可用".to_string())
        }
    }

    pub async fn get_safe_area_insets(&self) -> Result<SafeAreaInsets, String> {
        #[cfg(target_os = "ios")]
        {
            self.handle
                .run_mobile_plugin_async::<SafeAreaInsets>(
                    "getSafeAreaInsets",
                    serde_json::json!({}),
                )
                .await
                .map_err(|e| format!("读取 iOS 安全区边距失败：{}", e))
        }
        #[cfg(not(target_os = "ios"))]
        {
            Ok(SafeAreaInsets::default())
        }
    }
}

pub trait IosAuthExt<R: Runtime> {
    fn ios_auth(&self) -> &IosAuth<R>;
}

impl<R: Runtime, T: Manager<R>> IosAuthExt<R> for T {
    fn ios_auth(&self) -> &IosAuth<R> {
        self.state::<IosAuth<R>>().inner()
    }
}

pub fn init<R: Runtime>() -> TauriPlugin<R> {
    tauri::plugin::Builder::new("ios-auth")
        .setup(|app, api| {
            #[cfg(target_os = "ios")]
            {
                let handle = api.register_ios_plugin(init_plugin_ios_auth)?;
                app.manage(IosAuth {
                    handle: Arc::new(handle),
                });
            }
            #[cfg(not(target_os = "ios"))]
            {
                let _ = api;
                app.manage(IosAuth::<R> {
                    _marker: std::marker::PhantomData,
                });
            }
            Ok(())
        })
        .build()
}
