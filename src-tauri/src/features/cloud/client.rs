use crate::features::cloud::models::CloudRuntimeConfig;
use crate::shared::ApiCode;
use reqwest::header::{HeaderMap, HeaderValue, AUTHORIZATION, CONTENT_TYPE, COOKIE};
use serde_json::{json, Value};
use std::time::{Duration, Instant};
use tokio::sync::Mutex;

#[derive(Debug, Clone)]
pub struct CoreApiError {
    pub code: ApiCode,
    pub message: String,
    pub data: Option<Value>,
}

impl CoreApiError {
    pub fn internal(msg: impl Into<String>) -> Self {
        Self {
            code: ApiCode::InternalError,
            message: msg.into(),
            data: None,
        }
    }
}

#[derive(Debug, Clone)]
pub struct AppwriteLoginSession {
    pub mfa_enabled: bool,
    pub user_id: String,
    pub session_id: String,
    pub session_secret: String,
}

struct ShortLivedToken {
    scope: String,
    value: HeaderValue,
    created_at: Instant,
}

pub struct CloudHttpClient {
    http: reqwest::Client,
    token: Mutex<Option<ShortLivedToken>>,
}

impl CloudHttpClient {
    pub fn new() -> Result<Self, String> {
        let http = reqwest::Client::builder()
            .user_agent("SuperWZBC/0.3.10")
            .connect_timeout(Duration::from_secs(10))
            .timeout(Duration::from_secs(30))
            .build()
            .map_err(|e| format!("初始化云服务 HTTP 客户端失败：{}", e))?;
        Ok(Self { http, token: Mutex::new(None) })
    }

    /// 通过 Appwrite REST API 执行邮箱密码登录（零 SMTP 依赖，返回加密落盘所需会话凭据）。
    pub async fn appwrite_email_login(
        &self,
        cfg: &CloudRuntimeConfig,
        email: &str,
        password: &str,
        otp: Option<&str>,
        recovery: bool,
    ) -> Result<AppwriteLoginSession, CoreApiError> {
        let base = cfg.appwrite_endpoint.trim_end_matches('/');
        if base.is_empty() || cfg.appwrite_project_id.trim().is_empty() {
            return Err(CoreApiError {
                code: ApiCode::ValidationError,
                message: "尚未配置 Appwrite Endpoint 与 Project ID".to_string(),
                data: None,
            });
        }
        let url = format!("{}/account/sessions/email", base);
        let req_body = serde_json::to_string(&json!({ "email": email.trim(), "password": password }))
            .map_err(|e| CoreApiError::internal(format!("序列化登录请求失败：{}", e)))?;
        let resp = self
            .http
            .post(&url)
            .header("X-Appwrite-Project", cfg.appwrite_project_id.trim())
            .header(CONTENT_TYPE, "application/json")
            .body(req_body)
            .send()
            .await
            .map_err(|e| CoreApiError::internal(format!("连接云端认证服务失败：{}", e)))?;

        let status = resp.status();
        let headers = resp.headers().clone();
        let body_text = resp
            .text()
            .await
            .map_err(|e| CoreApiError::internal(format!("读取云端登录响应失败：{}", e)))?;
        let parsed: Value = serde_json::from_str(&body_text).unwrap_or(Value::Null);

        if !status.is_success() {
            let msg = parsed["message"]
                .as_str()
                .unwrap_or("邮箱或密码不正确，请核对后重试")
                .to_string();
            let code = if status.as_u16() == 401 {
                ApiCode::Unauthenticated
            } else {
                ApiCode::ValidationError
            };
            return Err(CoreApiError {
                code,
                message: msg,
                data: None,
            });
        }

        let user_id = parsed["userId"].as_str().unwrap_or_default().to_string();
        let session_id = parsed["$id"].as_str().unwrap_or_default().to_string();
        let session_secret = extract_appwrite_session_secret(&headers, &parsed, cfg);

        if user_id.is_empty() || session_secret.is_empty() {
            return Err(CoreApiError::internal(
                "云端认证服务未返回有效会话凭据，请检查 Appwrite 项目配置",
            ));
        }

        let mut session = AppwriteLoginSession {
            mfa_enabled: false,
            user_id,
            session_id,
            session_secret,
        };
        if let Err(error) = self.verify_login(cfg, &mut session, otp, recovery).await {
            self.delete_appwrite_current_session(cfg, &session.session_secret).await;
            return Err(error);
        }
        Ok(session)
    }

