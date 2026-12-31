use crate::features::updater::models::{
    AndroidUpdateManifest, InstallStrategy, UpdateChannel, UpdateCheckResult, UpdateCheckStatus,
    UpdateMode, UpdatePolicyManifest, UpdaterPlatform, UpdaterRuntimeStatus,
};
use crate::features::updater::parser::{
    build_android_manifest_url, build_desktop_update_endpoint, is_newer_version,
    is_placeholder_config, is_placeholder_value, normalize_and_parse_semver,
    parse_android_manifest, parse_ios_manifest, parse_update_policy_manifest, pick_higher_semver,
    resolve_effective_update_mode, sanitize_apk_filename, validate_download_url,
    verify_sha256_matches,
};
use crate::shared::http::HttpClient;
use crate::shared::logger::log_warn;
use crate::shared::time::now_iso_shanghai;
use crate::shared::ApiResponse;
use serde::{Deserialize, Serialize};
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
/// 跨端共享更新策略清单文件名（托管于同一 Release，承载可选/强制与最低兼容版本）。
pub const UPDATE_POLICY_FILENAME: &str = "update-policy.json";
/// 设备级更新偏好落盘文件名（位于 `<data_dir>`，独立于账号空间且永不上传云端）。
pub const UPDATER_SETTINGS_FILENAME: &str = "updater_settings.json";
/// 默认发布通道（`None` 表示稳定主通道，测试通道可改为 `Some("beta")`）。
pub const DEFAULT_UPDATE_CHANNEL: Option<&str> = None;
/// 客户端支持切换的更新通道列表。
pub const SUPPORTED_UPDATE_CHANNELS: &[&str] = &["stable", "beta"];
/// 受信任的更新包下载主机白名单。
pub const ALLOWED_UPDATE_HOSTS: &[&str] = &["cdn.crabnebula.app"];
/// 前端订阅下载/安装进度的 Tauri 事件名。
pub const UPDATE_PROGRESS_EVENT: &str = "updater://progress";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PersistedUpdaterSettings {
    #[serde(default)]
    channel: UpdateChannel,
}

/// 解析合并后的最终更新策略。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResolvedUpdatePolicy {
    pub effective_mode: UpdateMode,
    pub declared_mode: UpdateMode,
    pub min_supported_version: Option<String>,
    pub force_message: Option<String>,
}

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

/// 从设备本地数据目录读取更新通道偏好（缺失或损坏时安全回落 `Stable`）。
pub fn load_update_channel(data_dir: &Path) -> UpdateChannel {
    let path = data_dir.join(UPDATER_SETTINGS_FILENAME);
    let Ok(raw) = fs::read_to_string(&path) else {
        return UpdateChannel::Stable;
    };
    serde_json::from_str::<PersistedUpdaterSettings>(&raw)
        .map(|s| s.channel)
        .unwrap_or(UpdateChannel::Stable)
}

/// 将更新通道偏好持久化至设备本地数据目录。
pub fn save_update_channel(data_dir: &Path, channel: UpdateChannel) -> Result<(), String> {
    fs::create_dir_all(data_dir).map_err(|e| format!("创建更新配置目录失败：{}", e))?;
    let path = data_dir.join(UPDATER_SETTINGS_FILENAME);
    let tmp_path = data_dir.join(format!("{}.tmp", UPDATER_SETTINGS_FILENAME));
    let payload = serde_json::to_string_pretty(&PersistedUpdaterSettings { channel })
        .map_err(|e| format!("序列化更新通道配置失败：{}", e))?;

    fs::write(&tmp_path, payload.as_bytes())
        .map_err(|e| format!("写入更新通道临时文件失败：{}", e))?;

    if path.exists() {
        let _ = fs::remove_file(&path);
    }
    if let Err(_rename_err) = fs::rename(&tmp_path, &path) {
        let _ = fs::remove_file(&tmp_path);
        fs::write(&path, payload.as_bytes())
            .map_err(|e| format!("保存更新通道配置失败：{}", e))?;
    }
    Ok(())
}

