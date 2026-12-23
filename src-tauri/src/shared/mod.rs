pub mod db;
pub mod http;
pub mod logger;
pub mod school;
pub mod storage;
pub mod theme;
pub mod time;
pub mod vault;

use serde::{Deserialize, Serialize};

/// 统一的后端接口状态码（覆盖本地业务、云同步额度、版本冲突、多校隔离与邀请码准入）。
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
    QuotaExceeded,
    UploadPaused,
    VersionConflict,
    SchoolMismatch,
    BackupInvalid,
    SyncBatchPending,
    InviteRequired,
    InviteInvalid,
    MfaRequired,
    Forbidden,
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

    pub fn err(code: ApiCode, message: impl Into<String>) -> Self {
        Self {
            ok: false,
            code,
            message: message.into(),
            data: None,
        }
    }

    pub fn unauthenticated(message: impl Into<String>) -> Self {
        Self::err(ApiCode::Unauthenticated, message)
    }

    pub fn session_expired(message: impl Into<String>) -> Self {
        Self::err(ApiCode::SessionExpired, message)
    }

    pub fn not_implemented(message: impl Into<String>) -> Self {
        Self::err(ApiCode::NotImplemented, message)
    }

    pub fn validation_error(message: impl Into<String>) -> Self {
        Self::err(ApiCode::ValidationError, message)
    }

    pub fn internal_error(message: impl Into<String>) -> Self {
        Self::err(ApiCode::InternalError, message)
    }

    pub fn quota_exceeded(message: impl Into<String>) -> Self {
        Self::err(ApiCode::QuotaExceeded, message)
    }

    pub fn upload_paused(message: impl Into<String>) -> Self {
        Self::err(ApiCode::UploadPaused, message)
    }

    pub fn version_conflict(data: T, message: impl Into<String>) -> Self {
        Self {
            ok: false,
            code: ApiCode::VersionConflict,
            message: message.into(),
            data: Some(data),
        }
    }

    pub fn school_mismatch(message: impl Into<String>) -> Self {
        Self::err(ApiCode::SchoolMismatch, message)
    }

    pub fn backup_invalid(message: impl Into<String>) -> Self {
        Self::err(ApiCode::BackupInvalid, message)
    }
}
