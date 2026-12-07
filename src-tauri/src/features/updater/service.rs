use crate::features::updater::models::{
    InstallStrategy, UpdateCheckResult, UpdateCheckStatus, UpdaterPlatform, UpdaterRuntimeStatus,
};
use crate::features::updater::parser::{
    build_android_manifest_url, is_newer_version, is_placeholder_config, is_placeholder_value,
    parse_android_manifest,
};
use crate::shared::http::HttpClient;
use crate::shared::time::now_iso_shanghai;
use crate::shared::ApiResponse;

/// 更新托管提供方显示名。
pub const UPDATE_PROVIDER_NAME: &str = "CrabNebula Cloud";
/// CrabNebula Cloud 默认边缘 CDN 域名（若后续改用自有域名反代/301，仅需调整此处与白名单）。
pub const CRABNEBULA_CDN_BASE: &str = "https://cdn.crabnebula.app";
/// CrabNebula Cloud 组织 Slug。
pub const CRABNEBULA_ORG_SLUG: &str = "chenni0828";
/// CrabNebula Cloud 应用 Slug。
pub const CRABNEBULA_APP_SLUG: &str = "superwzbc";
/// Android 通用资产更新清单文件名（同一 Release 内与 APK 同步上传）。
pub const ANDROID_MANIFEST_FILENAME: &str = "android-latest.json";
/// 默认发布通道（`None` 表示稳定主通道，测试通道可改为 `Some("beta")`）。
pub const DEFAULT_UPDATE_CHANNEL: Option<&str> = None;
/// 受信任的更新包下载主机白名单。
pub const ALLOWED_UPDATE_HOSTS: &[&str] = &["cdn.crabnebula.app"];
/// 前端订阅下载/安装进度的 Tauri 事件名。
pub const UPDATE_PROGRESS_EVENT: &str = "updater://progress";

pub fn current_platform() -> UpdaterPlatform {
    #[cfg(target_os = "windows")]
    {
        UpdaterPlatform::Windows
    }
    #[cfg(target_os = "android")]
    {
        UpdaterPlatform::Android
    }
    #[cfg(not(any(target_os = "windows", target_os = "android")))]
    {
        UpdaterPlatform::Other
    }
}

pub fn current_install_strategy() -> InstallStrategy {
    #[cfg(desktop)]
    {
        InstallStrategy::InApp
    }
    #[cfg(target_os = "android")]
    {
        InstallStrategy::ExternalBrowser
    }
    #[cfg(not(any(desktop, target_os = "android")))]
    {
        InstallStrategy::Unsupported
    }
}

pub fn current_channel_label() -> String {
    DEFAULT_UPDATE_CHANNEL.unwrap_or("stable").to_string()
}

/// 判断桌面端 Tauri Updater 配置（endpoints + pubkey）是否已完成真实参数替换。
pub fn is_desktop_updater_configured(endpoints: &[String], pubkey: Option<&str>) -> bool {
    let Some(pk) = pubkey else {
        return false;
    };
    if is_placeholder_value(pk) || endpoints.is_empty() {
        return false;
    }
    endpoints.iter().all(|ep| !is_placeholder_value(ep))
}

/// 判断 Android 端 CrabNebula Cloud 托管参数是否已完成真实替换。
pub fn is_android_updater_configured() -> bool {
    !is_placeholder_config(CRABNEBULA_ORG_SLUG, CRABNEBULA_APP_SLUG, None)
}

/// 获取默认 Android 清单拉取 URL。
pub fn default_android_manifest_url() -> String {
    build_android_manifest_url(
        CRABNEBULA_CDN_BASE,
        CRABNEBULA_ORG_SLUG,
        CRABNEBULA_APP_SLUG,
        ANDROID_MANIFEST_FILENAME,
        DEFAULT_UPDATE_CHANNEL,
    )
}

/// 构造运行时更新状态概览（纯函数，无框架依赖）。
pub fn build_runtime_status(current_version: &str, configured: bool) -> UpdaterRuntimeStatus {
    UpdaterRuntimeStatus {
        current_version: current_version.to_string(),
        platform: current_platform(),
        channel: current_channel_label(),
        configured,
        install_strategy: current_install_strategy(),
        provider_name: UPDATE_PROVIDER_NAME.to_string(),
    }
}