    async fn verify_login(
        &self,
        cfg: &CloudRuntimeConfig,
        session: &mut AppwriteLoginSession,
        otp: Option<&str>,
        recovery: bool,
    ) -> Result<(), CoreApiError> {
        let project = cfg.appwrite_project_id.trim();
        let url = format!("{}/account", cfg.appwrite_endpoint.trim_end_matches('/'));
        let request = |method, path: &str, secret: &str| {
            self.http.request(method, format!("{url}{path}"))
                .header("X-Appwrite-Project", project)
                .header(COOKIE, format!("a_session_{}={secret}", project.to_ascii_lowercase()))
                .header(CONTENT_TYPE, "application/json")
        };
        let network = |_| CoreApiError::internal("无法连接云端认证服务，请稍后重试");
        let required = |message: &str| CoreApiError {
            code: ApiCode::MfaRequired,
            message: message.to_string(),
            data: None,
        };
        let mut challenged = false;
        loop {
            let response = request(reqwest::Method::GET, "", &session.session_secret)
                .send().await.map_err(network)?;
            let status = response.status();
            let profile: Value = serde_json::from_str(&response.text().await.map_err(network)?)
                .unwrap_or(Value::Null);
            if status.is_success() && profile["$id"].as_str() == Some(session.user_id.as_str()) {
                session.mfa_enabled = profile["mfa"].as_bool().unwrap_or(false);
                return Ok(());
            }
            if challenged || profile["type"] != "user_more_factors_required" {
                return Err(CoreApiError::internal("无法核实登录账号，请重新登录"));
            }
            let code = otp.map(str::trim).filter(|s| !s.is_empty())
                .ok_or_else(|| required("请输入动态码或一次性恢复码"))?;
            let path = "/mfa/challenges";
            let factor = if recovery { "recoverycode" } else { "totp" };
            let response = request(reqwest::Method::POST, path, &session.session_secret)
                .body(json!({ "factor": factor }).to_string())
                .send().await.map_err(network)?;
            if !response.status().is_success() {
                return Err(required("无法发起验证，请检查验证方式或稍后再试"));
            }
            let challenge: Value = serde_json::from_str(&response.text().await.map_err(network)?)
                .unwrap_or(Value::Null);
            let id = challenge["$id"].as_str().ok_or_else(|| required("未获取到验证请求"))?;
            let response = request(reqwest::Method::PUT, path, &session.session_secret)
                .body(json!({ "challengeId": id, "otp": code }).to_string())
                .send().await.map_err(network)?;
            if !response.status().is_success() {
                return Err(required("验证码不正确或已过期，请重试"));
            }
            let headers = response.headers().clone();
            let result: Value = serde_json::from_str(&response.text().await.map_err(network)?)
                .unwrap_or(Value::Null);
            let secret = extract_appwrite_session_secret(&headers, &result, cfg);
            if !secret.is_empty() {
                session.session_secret = secret;
            }
            challenged = true;
        }
    }

    /// 使用会话凭据换取短期 JWT（用于调用 Core API），若不可用则直接回退传 `X-Appwrite-Session`。
    // 客户端只在一次同步或恢复操作中复用。换账号、切换节点和超时都需要重新验证。
    async fn authorization(
        &self,
        cfg: &CloudRuntimeConfig,
        secret: &str,
    ) -> Result<HeaderValue, CoreApiError> {
        let scope = super::packager::hex_sha256(json!([
            cfg.appwrite_endpoint, cfg.appwrite_project_id, cfg.core_api_url, secret
        ]).to_string().as_bytes());
        let mut cached = self.token.lock().await;
        if let Some(token) = cached.as_ref() {
            if token.scope == scope && token.created_at.elapsed() < Duration::from_secs(60) {
                return Ok(token.value.clone());
            }
        }
        let jwt = self.create_appwrite_jwt(cfg, secret).await?;
        let mut value = HeaderValue::from_str(&format!("Bearer {jwt}"))
            .map_err(|_| CoreApiError::internal("云端访问令牌无效"))?;
        value.set_sensitive(true);
        *cached = Some(ShortLivedToken { scope, value: value.clone(), created_at: Instant::now() });
        Ok(value)
    }

