pub mod db;
pub mod http;
pub mod legacy_migration;
pub mod logger;
pub mod storage;
pub mod theme;
pub mod time;
pub mod vault;

use serde::{Deserialize, Serialize};

/// 统一的后端接口状态码，供前端区分正常、空数据占位、未接入与认证失效等场景。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum ApiCode {
    Ok,
    Empty,
    NotImplemented,
    Unauthenticated,
    SessionExpired,
    ValidationError,
    InternalError,
}

/// 统一的 Tauri Command 返回包结构。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApiResponse<T> {
    pub ok: bool,
    pub code: ApiCode,
    pub message: String,
    pub data: Option<T>,
}

impl<T> ApiResponse<T> {
    pub fn ok(data: T, message: impl Into<String>) -> Self {
        Self {
            ok: true,
            code: ApiCode::Ok,
            message: message.into(),
            data: Some(data),
        }
    }

    pub fn empty(data: T, message: impl Into<String>) -> Self {
        Self {
            ok: true,
            code: ApiCode::Empty,
            message: message.into(),
            data: Some(data),
        }
    }

    pub fn unauthenticated(message: impl Into<String>) -> Self {
        Self {
            ok: false,
            code: ApiCode::Unauthenticated,
            message: message.into(),
            data: None,
        }
    }

    pub fn session_expired(message: impl Into<String>) -> Self {
        Self {
            ok: false,
            code: ApiCode::SessionExpired,
            message: message.into(),
            data: None,
        }
    }

    pub fn not_implemented(message: impl Into<String>) -> Self {
        Self {
            ok: false,
            code: ApiCode::NotImplemented,
            message: message.into(),
            data: None,
        }
    }

    pub fn validation_error(message: impl Into<String>) -> Self {
        Self {
            ok: false,
            code: ApiCode::ValidationError,
            message: message.into(),
            data: None,
        }
    }

    pub fn internal_error(message: impl Into<String>) -> Self {
        Self {
            ok: false,
            code: ApiCode::InternalError,
            message: message.into(),
            data: None,
        }
    }
}