/// 构造「尚未配置托管参数」的友好空态响应，避免启动或检查时崩溃。
pub fn build_not_configured_response(
    current_version: &str,
    strategy: InstallStrategy,
) -> ApiResponse<UpdateCheckResult> {
    ApiResponse::empty(
        UpdateCheckResult {
            status: UpdateCheckStatus::NotConfigured,
            has_update: false,
            current_version: current_version.to_string(),
            latest_version: None,
            notes: None,
            pub_date: None,
            download_url: None,
            sha256: None,
            file_size: None,
            install_strategy: strategy,
            checked_at: now_iso_shanghai(),
        },
        "尚未配置 CrabNebula Cloud 托管参数（请替换占位 org/app slug 与签名公钥）",
    )
}

/// 构造「当前已是最新版本」响应。
pub fn build_up_to_date_response(
    current_version: &str,
    strategy: InstallStrategy,
) -> ApiResponse<UpdateCheckResult> {
    ApiResponse::ok(
        UpdateCheckResult {
            status: UpdateCheckStatus::UpToDate,
            has_update: false,
            current_version: current_version.to_string(),
            latest_version: Some(current_version.to_string()),
            notes: None,
            pub_date: None,
            download_url: None,
            sha256: None,
            file_size: None,
            install_strategy: strategy,
            checked_at: now_iso_shanghai(),
        },
        "当前已是最新版本",
    )
}

/// 构造「平台暂不支持」响应。
pub fn build_unsupported_response(current_version: &str) -> ApiResponse<UpdateCheckResult> {
    ApiResponse::empty(
        UpdateCheckResult {
            status: UpdateCheckStatus::Unsupported,
            has_update: false,
            current_version: current_version.to_string(),
            latest_version: None,
            notes: None,
            pub_date: None,
            download_url: None,
            sha256: None,
            file_size: None,
            install_strategy: InstallStrategy::Unsupported,
            checked_at: now_iso_shanghai(),
        },
        "当前运行平台暂未启用自动更新",
    )
}

/// Android 端纯业务检查更新逻辑：请求 `android-latest.json` 并完成版本比较与链接白名单校验。
pub async fn check_android_update(
    http: &HttpClient,
    current_version: &str,
    manifest_url: &str,
    allowed_hosts: &[&str],
) -> ApiResponse<UpdateCheckResult> {
    let resp = match http.get_text(manifest_url, &[], None).await {
        Ok(data) => data,
        Err(err) => {
            return ApiResponse::internal_error(format!("检查 Android 更新失败：{}", err));
        }
    };

    if resp.status == 404 {
        return ApiResponse::internal_error(
            "未找到 Android 更新清单（android-latest.json），请确认最新发布已上传移动端资产",
        );
    }

    if resp.status < 200 || resp.status >= 300 {
        return ApiResponse::internal_error(format!(
            "更新服务返回异常状态码 HTTP {}",
            resp.status
        ));
    }

    let manifest = match parse_android_manifest(&resp.body, allowed_hosts) {
        Ok(parsed) => parsed,
        Err(err) => return ApiResponse::validation_error(err),
    };

    let has_update = match is_newer_version(current_version, &manifest.version) {
        Ok(newer) => newer,
        Err(err) => return ApiResponse::validation_error(err),
    };

    if !has_update {
        return build_up_to_date_response(current_version, InstallStrategy::ExternalBrowser);
    }

    let latest_version = manifest.version.clone();
    ApiResponse::ok(
        UpdateCheckResult {
            status: UpdateCheckStatus::Available,
            has_update: true,
            current_version: current_version.to_string(),
            latest_version: Some(latest_version.clone()),
            notes: manifest.notes,
            pub_date: manifest.pub_date,
            download_url: Some(manifest.url),
            sha256: manifest.sha256,
            file_size: manifest.file_size,
            install_strategy: InstallStrategy::ExternalBrowser,
            checked_at: now_iso_shanghai(),
        },
        format!("发现新版本 v{}", latest_version),
    )
}
