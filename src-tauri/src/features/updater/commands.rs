use crate::features::updater::models::{
    UpdateCheckResult, UpdateProgressPayload, UpdateProgressStage, UpdaterRuntimeStatus,
};
#[cfg(desktop)]
use crate::features::updater::models::{InstallStrategy, UpdateCheckStatus};
use crate::features::updater::service;
use crate::shared::storage::AppState;
use crate::shared::ApiResponse;
use tauri::{AppHandle, Emitter, State};

#[cfg(target_os = "android")]
use crate::features::updater::parser;
#[cfg(target_os = "android")]
use tauri_plugin_opener::OpenerExt;

#[cfg(desktop)]
use crate::shared::time::now_iso_shanghai;
#[cfg(desktop)]
use std::sync::atomic::{AtomicU64, Ordering};
#[cfg(desktop)]
use std::sync::Arc;
#[cfg(desktop)]
use tauri_plugin_updater::UpdaterExt;

/// 跨命令暂存最近一次检查到的待安装更新对象，避免安装时重复请求远端。
#[derive(Default)]
pub struct PendingUpdateState {
    #[cfg(desktop)]
    desktop_update: tokio::sync::Mutex<Option<tauri_plugin_updater::Update>>,
    #[cfg(target_os = "android")]
    android_download_url: tokio::sync::Mutex<Option<String>>,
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
    #[cfg(not(any(desktop, target_os = "android")))]
    {
        let _ = app;
        false
    }
}

/// 获取当前应用版本、运行平台、发布通道与更新配置就绪状态。
#[tauri::command]
pub async fn updater_get_status(
    app: AppHandle,
) -> Result<ApiResponse<UpdaterRuntimeStatus>, String> {
    let current_version = app.package_info().version.to_string();
    let configured = is_current_platform_configured(&app);
    Ok(ApiResponse::ok(
        service::build_runtime_status(&current_version, configured),
        "已读取应用版本与更新配置状态",
    ))
}

/// 检查是否有可用更新（Windows 走 CrabNebula /update/，Android 走 /download/.../android-latest.json）。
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

    #[cfg(desktop)]
    {
        let _ = &state;
        let updater = match app.updater() {
            Ok(instance) => instance,
            Err(err) => {
                return Ok(ApiResponse::internal_error(format!(
                    "初始化桌面更新器失败（请确认公钥与端点格式正确）：{}",
                    err
                )));
            }
        };

        match updater.check().await {
            Ok(Some(update)) => {
                let latest_version = update.version.clone();
                let notes = update
                    .body
                    .clone()
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty());
                let pub_date = update.date.map(|d| d.to_string());
                let download_url = Some(update.download_url.to_string());

                let mut guard = pending.desktop_update.lock().await;
                *guard = Some(update);

                Ok(ApiResponse::ok(
                    UpdateCheckResult {
                        status: UpdateCheckStatus::Available,
                        has_update: true,
                        current_version,
                        latest_version: Some(latest_version.clone()),
                        notes,
                        pub_date,
                        download_url,
                        sha256: None,
                        file_size: None,
                        install_strategy: InstallStrategy::InApp,
                        checked_at: now_iso_shanghai(),
                    },
                    format!("发现新版本 v{}", latest_version),
                ))
            }
            Ok(None) => {
                let mut guard = pending.desktop_update.lock().await;
                *guard = None;
                Ok(service::build_up_to_date_response(
                    &current_version,
                    InstallStrategy::InApp,
                ))
            }
            Err(err) => Ok(ApiResponse::internal_error(format!(
                "检查桌面端更新失败：{}",
                err
            ))),
        }
    }

    #[cfg(target_os = "android")]
    {
        let manifest_url = service::default_android_manifest_url();
        let response = service::check_android_update(
            &state.http,
            &current_version,
            &manifest_url,
            service::ALLOWED_UPDATE_HOSTS,
        )
        .await;

        let next_url = response
            .data
            .as_ref()
            .filter(|d| d.has_update)
            .and_then(|d| d.download_url.clone());

        let mut guard = pending.android_download_url.lock().await;
        *guard = next_url;

        Ok(response)
    }

    #[cfg(not(any(desktop, target_os = "android")))]
    {
        let _ = (&state, &pending);
        Ok(service::build_unsupported_response(&current_version))
    }
}

/// 执行更新主动作：Windows 下载验签并安装；Android 唤起系统浏览器下载 APK。
#[tauri::command]
pub async fn updater_install_or_open(
    app: AppHandle,
    pending: State<'_, PendingUpdateState>,
) -> Result<ApiResponse<UpdateProgressPayload>, String> {
    if !is_current_platform_configured(&app) {
        return Ok(ApiResponse::validation_error(
            "尚未配置 CrabNebula Cloud 托管参数，无法执行更新",
        ));
    }

    #[cfg(desktop)]
    {
        let update = {
            let mut guard = pending.desktop_update.lock().await;
            guard.take()
        };

        let Some(update) = update else {
            return Ok(ApiResponse::validation_error(
                "当前没有待安装的更新，请先点击「检查更新」",
            ));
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
                    let prev = downloaded_for_chunk.fetch_add(chunk_length as u64, Ordering::Relaxed);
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
        let download_url = {
            let guard = pending.android_download_url.lock().await;
            guard.clone()
        };

        let Some(raw_url) = download_url else {
            return Ok(ApiResponse::validation_error(
                "当前没有待下载的 APK 更新，请先点击「检查更新」",
            ));
        };

        let validated = match parser::validate_download_url(&raw_url, service::ALLOWED_UPDATE_HOSTS)
        {
            Ok(url) => url,
            Err(err) => return Ok(ApiResponse::validation_error(err)),
        };

        if let Err(err) = app.opener().open_url(validated.as_str(), None::<&str>) {
            return Ok(ApiResponse::internal_error(format!(
                "无法调起系统浏览器下载更新：{}",
                err
            )));
        }

        let payload = UpdateProgressPayload {
            stage: UpdateProgressStage::OpenedBrowser,
            downloaded_bytes: 0,
            total_bytes: None,
            percent: None,
            message: "已调起系统浏览器下载新版 APK，下载完成后点击安装即可覆盖升级".to_string(),
        };
        let _ = app.emit(service::UPDATE_PROGRESS_EVENT, payload.clone());
        Ok(ApiResponse::ok(payload, "已打开浏览器开始下载新版 APK"))
    }

    #[cfg(not(any(desktop, target_os = "android")))]
    {
        let _ = (&app, &pending);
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
