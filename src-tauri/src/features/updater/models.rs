use serde::{Deserialize, Serialize};

/// 应用更新发布通道。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum UpdateChannel {
    #[default]
    Stable,
    Beta,
}

impl UpdateChannel {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Stable => "stable",
            Self::Beta => "beta",
        }
    }

    /// 返回请求 CrabNebula Cloud 时附加的 `channel` 查询参数（`stable` 对应默认主通道，传 `None`）。
    pub const fn query_param(self) -> Option<&'static str> {
        match self {
            Self::Stable => None,
            Self::Beta => Some("beta"),
        }
    }
}

/// 应用更新提示级别（结合 `min_supported_version` 裁决最终行为）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum UpdateMode {
    /// 可选更新：启动静默检查不弹窗，仅在个人中心展示升级入口；手动检查可弹窗。
    Optional,
    /// 常规/推荐更新（默认）：未忽略时启动弹窗提示，允许忽略此版本或稍后提醒。
    #[default]
    Recommended,
    /// 强制更新：无视忽略记录、高于公告弹窗层级且锁定不可关闭，必须升级。
    Force,
}

impl UpdateMode {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Optional => "optional",
            Self::Recommended => "recommended",
            Self::Force => "force",
        }
    }
}

/// 当前客户端运行平台分类。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum UpdaterPlatform {
    Windows,
    Android,
    Ios,
    Other,
}

/// 当前平台的更新安装策略。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum InstallStrategy {
    /// Windows 桌面端：由 Tauri updater 应用内下载、验签、安装并重启。
    InApp,
    /// Android 端：应用内流式下载 APK、自动校验 SHA-256 并通过 FileProvider 调起系统安装器。
    AndroidApkInstaller,
    /// iOS 端（个人免费签名侧载）：打开无签名 IPA 下载链接或引导通过 SideStore / AltStore / Sideloadly 覆盖重签升级。
    IosSideload,
    /// 兜底策略：调用系统浏览器下载安装包。
    ExternalBrowser,
    /// 其他暂未接入自动更新的平台。
    Unsupported,
}

/// 更新检查状态枚举。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum UpdateCheckStatus {
    Available,
    UpToDate,
    NotConfigured,
    Unsupported,
}

/// 更新执行阶段枚举（通过 `updater://progress` 事件推送给前端）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum UpdateProgressStage {
    Downloading,
    Installing,
    Ready,
    OpenedBrowser,
    OpenedInstaller,
    PermissionRequired,
    Error,
}

/// 客户端当前更新运行时状态（用于个人中心展示基础版本与通道配置）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdaterRuntimeStatus {
    pub current_version: String,
    pub platform: UpdaterPlatform,
    pub channel: String,
    pub supported_channels: Vec<String>,
    pub configured: bool,
    pub install_strategy: InstallStrategy,
    pub provider_name: String,
}

/// 跨端共享的通道更新策略清单（托管于 CrabNebula Cloud 的 `update-policy.json`）。
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdatePolicyManifest {
    #[serde(default)]
    pub version: Option<String>,
    #[serde(default)]
    pub channel: Option<UpdateChannel>,
    #[serde(default)]
    pub update_mode: UpdateMode,
    #[serde(default)]
    pub min_supported_version: Option<String>,
    #[serde(default)]
    pub force_message: Option<String>,
    #[serde(default)]
    pub pub_date: Option<String>,
}

/// 统一的跨端更新检查结果。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateCheckResult {
    pub status: UpdateCheckStatus,
    pub has_update: bool,
    pub current_version: String,
    pub latest_version: Option<String>,
    pub channel: UpdateChannel,
    pub update_mode: UpdateMode,
    pub declared_update_mode: UpdateMode,
    pub min_supported_version: Option<String>,
    pub force_message: Option<String>,
    pub notes: Option<String>,
    pub pub_date: Option<String>,
    pub download_url: Option<String>,
    pub sha256: Option<String>,
    pub file_size: Option<u64>,
    pub install_strategy: InstallStrategy,
    pub checked_at: String,
}

/// CrabNebula Cloud 通用资产托管的 `android-latest.json` 清单结构。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AndroidUpdateManifest {
    pub version: String,
    #[serde(default)]
    pub channel: Option<UpdateChannel>,
    #[serde(default)]
    pub update_mode: Option<UpdateMode>,
    #[serde(default)]
    pub min_supported_version: Option<String>,
    #[serde(default)]
    pub force_message: Option<String>,
    #[serde(default)]
    pub notes: Option<String>,
    #[serde(default)]
    pub pub_date: Option<String>,
    pub url: String,
    #[serde(default)]
    pub sha256: Option<String>,
    #[serde(default)]
    pub abi: Option<String>,
    #[serde(default)]
    pub file_size: Option<u64>,
}

/// CrabNebula Cloud 通用资产托管的 `ios-latest.json` 清单结构（与 Android 保持字段兼容）。
pub type IosUpdateManifest = AndroidUpdateManifest;

/// 更新下载/安装进度事件载荷。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateProgressPayload {
    pub stage: UpdateProgressStage,
    pub downloaded_bytes: u64,
    pub total_bytes: Option<u64>,
    pub percent: Option<u8>,
    pub message: String,
}
