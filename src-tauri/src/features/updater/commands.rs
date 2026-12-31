use crate::features::updater::models::{
    UpdateCheckResult, UpdateProgressPayload, UpdateProgressStage, UpdaterRuntimeStatus,
};
#[cfg(desktop)]
use crate::features::updater::models::{InstallStrategy, UpdateChannel, UpdateCheckStatus};
#[cfg(desktop)]
use crate::features::updater::parser::normalize_and_parse_semver;
use crate::features::updater::parser::parse_update_channel;
use crate::features::updater::service;
use crate::shared::logger::{log_info, log_warn};
use crate::shared::storage::AppState;
use crate::shared::ApiResponse;
use tauri::{AppHandle, Emitter, State};

#[cfg(target_os = "android")]
use std::path::PathBuf;
#[cfg(target_os = "android")]
use tauri::Manager;
#[cfg(target_os = "android")]
use tauri_plugin_android_auth::AndroidAuthExt;
#[cfg(target_os = "ios")]
use tauri_plugin_opener::OpenerExt;

#[cfg(desktop)]
use crate::shared::time::now_iso_shanghai;
#[cfg(desktop)]
use std::sync::atomic::{AtomicU64, Ordering};
#[cfg(desktop)]
use std::sync::Arc;
#[cfg(desktop)]
use tauri_plugin_updater::UpdaterExt;

#[cfg(target_os = "android")]
#[derive(Debug, Clone)]
struct PendingAndroidUpdate {
    version: String,
    download_url: String,
    expected_sha256: Option<String>,
    file_size: Option<u64>,
    downloaded_apk_path: Option<PathBuf>,
}

#[cfg(target_os = "ios")]
#[derive(Debug, Clone)]
struct PendingIosUpdate {
    version: String,
    download_url: String,
}

/// 跨命令暂存最近一次检查到的待安装更新对象，避免安装时重复请求远端。
#[derive(Default)]
pub struct PendingUpdateState {
    #[cfg(desktop)]
    desktop_update: tokio::sync::Mutex<Option<tauri_plugin_updater::Update>>,
    #[cfg(desktop)]
    desktop_resolved_channel: tokio::sync::Mutex<Option<UpdateChannel>>,
    #[cfg(desktop)]
    desktop_installing: tokio::sync::Mutex<()>,
    #[cfg(target_os = "android")]
    android_pending: tokio::sync::Mutex<Option<PendingAndroidUpdate>>,
    #[cfg(target_os = "ios")]
    ios_pending: tokio::sync::Mutex<Option<PendingIosUpdate>>,
}

impl PendingUpdateState {
    /// 清除内存中的待安装更新缓存句柄（供全量清理本地数据或切换通道时同步调用）。
    pub async fn clear(&self) {
        #[cfg(desktop)]
        {
            let mut guard = self.desktop_update.lock().await;
            *guard = None;
            let mut ch_guard = self.desktop_resolved_channel.lock().await;
            *ch_guard = None;
        }
        #[cfg(target_os = "android")]
        {
            let mut guard = self.android_pending.lock().await;
            *guard = None;
        }
        #[cfg(target_os = "ios")]
        {
            let mut guard = self.ios_pending.lock().await;
            *guard = None;
        }
    }
}