    async fn create_appwrite_jwt(
        &self,
        cfg: &CloudRuntimeConfig,
        session_secret: &str,
    ) -> Result<String, CoreApiError> {
        let base = cfg.appwrite_endpoint.trim_end_matches('/');
        let project = cfg.appwrite_project_id.trim();
        let cookie_name = format!("a_session_{}", project.to_ascii_lowercase());
        let fallback_json = serde_json::to_string(&json!({
            cookie_name.clone(): session_secret
        }))
        .unwrap_or_default();

        let url = format!("{}/account/jwt", base);
        let resp = self
            .http
            .post(&url)
            .header("X-Appwrite-Project", project)
            .header("X-Fallback-Cookies", fallback_json)
            .header(COOKIE, format!("{}={}", cookie_name, session_secret))
            .send()
            .await
            .map_err(|e| CoreApiError::internal(format!("换取云端访问令牌失败：{}", e)))?;

        if !resp.status().is_success() {
            if resp.status() != reqwest::StatusCode::UNAUTHORIZED {
                return Err(CoreApiError::internal(format!(
                    "暂时无法验证登录（HTTP {}），请稍后重试", resp.status().as_u16()
                )));
            }
            return Err(CoreApiError {
                code: ApiCode::SessionExpired,
                message: "云账号登录态已失效，请重新登录".to_string(),
                data: None,
            });
        }
        let text = resp
            .text()
            .await
            .map_err(|e| CoreApiError::internal(format!("读取云端令牌响应失败：{}", e)))?;
        let body: Value = serde_json::from_str(&text)
            .map_err(|e| CoreApiError::internal(format!("解析云端令牌响应失败：{}", e)))?;
        body["jwt"]
            .as_str()
            .map(ToString::to_string)
            .ok_or_else(|| CoreApiError::internal("云端未返回 JWT"))
    }

    /// 退出 Appwrite 当前会话（最佳努力，离线时也允许本地清理退出）。
    pub async fn delete_appwrite_current_session(
        &self,
        cfg: &CloudRuntimeConfig,
        session_secret: &str,
    ) {
        let base = cfg.appwrite_endpoint.trim_end_matches('/');
        let project = cfg.appwrite_project_id.trim();
        if base.is_empty() || project.is_empty() || session_secret.is_empty() {
            return;
        }
        let cookie_name = format!("a_session_{}", project.to_ascii_lowercase());
        let url = format!("{}/account/sessions/current", base);
        let _ = self
            .http
            .delete(&url)
            .header("X-Appwrite-Project", project)
            .header(COOKIE, format!("{}={}", cookie_name, session_secret))
            .send()
            .await;
    }

    /// 调用 Function 1 (`core-api`) 统一 JSON 接口并还原 `ApiCode`。
    pub async fn call_core_api(
        &self,
        cfg: &CloudRuntimeConfig,
        method: reqwest::Method,
        path: &str,
        auth_session_secret: Option<&str>,
        body: Option<&Value>,
    ) -> Result<Value, CoreApiError> {
        let base = cfg.core_api_url.trim_end_matches('/');
        if base.is_empty() {
            return Err(CoreApiError {
                code: ApiCode::ValidationError,
                message: "尚未配置云同步核心服务地址（coreApiUrl）".to_string(),
                data: None,
            });
        }

        let mut headers = HeaderMap::new();
        headers.insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));

        if let Some(secret) = auth_session_secret {
            headers.insert(AUTHORIZATION, self.authorization(cfg, secret).await?);
        }

        let url = format!("{}{}", base, path);
        let mut req = self.http.request(method, &url).headers(headers);
        if let Some(payload) = body {
            let serialized = serde_json::to_string(payload)
                .map_err(|e| CoreApiError::internal(format!("序列化请求体失败：{}", e)))?;
            req = req.body(serialized);
        }

        let resp = req
            .send()
            .await
            .map_err(|e| CoreApiError::internal(format!("连接云端同步服务失败：{}", e)))?;

        let status = resp.status();
        let text = resp
            .text()
            .await
            .map_err(|e| CoreApiError::internal(format!("读取云端响应失败：{}", e)))?;
        let parsed: Value = serde_json::from_str(&text).unwrap_or_else(|_| {
            json!({
                "ok": false,
                "code": "INTERNAL_ERROR",
                "message": format!("云端返回非 JSON 响应（HTTP {}）", status.as_u16()),
                "data": null
            })
        });

        let ok = parsed["ok"].as_bool().unwrap_or(false);
        if ok && status.is_success() {
            return Ok(parsed["data"].clone());
        }

        let code_str = parsed["code"].as_str().unwrap_or("INTERNAL_ERROR");
        let code = parse_api_code(code_str, status.as_u16());
        let message = parsed["message"]
            .as_str()
            .unwrap_or("云端服务请求失败")
            .to_string();
        let data = if parsed["data"].is_null() {
            None
        } else {
            Some(parsed["data"].clone())
        };
        Err(CoreApiError {
            code,
            message,
            data,
        })
    }
}