/// 清除设备本地更新通道偏好（恢复默认稳定版通道）。
pub fn reset_update_channel(data_dir: &Path) {
    let path = data_dir.join(UPDATER_SETTINGS_FILENAME);
    if path.exists() {
        let _ = fs::remove_file(&path);
    }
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

/// 按通道构造通用资产清单拉取 URL。
pub fn manifest_url_for_channel(filename: &str, channel: UpdateChannel) -> String {
    build_android_manifest_url(
        CRABNEBULA_CDN_BASE,
        CRABNEBULA_ORG_SLUG,
        CRABNEBULA_APP_SLUG,
        filename,
        channel.query_param(),
    )
}

/// 按通道构造跨端共享更新策略文件 URL（`update-policy.json`）。
pub fn default_policy_manifest_url(channel: UpdateChannel) -> String {
    manifest_url_for_channel(UPDATE_POLICY_FILENAME, channel)
}

/// 按通道构造 Windows 桌面端动态更新端点模板。
pub fn desktop_endpoint_for_channel(channel: UpdateChannel) -> String {
    build_desktop_update_endpoint(
        CRABNEBULA_CDN_BASE,
        CRABNEBULA_ORG_SLUG,
        CRABNEBULA_APP_SLUG,
        channel.query_param(),
    )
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

/// 构造运行时更新状态概览（指定持久化通道）。
pub fn build_runtime_status_with_channel(
    current_version: &str,
    channel: UpdateChannel,
    configured: bool,
) -> UpdaterRuntimeStatus {
    UpdaterRuntimeStatus {
        current_version: current_version.to_string(),
        platform: current_platform(),
        channel: channel.as_str().to_string(),
        supported_channels: SUPPORTED_UPDATE_CHANNELS
            .iter()
            .map(|c| (*c).to_string())
            .collect(),
        configured,
        install_strategy: current_install_strategy(),
        provider_name: UPDATE_PROVIDER_NAME.to_string(),
    }
}

/// 构造运行时更新状态概览（向后兼容默认通道封装）。
pub fn build_runtime_status(current_version: &str, configured: bool) -> UpdaterRuntimeStatus {
    let default_ch = match DEFAULT_UPDATE_CHANNEL {
        Some(ch) if ch.eq_ignore_ascii_case("beta") => UpdateChannel::Beta,
        _ => UpdateChannel::Stable,
    };
    build_runtime_status_with_channel(current_version, default_ch, configured)
}

/// 合并目标版本清单内联策略、通道 `update-policy.json` 及 `stable` 通道最低兼容版本下限。
///
/// 规则：
/// - `update_mode` 仅当策略未绑定 `version` 或与 `latest_version` 一致时生效（避免 CDN 短暂错峰误套旧版策略）；
/// - `min_supported_version` 跨通道取更高者（确保处于 `beta` 通道的旧客户端同样受 `stable` 强制升级线约束）；
/// - 只要 `current_version < min_supported_version`，最终 `effective_mode` 必然升级为 `UpdateMode::Force`。
pub fn resolve_update_policy(
    current_version: &str,
    latest_version: &str,
    inline_mode: Option<UpdateMode>,
    inline_min_version: Option<&str>,
    inline_force_message: Option<&str>,
    channel_policy: Option<&UpdatePolicyManifest>,
    stable_floor_policy: Option<&UpdatePolicyManifest>,
) -> ResolvedUpdatePolicy {
    let policy_matches_latest = |policy: &UpdatePolicyManifest| -> bool {
        match policy.version.as_deref() {
            None => true,
            Some(ver) => match (
                normalize_and_parse_semver(ver),
                normalize_and_parse_semver(latest_version),
            ) {
                (Ok(a), Ok(b)) => a == b,
                _ => ver.eq_ignore_ascii_case(latest_version),
            },
        }
    };

    let declared_mode = inline_mode
        .or_else(|| {
            channel_policy
                .filter(|p| policy_matches_latest(p))
                .map(|p| p.update_mode)
        })
        .unwrap_or(UpdateMode::Recommended);

    let channel_min = channel_policy.and_then(|p| p.min_supported_version.as_deref());
    let stable_min = stable_floor_policy.and_then(|p| p.min_supported_version.as_deref());
    let min_supported_version = pick_higher_semver(
        inline_min_version,
        pick_higher_semver(channel_min, stable_min).as_deref(),
    );

    let effective_mode = resolve_effective_update_mode(
        current_version,
        declared_mode,
        min_supported_version.as_deref(),
    );

    let force_message = inline_force_message
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .or_else(|| {
            channel_policy
                .and_then(|p| p.force_message.as_deref())
                .map(str::to_string)
        })
        .or_else(|| {
            stable_floor_policy
                .and_then(|p| p.force_message.as_deref())
                .map(str::to_string)
        });

    ResolvedUpdatePolicy {
        effective_mode,
        declared_mode,
        min_supported_version,
        force_message,
    }
}

/// 根据更新级别与目标通道生成清晰的用户反馈摘要。
pub fn format_available_update_message(
    latest_version: &str,
    channel: UpdateChannel,
    mode: UpdateMode,
) -> String {
    let channel_prefix = if channel == UpdateChannel::Beta {
        "测试版 "
    } else {
        ""
    };
    match mode {
        UpdateMode::Force => format!("发现必须更新的{}新版本 v{}", channel_prefix, latest_version),
        UpdateMode::Optional => format!("发现可选{}更新 v{}", channel_prefix, latest_version),
        UpdateMode::Recommended => format!("发现{}新版本 v{}", channel_prefix, latest_version),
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
            channel: UpdateChannel::Stable,
            update_mode: UpdateMode::Recommended,
            declared_update_mode: UpdateMode::Recommended,
            min_supported_version: None,
            force_message: None,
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

/// 构造指定通道的「当前已是最新版本」响应。
pub fn build_up_to_date_response_for_channel(
    current_version: &str,
    channel: UpdateChannel,
    strategy: InstallStrategy,
) -> ApiResponse<UpdateCheckResult> {
    ApiResponse::ok(
        UpdateCheckResult {
            status: UpdateCheckStatus::UpToDate,
            has_update: false,
            current_version: current_version.to_string(),
            latest_version: Some(current_version.to_string()),
            channel,
            update_mode: UpdateMode::Recommended,
            declared_update_mode: UpdateMode::Recommended,
            min_supported_version: None,
            force_message: None,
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

/// 构造「当前已是最新版本」响应（默认稳定通道）。
pub fn build_up_to_date_response(
    current_version: &str,
    strategy: InstallStrategy,
) -> ApiResponse<UpdateCheckResult> {
    build_up_to_date_response_for_channel(current_version, UpdateChannel::Stable, strategy)
}

/// 构造「平台暂不支持」响应。
pub fn build_unsupported_response(current_version: &str) -> ApiResponse<UpdateCheckResult> {
    ApiResponse::empty(
        UpdateCheckResult {
            status: UpdateCheckStatus::Unsupported,
            has_update: false,
            current_version: current_version.to_string(),
            latest_version: None,
            channel: UpdateChannel::Stable,
            update_mode: UpdateMode::Recommended,
            declared_update_mode: UpdateMode::Recommended,
            min_supported_version: None,
            force_message: None,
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

/// 拉取指定通道的 `update-policy.json`；文件不存在（404）或网络波动时返回 `None`，不阻断更新检查。
pub async fn fetch_channel_policy(
    http: &HttpClient,
    channel: UpdateChannel,
) -> Option<UpdatePolicyManifest> {
    let url = default_policy_manifest_url(channel);
    let resp = match http.get_text(&url, &[], None).await {
        Ok(r) => r,
        Err(err) => {
            log_warn(
                "updater",
                format!("读取 {} 通道策略清单失败（已降级默认策略）：{}", channel.as_str(), err),
            );
            return None;
        }
    };
    if resp.status == 404 || resp.status < 200 || resp.status >= 300 {
        return None;
    }
    match parse_update_policy_manifest(&resp.body) {
        Ok(parsed) => Some(parsed),
        Err(err) => {
            log_warn(
                "updater",
                format!("解析 {} 通道策略清单失败（已降级默认策略）：{}", channel.as_str(), err),
            );
            None
        }
    }
}

enum MobileManifestFetch {
    Found(AndroidUpdateManifest),
    NotFound,
    Error(ApiResponse<UpdateCheckResult>),
}

async fn fetch_mobile_manifest(
    http: &HttpClient,
    manifest_url: &str,
    strategy: InstallStrategy,
    allowed_hosts: &[&str],
) -> MobileManifestFetch {
    let (platform_label, manifest_name, missing_hint) = match strategy {
        InstallStrategy::IosSideload => (
            "iOS",
            IOS_MANIFEST_FILENAME,
            "请确认最新发布已上传 iOS 侧载包",
        ),
        _ => (
            "Android",
            ANDROID_MANIFEST_FILENAME,
            "请确认最新发布已上传移动端资产",
        ),
    };

    let resp = match http.get_text(manifest_url, &[], None).await {
        Ok(data) => data,
        Err(err) => {
            return MobileManifestFetch::Error(ApiResponse::internal_error(format!(
                "检查 {} 更新失败：{}",
                platform_label, err
            )));
        }
    };

    if resp.status == 404 {
        return MobileManifestFetch::NotFound;
    }

    if resp.status == 429 {
        return MobileManifestFetch::Error(ApiResponse::internal_error(
            "更新服务请求过于频繁（HTTP 429），请稍后重试或切换网络环境",
        ));
    }

    if resp.status < 200 || resp.status >= 300 {
        return MobileManifestFetch::Error(ApiResponse::internal_error(format!(
            "更新服务返回异常状态码 HTTP {}",
            resp.status
        )));
    }

    let parsed = match strategy {
        InstallStrategy::IosSideload => parse_ios_manifest(&resp.body, allowed_hosts),
        _ => parse_android_manifest(&resp.body, allowed_hosts),
    };

    match parsed {
        Ok(manifest) => MobileManifestFetch::Found(manifest),
        Err(err) => {
            let _ = (manifest_name, missing_hint);
            MobileManifestFetch::Error(ApiResponse::validation_error(err))
        }
    }
}

fn build_mobile_available_response(
    current_version: &str,
    manifest: AndroidUpdateManifest,
    resolved_channel: UpdateChannel,
    strategy: InstallStrategy,
    channel_policy: Option<&UpdatePolicyManifest>,
    stable_floor_policy: Option<&UpdatePolicyManifest>,
) -> ApiResponse<UpdateCheckResult> {
    let policy = resolve_update_policy(
        current_version,
        &manifest.version,
        manifest.update_mode,
        manifest.min_supported_version.as_deref(),
        manifest.force_message.as_deref(),
        channel_policy,
        stable_floor_policy,
    );
    let latest_version = manifest.version.clone();
    let message =
        format_available_update_message(&latest_version, resolved_channel, policy.effective_mode);

    ApiResponse::ok(
        UpdateCheckResult {
            status: UpdateCheckStatus::Available,
            has_update: true,
            current_version: current_version.to_string(),
            latest_version: Some(latest_version),
            channel: resolved_channel,
            update_mode: policy.effective_mode,
            declared_update_mode: policy.declared_mode,
            min_supported_version: policy.min_supported_version,
            force_message: policy.force_message,
            notes: manifest.notes,
            pub_date: manifest.pub_date,
            download_url: Some(manifest.url),
            sha256: manifest.sha256,
            file_size: manifest.file_size,
            install_strategy: strategy,
            checked_at: now_iso_shanghai(),
        },
        message,
    )
}

/// 移动端统一多通道检查逻辑：
/// - `Stable` 仅检查稳定通道；
/// - `Beta` 并发检查 `beta` 与 `stable`，取 SemVer 更高者（`beta` 未发版 404 时平滑回落 `stable`），
///   并合并 `stable` 最低兼容版本下限防止旧端绕过强更。
pub async fn check_mobile_update_for_channel(
    http: &HttpClient,
    current_version: &str,
    preferred_channel: UpdateChannel,
    strategy: InstallStrategy,
    manifest_filename: &str,
    allowed_hosts: &[&str],
) -> ApiResponse<UpdateCheckResult> {
    let missing_error = || match strategy {
        InstallStrategy::IosSideload => ApiResponse::internal_error(
            "未找到 iOS 更新清单（ios-latest.json），请确认最新发布已上传 iOS 侧载包",
        ),
        _ => ApiResponse::internal_error(
            "未找到 Android 更新清单（android-latest.json），请确认最新发布已上传移动端资产",
        ),
    };

    if preferred_channel == UpdateChannel::Stable {
        let url = manifest_url_for_channel(manifest_filename, UpdateChannel::Stable);
        let manifest = match fetch_mobile_manifest(http, &url, strategy, allowed_hosts).await {
            MobileManifestFetch::Found(m) => m,
            MobileManifestFetch::NotFound => return missing_error(),
            MobileManifestFetch::Error(resp) => return resp,
        };

        let has_update = match is_newer_version(current_version, &manifest.version) {
            Ok(newer) => newer,
            Err(err) => return ApiResponse::validation_error(err),
        };
        if !has_update {
            return build_up_to_date_response_for_channel(
                current_version,
                UpdateChannel::Stable,
                strategy,
            );
        }

        let policy_opt = if manifest.update_mode.is_none() || manifest.min_supported_version.is_none()
        {
            fetch_channel_policy(http, UpdateChannel::Stable).await
        } else {
            None
        };

        return build_mobile_available_response(
            current_version,
            manifest,
            UpdateChannel::Stable,
            strategy,
            policy_opt.as_ref(),
            None,
        );
    }

    // Beta 通道：并发拉取 beta 与 stable 清单，择取 SemVer 更高者
    let beta_url = manifest_url_for_channel(manifest_filename, UpdateChannel::Beta);
    let stable_url = manifest_url_for_channel(manifest_filename, UpdateChannel::Stable);
    let (beta_res, stable_res) = tokio::join!(
        fetch_mobile_manifest(http, &beta_url, strategy, allowed_hosts),
        fetch_mobile_manifest(http, &stable_url, strategy, allowed_hosts),
    );

    let mut candidates: Vec<(UpdateChannel, AndroidUpdateManifest)> = Vec::new();
    let mut stable_inline_floor: Option<UpdatePolicyManifest> = None;
    let mut first_error: Option<ApiResponse<UpdateCheckResult>> = None;

    match stable_res {
        MobileManifestFetch::Found(m) => {
            if m.min_supported_version.is_some() || m.force_message.is_some() {
                stable_inline_floor = Some(UpdatePolicyManifest {
                    version: Some(m.version.clone()),
                    channel: Some(UpdateChannel::Stable),
                    update_mode: m.update_mode.unwrap_or(UpdateMode::Recommended),
                    min_supported_version: m.min_supported_version.clone(),
                    force_message: m.force_message.clone(),
                    pub_date: m.pub_date.clone(),
                });
            }
            candidates.push((UpdateChannel::Stable, m));
        }
        MobileManifestFetch::NotFound => {}
        MobileManifestFetch::Error(err) => first_error = Some(err),
    }

    match beta_res {
        MobileManifestFetch::Found(m) => candidates.push((UpdateChannel::Beta, m)),
        MobileManifestFetch::NotFound => {}
        MobileManifestFetch::Error(err) => {
            if first_error.is_none() {
                first_error = Some(err);
            }
        }
    }

    if candidates.is_empty() {
        return first_error.unwrap_or_else(missing_error);
    }

    // 过滤严格高于 current_version 的候选，按 SemVer 择高（同版本优先 Stable）
    let mut chosen: Option<(UpdateChannel, AndroidUpdateManifest, semver::Version)> = None;
    for (ch, manifest) in candidates {
        let is_newer = match is_newer_version(current_version, &manifest.version) {
            Ok(v) => v,
            Err(err) => return ApiResponse::validation_error(err),
        };
        if !is_newer {
            continue;
        }
        let Ok(ver) = normalize_and_parse_semver(&manifest.version) else {
            continue;
        };
        let should_replace = match &chosen {
            None => true,
            Some((prev_ch, _, prev_ver)) => {
                ver > *prev_ver || (ver == *prev_ver && *prev_ch == UpdateChannel::Beta && ch == UpdateChannel::Stable)
            }
        };
        if should_replace {
            chosen = Some((ch, manifest, ver));
        }
    }

    let Some((chosen_channel, chosen_manifest, _)) = chosen else {
        return build_up_to_date_response_for_channel(
            current_version,
            preferred_channel,
            strategy,
        );
    };

    let need_channel_policy = chosen_manifest.update_mode.is_none()
        || chosen_manifest.min_supported_version.is_none();
    let need_stable_floor =
        chosen_channel == UpdateChannel::Beta && stable_inline_floor.is_none();

    let (channel_policy, fetched_stable_policy) = tokio::join!(
        async {
            if need_channel_policy {
                fetch_channel_policy(http, chosen_channel).await
            } else {
                None
            }
        },
        async {
            if need_stable_floor {
                fetch_channel_policy(http, UpdateChannel::Stable).await
            } else {
                None
            }
        }
    );

    let stable_floor = stable_inline_floor.or(fetched_stable_policy);

    build_mobile_available_response(
        current_version,
        chosen_manifest,
        chosen_channel,
        strategy,
        channel_policy.as_ref(),
        stable_floor.as_ref(),
    )
}

/// Android 端纯业务检查更新逻辑：请求指定 `android-latest.json` 并完成版本比较、策略裁决与链接白名单校验。
pub async fn check_android_update(
    http: &HttpClient,
    current_version: &str,
    manifest_url: &str,
    allowed_hosts: &[&str],
) -> ApiResponse<UpdateCheckResult> {
    let manifest = match fetch_mobile_manifest(
        http,
        manifest_url,
        InstallStrategy::AndroidApkInstaller,
        allowed_hosts,
    )
    .await
    {
        MobileManifestFetch::Found(m) => m,
        MobileManifestFetch::NotFound => {
            return ApiResponse::internal_error(
                "未找到 Android 更新清单（android-latest.json），请确认最新发布已上传移动端资产",
            );
        }
        MobileManifestFetch::Error(resp) => return resp,
    };

    let has_update = match is_newer_version(current_version, &manifest.version) {
        Ok(newer) => newer,
        Err(err) => return ApiResponse::validation_error(err),
    };

    if !has_update {
        return build_up_to_date_response(current_version, InstallStrategy::AndroidApkInstaller);
    }

    let resolved_channel = manifest.channel.unwrap_or(UpdateChannel::Stable);
    build_mobile_available_response(
        current_version,
        manifest,
        resolved_channel,
        InstallStrategy::AndroidApkInstaller,
        None,
        None,
    )
}

/// iOS 端纯业务检查更新逻辑：请求指定 `ios-latest.json` 并完成版本比较、策略裁决与链接白名单校验。
pub async fn check_ios_update(
    http: &HttpClient,
    current_version: &str,
    manifest_url: &str,
    allowed_hosts: &[&str],
) -> ApiResponse<UpdateCheckResult> {
    let manifest = match fetch_mobile_manifest(
        http,
        manifest_url,
        InstallStrategy::IosSideload,
        allowed_hosts,
    )
    .await
    {
        MobileManifestFetch::Found(m) => m,
        MobileManifestFetch::NotFound => {
            return ApiResponse::internal_error(
                "未找到 iOS 更新清单（ios-latest.json），请确认最新发布已上传 iOS 侧载包",
            );
        }
        MobileManifestFetch::Error(resp) => return resp,
    };

    let has_update = match is_newer_version(current_version, &manifest.version) {
        Ok(newer) => newer,
        Err(err) => return ApiResponse::validation_error(err),
    };

    if !has_update {
        return build_up_to_date_response(current_version, InstallStrategy::IosSideload);
    }

    let resolved_channel = manifest.channel.unwrap_or(UpdateChannel::Stable);
    build_mobile_available_response(
        current_version,
        manifest,
        resolved_channel,
        InstallStrategy::IosSideload,
        None,
        None,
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
