use crate::features::updater::models::{
    InstallStrategy, UpdateCheckResult, UpdateCheckStatus, UpdaterPlatform, UpdaterRuntimeStatus,
};
use crate::features::updater::parser::{
    build_android_manifest_url, is_newer_version, is_placeholder_config, is_placeholder_value,
    parse_android_manifest, parse_ios_manifest, sanitize_apk_filename, validate_download_url,
    verify_sha256_matches,
};
use crate::shared::http::HttpClient;
use crate::shared::time::now_iso_shanghai;
use crate::shared::ApiResponse;
use sha2::{Digest, Sha256};
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};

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
/// iOS 通用资产更新清单文件名（同一 Release 内与无签名 IPA 同步上传）。
pub const IOS_MANIFEST_FILENAME: &str = "ios-latest.json";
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
    #[cfg(target_os = "ios")]
    {
        UpdaterPlatform::Ios
    }
    #[cfg(not(any(target_os = "windows", target_os = "android", target_os = "ios")))]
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
        InstallStrategy::AndroidApkInstaller
    }
    #[cfg(target_os = "ios")]
    {
        InstallStrategy::IosSideload
    }
    #[cfg(not(any(desktop, target_os = "android", target_os = "ios")))]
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

/// 判断 iOS 端 CrabNebula Cloud 托管参数是否已完成真实替换。
pub fn is_ios_updater_configured() -> bool {
    !is_placeholder_config(CRABNEBULA_ORG_SLUG, CRABNEBULA_APP_SLUG, None)
}

/// 获取默认 iOS 清单拉取 URL。
pub fn default_ios_manifest_url() -> String {
    build_android_manifest_url(
        CRABNEBULA_CDN_BASE,
        CRABNEBULA_ORG_SLUG,
        CRABNEBULA_APP_SLUG,
        IOS_MANIFEST_FILENAME,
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

    if resp.status == 429 {
        return ApiResponse::internal_error(
            "更新服务请求过于频繁（HTTP 429），请稍后重试或切换网络环境",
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
        return build_up_to_date_response(current_version, InstallStrategy::AndroidApkInstaller);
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
            install_strategy: InstallStrategy::AndroidApkInstaller,
            checked_at: now_iso_shanghai(),
        },
        format!("发现新版本 v{}", latest_version),
    )
}

/// iOS 端纯业务检查更新逻辑：请求 `ios-latest.json` 并完成版本比较与链接白名单校验。
pub async fn check_ios_update(
    http: &HttpClient,
    current_version: &str,
    manifest_url: &str,
    allowed_hosts: &[&str],
) -> ApiResponse<UpdateCheckResult> {
    let resp = match http.get_text(manifest_url, &[], None).await {
        Ok(data) => data,
        Err(err) => {
            return ApiResponse::internal_error(format!("检查 iOS 更新失败：{}", err));
        }
    };

    if resp.status == 404 {
        return ApiResponse::internal_error(
            "未找到 iOS 更新清单（ios-latest.json），请确认最新发布已上传 iOS 侧载包",
        );
    }

    if resp.status == 429 {
        return ApiResponse::internal_error(
            "更新服务请求过于频繁（HTTP 429），请稍后重试或切换网络环境",
        );
    }

    if resp.status < 200 || resp.status >= 300 {
        return ApiResponse::internal_error(format!(
            "更新服务返回异常状态码 HTTP {}",
            resp.status
        ));
    }

    let manifest = match parse_ios_manifest(&resp.body, allowed_hosts) {
        Ok(parsed) => parsed,
        Err(err) => return ApiResponse::validation_error(err),
    };

    let has_update = match is_newer_version(current_version, &manifest.version) {
        Ok(newer) => newer,
        Err(err) => return ApiResponse::validation_error(err),
    };

    if !has_update {
        return build_up_to_date_response(current_version, InstallStrategy::IosSideload);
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
            install_strategy: InstallStrategy::IosSideload,
            checked_at: now_iso_shanghai(),
        },
        format!("发现新版本 v{}", latest_version),
    )
}

/// 计算本地文件大小与小写十六进制 SHA-256（用于复验已缓存 APK，避免授权返回后重复下载）。
pub fn compute_file_sha256(path: &Path) -> Result<(u64, String), String> {
    let mut file = fs::File::open(path).map_err(|e| format!("打开本地 APK 失败：{}", e))?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 64 * 1024];
    let mut total: u64 = 0;
    loop {
        let read = file
            .read(&mut buf)
            .map_err(|e| format!("读取本地 APK 失败：{}", e))?;
        if read == 0 {
            break;
        }
        hasher.update(&buf[..read]);
        total = total.saturating_add(read as u64);
    }
    let digest = hasher.finalize();
    let hex = digest.iter().map(|b| format!("{:02x}", b)).collect::<String>();
    Ok((total, hex))
}

/// 清理更新缓存目录中的历史 `.apk` / `.part` 文件，防止占用设备存储空间。
pub fn cleanup_old_apk_files(updates_dir: &Path, keep_filename: Option<&str>) {
    let Ok(entries) = fs::read_dir(updates_dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_file() {
            continue;
        }
        let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
            continue;
        };
        if keep_filename == Some(name) {
            continue;
        }
        if name.ends_with(".apk") || name.ends_with(".part") {
            let _ = fs::remove_file(&path);
        }
    }
}

/// Android 端纯业务下载与 SHA-256 校验逻辑：
/// - 校验下载链接白名单；
/// - 若目标 `.apk` 已存在且通过 SHA-256 校验，直接复用（适用于首次开启「未知来源」授权返回后立即续装）；
/// - 否则清理旧包、流式下载并校验 SHA-256，校验失败自动删除损坏文件。
pub async fn download_and_verify_android_apk<F>(
    http: &HttpClient,
    download_url: &str,
    version: &str,
    expected_sha256: Option<&str>,
    expected_file_size: Option<u64>,
    allowed_hosts: &[&str],
    updates_dir: &Path,
    mut on_progress: F,
) -> Result<(PathBuf, u64), String>
where
    F: FnMut(u64, Option<u64>),
{
    let validated = validate_download_url(download_url, allowed_hosts)?;
    let filename = sanitize_apk_filename(version);
    let target_path = updates_dir.join(&filename);

    // 若已存在同版本本地包且完整性校验通过，直接复用避免重复下载
    if target_path.is_file() {
        if let Ok((existing_size, existing_sha)) = compute_file_sha256(&target_path) {
            let size_ok = existing_size > 0
                && expected_file_size
                    .map(|exp| exp == existing_size)
                    .unwrap_or(true);
            if size_ok && verify_sha256_matches(expected_sha256, &existing_sha).is_ok() {
                on_progress(existing_size, Some(existing_size));
                return Ok((target_path, existing_size));
            }
        }
        let _ = fs::remove_file(&target_path);
    }

    cleanup_old_apk_files(updates_dir, None);

    let (downloaded_bytes, actual_sha256) = http
        .download_file_with_sha256(validated.as_str(), &target_path, |done, total| {
            on_progress(done, total.or(expected_file_size));
        })
        .await?;

    if let Err(err) = verify_sha256_matches(expected_sha256, &actual_sha256) {
        let _ = fs::remove_file(&target_path);
        return Err(err);
    }

    Ok((target_path, downloaded_bytes))
}