fn extract_appwrite_session_secret(
    headers: &HeaderMap,
    parsed_body: &Value,
    cfg: &CloudRuntimeConfig,
) -> String {
    if let Some(secret) = parsed_body["secret"].as_str().filter(|s| !s.is_empty()) {
        return secret.to_string();
    }
    let cookie_key = format!(
        "a_session_{}",
        cfg.appwrite_project_id.trim().to_ascii_lowercase()
    );
    if let Some(fallback) = headers
        .get("x-fallback-cookies")
        .and_then(|v| v.to_str().ok())
    {
        if let Ok(map) = serde_json::from_str::<serde_json::Map<String, Value>>(fallback) {
            if let Some(s) = map.get(&cookie_key).and_then(|v| v.as_str()) {
                return s.to_string();
            }
            if let Some((_, v)) = map.iter().find(|(k, _)| k.starts_with("a_session_")) {
                if let Some(s) = v.as_str() {
                    return s.to_string();
                }
            }
        }
    }
    for val in headers.get_all("set-cookie") {
        if let Ok(raw) = val.to_str() {
            let first = raw.split(';').next().unwrap_or("").trim();
            if let Some((k, v)) = first.split_once('=') {
                if k.eq_ignore_ascii_case(&cookie_key)
                    || k.to_ascii_lowercase().starts_with("a_session_")
                {
                    return v.to_string();
                }
            }
        }
    }
    String::new()
}

fn parse_api_code(raw: &str, http_status: u16) -> ApiCode {
    match raw {
        "OK" => ApiCode::Ok,
        "EMPTY" => ApiCode::Empty,
        "NOT_IMPLEMENTED" => ApiCode::NotImplemented,
        "UNAUTHENTICATED" => ApiCode::Unauthenticated,
        "SESSION_EXPIRED" => ApiCode::SessionExpired,
        "VALIDATION_ERROR" => ApiCode::ValidationError,
        "QUOTA_EXCEEDED" => ApiCode::QuotaExceeded,
        "UPLOAD_PAUSED" => ApiCode::UploadPaused,
        "VERSION_CONFLICT" => ApiCode::VersionConflict,
        "SCHOOL_MISMATCH" => ApiCode::SchoolMismatch,
        "BACKUP_INVALID" => ApiCode::BackupInvalid,
        "SYNC_BATCH_PENDING" => ApiCode::SyncBatchPending,
        "INVITE_REQUIRED" => ApiCode::InviteRequired,
        "INVITE_INVALID" => ApiCode::InviteInvalid,
        "MFA_REQUIRED" => ApiCode::MfaRequired,
        "FORBIDDEN" => ApiCode::Forbidden,
        _ => match http_status {
            401 => ApiCode::Unauthenticated,
            403 => ApiCode::Forbidden,
            409 => ApiCode::VersionConflict,
            429 => ApiCode::QuotaExceeded,
            503 => ApiCode::UploadPaused,
            _ => ApiCode::InternalError,
        },
    }
}