#[cfg(desktop)]
fn read_desktop_updater_plugin_config(app: &AppHandle) -> (Vec<String>, Option<String>) {
    let Some(updater_cfg) = app.config().plugins.0.get("updater") else {
        return (Vec::new(), None);
    };

    let endpoints = updater_cfg
        .get("endpoints")
        .and_then(|v| v.as_array())
        .map(|items| {
            items
                .iter()
                .filter_map(|item| item.as_str().map(str::to_string))
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();

    let pubkey = updater_cfg
        .get("pubkey")
        .and_then(|v| v.as_str())
        .map(str::to_string);

    (endpoints, pubkey)
}

#[cfg(desktop)]
async fn check_desktop_single_channel(
    app: &AppHandle,
    channel: UpdateChannel,
) -> Result<Option<tauri_plugin_updater::Update>, String> {
    let endpoint_str = service::desktop_endpoint_for_channel(channel);
    let endpoint_url =
        url::Url::parse(&endpoint_str).map_err(|e| format!("更新端点格式无效：{}", e))?;
    let updater = app
        .updater_builder()
        .endpoints(vec![endpoint_url])
        .map_err(|e| format!("配置桌面更新通道失败：{}", e))?
        .build()
        .map_err(|e| format!("初始化桌面更新器失败（请确认公钥与端点格式正确）：{}", e))?;
    updater
        .check()
        .await
        .map_err(|e| format!("检查桌面端更新失败：{}", e))
}

#[cfg(desktop)]
async fn check_desktop_for_channel(
    app: &AppHandle,
    preferred_channel: UpdateChannel,
) -> Result<Option<(UpdateChannel, tauri_plugin_updater::Update)>, String> {
    if preferred_channel == UpdateChannel::Stable {
        return check_desktop_single_channel(app, UpdateChannel::Stable)
            .await
            .map(|opt| opt.map(|u| (UpdateChannel::Stable, u)));
    }

    // Beta 通道：同时检查 beta 与 stable，择取 SemVer 更高者；beta 尚未发版时平滑回落 stable
    let (beta_res, stable_res) = tokio::join!(
        check_desktop_single_channel(app, UpdateChannel::Beta),
        check_desktop_single_channel(app, UpdateChannel::Stable),
    );

    let mut candidates: Vec<(UpdateChannel, tauri_plugin_updater::Update)> = Vec::new();
    let mut stable_err: Option<String> = None;
    let mut beta_err: Option<String> = None;

    match stable_res {
        Ok(Some(u)) => candidates.push((UpdateChannel::Stable, u)),
        Ok(None) => {}
        Err(e) => stable_err = Some(e),
    }

    match beta_res {
        Ok(Some(u)) => candidates.push((UpdateChannel::Beta, u)),
        Ok(None) => {}
        Err(e) => {
            log_warn(
                "updater",
                format!("桌面端 beta 通道检查未命中（将回落稳定通道）：{}", e),
            );
            beta_err = Some(e);
        }
    }

    if candidates.is_empty() {
        if let Some(err) = stable_err {
            return Err(err);
        }
        // stable 已明确返回 None（已是最新），则即使 beta 通道尚未初始化也不报错
        let _ = beta_err;
        return Ok(None);
    }

    let mut best: Option<(UpdateChannel, tauri_plugin_updater::Update)> = None;
    for (ch, upd) in candidates {
        let should_replace = match &best {
            None => true,
            Some((prev_ch, prev_upd)) => {
                match (
                    normalize_and_parse_semver(&upd.version),
                    normalize_and_parse_semver(&prev_upd.version),
                ) {
                    (Ok(next_v), Ok(prev_v)) => {
                        next_v > prev_v
                            || (next_v == prev_v
                                && *prev_ch == UpdateChannel::Beta
                                && ch == UpdateChannel::Stable)
                    }
                    _ => ch == UpdateChannel::Stable,
                }
            }
        };
        if should_replace {
            best = Some((ch, upd));
        }
    }

    Ok(best)
}

fn is_current_platform_configured(app: &AppHandle) -> bool {
    #[cfg(desktop)]
    {
        let (endpoints, pubkey) = read_desktop_updater_plugin_config(app);
        service::is_desktop_updater_configured(&endpoints, pubkey.as_deref())
    }
    #[cfg(target_os = "android")]
    {
        let _ = app;
        service::is_android_updater_configured()
    }
    #[cfg(target_os = "ios")]
    {
        let _ = app;
        service::is_ios_updater_configured()
    }
    #[cfg(not(any(desktop, target_os = "android", target_os = "ios")))]
    {
        let _ = app;
        false
    }
}

/// 获取当前应用版本、运行平台、发布通道与更新配置就绪状态。
#[tauri::command]
pub async fn updater_get_status(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<ApiResponse<UpdaterRuntimeStatus>, String> {
    let current_version = app.package_info().version.to_string();
    let configured = is_current_platform_configured(&app);
    let channel = service::load_update_channel(&state.data_dir);
    Ok(ApiResponse::ok(
        service::build_runtime_status_with_channel(&current_version, channel, configured),
        "已读取应用版本与更新配置状态",
    ))
}

/// 切换本机应用更新通道（`stable` 稳定版 / `beta` 测试版），持久化并清空旧待安装缓存。
#[tauri::command]
pub async fn updater_set_channel(
    app: AppHandle,
    state: State<'_, AppState>,
    pending: State<'_, PendingUpdateState>,
    channel: String,
) -> Result<ApiResponse<UpdaterRuntimeStatus>, String> {
    let parsed = match parse_update_channel(&channel) {
        Ok(c) => c,
        Err(err) => return Ok(ApiResponse::validation_error(err)),
    };

    if let Err(err) = service::save_update_channel(&state.data_dir, parsed) {
        return Ok(ApiResponse::internal_error(err));
    }

    pending.clear().await;
    log_info("updater", format!("已切换应用更新通道至 {}", parsed.as_str()));

    let current_version = app.package_info().version.to_string();
    let configured = is_current_platform_configured(&app);
    let label = match parsed {
        crate::features::updater::models::UpdateChannel::Stable => "稳定版",
        crate::features::updater::models::UpdateChannel::Beta => "测试版",
    };

    Ok(ApiResponse::ok(
        service::build_runtime_status_with_channel(&current_version, parsed, configured),
        format!("已切换至{}更新通道", label),
    ))
}

/// 检查是否有可用更新（Windows 走 CrabNebula /update/ + update-policy.json；移动端走清单 + 双通道比对）。
#[tauri::command]
pub async fn updater_check(
    app: AppHandle,
    state: State<'_, AppState>,
    pending: State<'_, PendingUpdateState>,
) -> Result<ApiResponse<UpdateCheckResult>, String> {
    let current_version = app.package_info().version.to_string();

    if !is_current_platform_configured(&app) {
        return Ok(service::build_not_configured_response(
            &current_version,
            service::current_install_strategy(),
        ));
    }

    let preferred_channel = service::load_update_channel(&state.data_dir);

    #[cfg(desktop)]
    {
        match check_desktop_for_channel(&app, preferred_channel).await {
            Ok(Some((chosen_channel, update))) => {
                let latest_version = update.version.clone();
                let notes = update
                    .body
                    .clone()
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty());
                let pub_date = update.date.map(|d| d.to_string());
                let download_url = Some(update.download_url.to_string());

                let (channel_policy, stable_floor) = tokio::join!(
                    service::fetch_channel_policy(&state.http, chosen_channel),
                    async {
                        if chosen_channel == UpdateChannel::Beta {
                            service::fetch_channel_policy(&state.http, UpdateChannel::Stable).await
                        } else {
                            None
                        }
                    }
                );

                let policy = service::resolve_update_policy(
                    &current_version,
                    &latest_version,
                    None,
                    None,
                    None,
                    channel_policy.as_ref(),
                    stable_floor.as_ref(),
                );

                {
                    let mut guard = pending.desktop_update.lock().await;
                    *guard = Some(update);
                    let mut ch_guard = pending.desktop_resolved_channel.lock().await;
                    *ch_guard = Some(chosen_channel);
                }

                let message = service::format_available_update_message(
                    &latest_version,
                    chosen_channel,
                    policy.effective_mode,
                );
                log_info(
                    "updater",
                    format!(
                        "桌面端发现新版本 v{}（channel={}, mode={}）",
                        latest_version,
                        chosen_channel.as_str(),
                        policy.effective_mode.as_str()
                    ),
                );
                Ok(ApiResponse::ok(
                    UpdateCheckResult {
                        status: UpdateCheckStatus::Available,
                        has_update: true,
                        current_version,
                        latest_version: Some(latest_version),
                        channel: chosen_channel,
                        update_mode: policy.effective_mode,
                        declared_update_mode: policy.declared_mode,
                        min_supported_version: policy.min_supported_version,
                        force_message: policy.force_message,
                        notes,
                        pub_date,
                        download_url,
                        sha256: None,
                        file_size: None,
                        install_strategy: InstallStrategy::InApp,
                        checked_at: now_iso_shanghai(),
                    },
                    message,
                ))
            }
            Ok(None) => {
                {
                    let mut guard = pending.desktop_update.lock().await;
                    *guard = None;
                    let mut ch_guard = pending.desktop_resolved_channel.lock().await;
                    *ch_guard = None;
                }
                Ok(service::build_up_to_date_response_for_channel(
                    &current_version,
                    preferred_channel,
                    InstallStrategy::InApp,
                ))
            }
            Err(err) => {
                log_warn("updater", format!("桌面端检查更新失败：{}", err));
                Ok(ApiResponse::internal_error(err))
            }
        }
    }

    #[cfg(target_os = "android")]
    {
        let response = service::check_mobile_update_for_channel(
            &state.http,
            &current_version,
            preferred_channel,
            crate::features::updater::models::InstallStrategy::AndroidApkInstaller,
            service::ANDROID_MANIFEST_FILENAME,
            service::ALLOWED_UPDATE_HOSTS,
        )
        .await;

        let next_pending = response
            .data
            .as_ref()
            .filter(|d| d.has_update)
            .and_then(|d| {
                let version = d.latest_version.clone()?;
                let download_url = d.download_url.clone()?;
                Some(PendingAndroidUpdate {
                    version,
                    download_url,
                    expected_sha256: d.sha256.clone(),
                    file_size: d.file_size,
                    downloaded_apk_path: None,
                })
            });

        let mut guard = pending.android_pending.lock().await;
        *guard = match (guard.take(), next_pending) {
            (Some(prev), Some(mut next))
                if prev.version == next.version
                    && prev.download_url == next.download_url
                    && prev.expected_sha256 == next.expected_sha256 =>
            {
                next.downloaded_apk_path = prev.downloaded_apk_path;
                Some(next)
            }
            (_, next) => next,
        };

        if response.ok {
            log_info("updater", format!("Android 检查更新完成：{}", response.message));
        } else {
            log_warn("updater", format!("Android 检查更新失败：{}", response.message));
        }
        Ok(response)
    }

    #[cfg(target_os = "ios")]
    {
        let response = service::check_mobile_update_for_channel(
            &state.http,
            &current_version,
            preferred_channel,
            crate::features::updater::models::InstallStrategy::IosSideload,
            service::IOS_MANIFEST_FILENAME,
            service::ALLOWED_UPDATE_HOSTS,
        )
        .await;

        let next_pending = response
            .data
            .as_ref()
            .filter(|d| d.has_update)
            .and_then(|d| {
                let version = d.latest_version.clone()?;
                let download_url = d.download_url.clone()?;
                Some(PendingIosUpdate {
                    version,
                    download_url,
                })
            });

        {
            let mut guard = pending.ios_pending.lock().await;
            *guard = next_pending;
        }

        if response.ok {
            log_info("updater", format!("iOS 检查更新完成：{}", response.message));
        } else {
            log_warn("updater", format!("iOS 检查更新失败：{}", response.message));
        }
        Ok(response)
    }

    #[cfg(not(any(desktop, target_os = "android", target_os = "ios")))]
    {
        let _ = (&state, &pending, preferred_channel);
        Ok(service::build_unsupported_response(&current_version))
    }
}

/// 执行更新主动作：Windows 应用内下载验签安装；Android 应用内流式下载 APK、校验 SHA-256 并调起系统安装器。
#[tauri::command]
pub async fn updater_install_or_open(
    app: AppHandle,
    state: State<'_, AppState>,
    pending: State<'_, PendingUpdateState>,
) -> Result<ApiResponse<UpdateProgressPayload>, String> {
    if !is_current_platform_configured(&app) {
        return Ok(ApiResponse::validation_error(
            "尚未配置 CrabNebula Cloud 托管参数，无法执行更新",
        ));
    }

    #[cfg(desktop)]
    {
        let _install_guard = match pending.desktop_installing.try_lock() {
            Ok(g) => g,
            Err(_) => {
                return Ok(ApiResponse::validation_error(
                    "更新正在下载或安装中，请勿重复点击",
                ));
            }
        };

        let (cached_update, resolved_channel) = {
            let mut guard = pending.desktop_update.lock().await;
            let ch = *pending.desktop_resolved_channel.lock().await;
            (guard.take(), ch)
        };

        // 首次下载失败会消费原 Update 句柄；用户直接点击重试时按原命中通道（或当前持久化通道）重新获取句柄
        let update = match cached_update {
            Some(u) => u,
            None => {
                let target_channel = resolved_channel
                    .unwrap_or_else(|| service::load_update_channel(&state.data_dir));
                match check_desktop_for_channel(&app, target_channel).await {
                    Ok(Some((ch, fresh))) => {
                        let mut ch_guard = pending.desktop_resolved_channel.lock().await;
                        *ch_guard = Some(ch);
                        fresh
                    }
                    Ok(None) => {
                        return Ok(ApiResponse::validation_error(
                            "当前已是最新版本，没有待安装的更新",
                        ));
                    }
                    Err(err) => {
                        return Ok(ApiResponse::internal_error(format!(
                            "重新检查更新失败：{}",
                            err
                        )));
                    }
                }
            }
        };

        let app_for_chunk = app.clone();
        let app_for_finish = app.clone();
        let downloaded_counter = Arc::new(AtomicU64::new(0));
        let downloaded_for_chunk = Arc::clone(&downloaded_counter);
        let downloaded_for_finish = Arc::clone(&downloaded_counter);
        let mut last_percent: Option<u8> = None;

        let install_res = update
            .download_and_install(
                move |chunk_length, content_length| {
                    let prev =
                        downloaded_for_chunk.fetch_add(chunk_length as u64, Ordering::Relaxed);
                    let current = prev.saturating_add(chunk_length as u64);
                    let percent = content_length.and_then(|total| {
                        if total == 0 {
                            None
                        } else {
                            let pct = ((current.saturating_mul(100)) / total).min(100) as u8;
                            Some(pct)
                        }
                    });

                    // 按百分比变化或首片节流推送进度，避免高频 IPC 阻塞 UI
                    let should_emit = match (percent, last_percent) {
                        (Some(curr), Some(prev_pct)) => curr != prev_pct,
                        (Some(_), None) => true,
                        (None, _) => {
                            prev == 0 || current % (256 * 1024) < (chunk_length as u64)
                        }
                    };

                    if should_emit {
                        last_percent = percent;
                        let payload = UpdateProgressPayload {
                            stage: UpdateProgressStage::Downloading,
                            downloaded_bytes: current,
                            total_bytes: content_length,
                            percent,
                            message: match percent {
                                Some(pct) => format!("正在下载更新包（{}%）...", pct),
                                None => "正在下载更新包...".to_string(),
                            },
                        };
                        let _ = app_for_chunk.emit(service::UPDATE_PROGRESS_EVENT, payload);
                    }
                },
                move || {
                    let total = downloaded_for_finish.load(Ordering::Relaxed);
                    let payload = UpdateProgressPayload {
                        stage: UpdateProgressStage::Installing,
                        downloaded_bytes: total,
                        total_bytes: Some(total),
                        percent: Some(100),
                        message: "下载与签名校验完成，正在启动安装程序...".to_string(),
                    };
                    let _ = app_for_finish.emit(service::UPDATE_PROGRESS_EVENT, payload);
                },
            )
            .await;

        let final_downloaded = downloaded_counter.load(Ordering::Relaxed);

        match install_res {
            Ok(()) => {
                let payload = UpdateProgressPayload {
                    stage: UpdateProgressStage::Ready,
                    downloaded_bytes: final_downloaded,
                    total_bytes: Some(final_downloaded),
                    percent: Some(100),
                    message: "更新已准备就绪，重启应用即可生效".to_string(),
                };
                let _ = app.emit(service::UPDATE_PROGRESS_EVENT, payload.clone());
                Ok(ApiResponse::ok(payload, "更新安装已完成，请重启应用"))
            }
            Err(err) => {
                let payload = UpdateProgressPayload {
                    stage: UpdateProgressStage::Error,
                    downloaded_bytes: final_downloaded,
                    total_bytes: None,
                    percent: last_percent,
                    message: format!("更新下载或安装失败：{}", err),
                };
                let _ = app.emit(service::UPDATE_PROGRESS_EVENT, payload);
                Ok(ApiResponse::internal_error(format!(
                    "更新下载或安装失败：{}",
                    err
                )))
            }
        }
    }

    #[cfg(target_os = "android")]
    {
        let target = {
            let guard = pending.android_pending.lock().await;
            guard.clone()
        };

        let Some(target) = target else {
            return Ok(ApiResponse::validation_error(
                "当前没有待安装的 APK 更新，请先点击「检查更新」",
            ));
        };

        let updates_dir = app
            .path()
            .app_cache_dir()
            .unwrap_or_else(|_| state.base_dir.clone())
            .join("updates");

        let app_for_progress = app.clone();
        let mut last_percent: Option<u8> = None;
        let mut last_emitted_bytes: u64 = 0;

        let download_res = service::download_and_verify_android_apk(
            &state.http,
            &target.download_url,
            &target.version,
            target.expected_sha256.as_deref(),
            target.file_size,
            service::ALLOWED_UPDATE_HOSTS,
            &updates_dir,
            move |downloaded, total| {
                let percent = total.and_then(|t| {
                    if t == 0 {
                        None
                    } else {
                        Some(((downloaded.saturating_mul(100)) / t).min(100) as u8)
                    }
                });
                let should_emit = match (percent, last_percent) {
                    (Some(curr), Some(prev)) => curr != prev,
                    (Some(_), None) => true,
                    (None, _) => {
                        last_emitted_bytes == 0
                            || downloaded.saturating_sub(last_emitted_bytes) >= 256 * 1024
                    }
                };
                if should_emit {
                    last_percent = percent;
                    last_emitted_bytes = downloaded;
                    let payload = UpdateProgressPayload {
                        stage: UpdateProgressStage::Downloading,
                        downloaded_bytes: downloaded,
                        total_bytes: total,
                        percent,
                        message: match percent {
                            Some(pct) => format!("正在下载新版 APK（{}%）...", pct),
                            None => "正在下载新版 APK...".to_string(),
                        },
                    };
                    let _ = app_for_progress.emit(service::UPDATE_PROGRESS_EVENT, payload);
                }
            },
        )
        .await;

        let (apk_path, downloaded_bytes) = match download_res {
            Ok(ok) => ok,
            Err(err) => {
                let payload = UpdateProgressPayload {
                    stage: UpdateProgressStage::Error,
                    downloaded_bytes: 0,
                    total_bytes: target.file_size,
                    percent: None,
                    message: err.clone(),
                };
                let _ = app.emit(service::UPDATE_PROGRESS_EVENT, payload);
                return Ok(ApiResponse::internal_error(err));
            }
        };

        {
            let mut guard = pending.android_pending.lock().await;
            if let Some(ref mut item) = *guard {
                if item.version == target.version {
                    item.downloaded_apk_path = Some(apk_path.clone());
                }
            }
        }

        let installing_payload = UpdateProgressPayload {
            stage: UpdateProgressStage::Installing,
            downloaded_bytes,
            total_bytes: Some(downloaded_bytes),
            percent: Some(100),
            message: "下载与 SHA-256 校验通过，正在调起系统安装器...".to_string(),
        };
        let _ = app.emit(service::UPDATE_PROGRESS_EVENT, installing_payload);

        let apk_path_str = apk_path.to_string_lossy().to_string();
        match app.android_auth().install_apk(apk_path_str).await {
            Ok(resp) => {
                let stage = if resp.needs_permission {
                    UpdateProgressStage::PermissionRequired
                } else {
                    UpdateProgressStage::OpenedInstaller
                };
                let payload = UpdateProgressPayload {
                    stage,
                    downloaded_bytes,
                    total_bytes: Some(downloaded_bytes),
                    percent: Some(100),
                    message: resp.message.clone(),
                };
                let _ = app.emit(service::UPDATE_PROGRESS_EVENT, payload.clone());
                Ok(ApiResponse::ok(payload, resp.message))
            }
            Err(err) => {
                let payload = UpdateProgressPayload {
                    stage: UpdateProgressStage::Error,
                    downloaded_bytes,
                    total_bytes: Some(downloaded_bytes),
                    percent: Some(100),
                    message: err.clone(),
                };
                let _ = app.emit(service::UPDATE_PROGRESS_EVENT, payload);
                Ok(ApiResponse::internal_error(err))
            }
        }
    }

    #[cfg(target_os = "ios")]
    {
        let _ = &state;
        let target = {
            let guard = pending.ios_pending.lock().await;
            guard.clone()
        };

        let Some(target) = target else {
            return Ok(ApiResponse::validation_error(
                "当前没有待下载的 iOS 更新，请先点击「检查更新」",
            ));
        };

        let validated = match crate::features::updater::parser::validate_download_url(
            &target.download_url,
            service::ALLOWED_UPDATE_HOSTS,
        ) {
            Ok(url) => url,
            Err(err) => return Ok(ApiResponse::validation_error(err)),
        };

        match app.opener().open_url(validated.as_str(), None::<&str>) {
            Ok(()) => {
                let msg = format!(
                    "已在系统浏览器打开 SuperWZBC v{} 无签名 IPA 下载地址，请使用 SideStore / AltStore / Sideloadly 覆盖签名升级（保留本地数据）。",
                    target.version
                );
                let payload = UpdateProgressPayload {
                    stage: UpdateProgressStage::OpenedBrowser,
                    downloaded_bytes: 0,
                    total_bytes: None,
                    percent: None,
                    message: msg.clone(),
                };
                let _ = app.emit(service::UPDATE_PROGRESS_EVENT, payload.clone());
                log_info("updater", format!("iOS 已调起浏览器下载新版 IPA v{}", target.version));
                Ok(ApiResponse::ok(payload, msg))
            }
            Err(err) => {
                let msg = format!("调起系统浏览器下载 IPA 失败：{}", err);
                let payload = UpdateProgressPayload {
                    stage: UpdateProgressStage::Error,
                    downloaded_bytes: 0,
                    total_bytes: None,
                    percent: None,
                    message: msg.clone(),
                };
                let _ = app.emit(service::UPDATE_PROGRESS_EVENT, payload);
                Ok(ApiResponse::internal_error(msg))
            }
        }
    }

    #[cfg(not(any(desktop, target_os = "android", target_os = "ios")))]
    {
        let _ = (&app, &state, &pending);
        Ok(ApiResponse::not_implemented("当前平台暂不支持执行更新"))
    }
}

/// 重启桌面端应用以应用已完成安装的更新。
#[tauri::command]
pub async fn updater_relaunch(app: AppHandle) -> Result<ApiResponse<bool>, String> {
    #[cfg(desktop)]
    {
        app.restart();
    }

    #[cfg(not(desktop))]
    {
        let _ = app;
        Ok(ApiResponse::not_implemented("当前平台由系统安装程序接管重启"))
    }
}
