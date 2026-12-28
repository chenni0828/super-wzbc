use crate::features::tasks::models::{
    OpenTaskActionInput, TasksListResponse, TasksQuery, TasksSummary, TasksSyncProgress,
    UpdateTaskIgnoreInput,
};
use crate::features::tasks::service;
use crate::shared::storage::AppState;
use crate::shared::ApiResponse;
use std::sync::Arc;
use tauri::{AppHandle, Emitter, State};
#[cfg(desktop)]
use tauri::{webview::NewWindowResponse, Manager, Url, WebviewUrl, WebviewWindowBuilder};
#[cfg(target_os = "android")]
use tauri_plugin_android_auth::{AndroidAuthExt, OpenAuthSessionRequest};
#[cfg(target_os = "ios")]
use tauri_plugin_ios_auth::{IosAuthExt, OpenAuthSessionRequest};

#[cfg(desktop)]
const CHAOXING_TASK_VIEWER_LABEL: &str = "chaoxing-task-viewer";

/// 获取首页学习通待办摘要（严格拆分 pendingCount 与 overdueCount）
#[tauri::command]
pub async fn tasks_get_summary(
    state: State<'_, AppState>,
) -> Result<ApiResponse<TasksSummary>, String> {
    Ok(service::get_summary(&state).await)
}

/// 获取学习通任务列表（支持 all / pending / overdue / completed 筛选）
#[tauri::command]
pub async fn tasks_list(
    state: State<'_, AppState>,
    query: TasksQuery,
) -> Result<ApiResponse<TasksListResponse>, String> {
    Ok(service::list_tasks(&state, query).await)
}

/// 手动同步学习通待办，并通过 `tasks://sync-progress` 推送逐门课程进度。
#[tauri::command]
pub async fn tasks_refresh(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<ApiResponse<TasksListResponse>, String> {
    let _ = app.emit(
        service::TASKS_SYNC_PROGRESS_EVENT,
        TasksSyncProgress {
            phase: "running".to_string(),
            current: None,
            total: None,
            percent: Some(8),
            message: "正在获取学习通在修课程列表…".to_string(),
        },
    );

    let app_for_cb = app.clone();
    let on_progress: Arc<dyn Fn(Option<u32>, Option<u32>, String) + Send + Sync> =
        Arc::new(move |current, total, message| {
            let percent = match (current, total) {
                (Some(done), Some(tot)) if tot > 0 => {
                    Some(((12 + done.saturating_mul(83) / tot).min(95)) as u8)
                }
                (Some(0), Some(0)) => Some(95),
                _ => Some(12),
            };
            let _ = app_for_cb.emit(
                service::TASKS_SYNC_PROGRESS_EVENT,
                TasksSyncProgress {
                    phase: "running".to_string(),
                    current,
                    total,
                    percent,
                    message,
                },
            );
        });

    let res = service::refresh_tasks_with_progress(&state, on_progress).await;
    let _ = app.emit(
        service::TASKS_SYNC_PROGRESS_EVENT,
        TasksSyncProgress {
            phase: if res.ok {
                "completed".to_string()
            } else {
                "failed".to_string()
            },
            current: None,
            total: None,
            percent: if res.ok { Some(100) } else { Some(0) },
            message: res.message.clone(),
        },
    );
    Ok(res)
}

/// 更新双粒度任务忽略规则（单条任务 / 整门课程 / 批量忽略与恢复）
#[tauri::command]
pub async fn tasks_update_ignore(
    state: State<'_, AppState>,
    input: UpdateTaskIgnoreInput,
) -> Result<ApiResponse<TasksListResponse>, String> {
    Ok(service::update_ignore_rules(&state, input).await)
}

/// 在应用内 WebView 打开学习通任务链接（复用学习通登录态，Windows / Android 双端适配）
#[tauri::command]
pub async fn tasks_open_action_url(
    app: AppHandle,
    state: State<'_, AppState>,
    input: OpenTaskActionInput,
) -> Result<ApiResponse<()>, String> {
    let valid_url = match service::validate_chaoxing_action_url(&input.url) {
        Ok(u) => u,
        Err(err) => return Ok(ApiResponse::validation_error(err)),
    };

    let clean_title = input
        .title
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| format!("学习通 · {}", s))
        .unwrap_or_else(|| "学习通任务".to_string());

    #[cfg(desktop)]
    {
        let parsed = match Url::parse(&valid_url) {
            Ok(u) => u,
            Err(_) => return Ok(ApiResponse::validation_error("无效的任务跳转链接")),
        };

        if let Some(existing) = app.get_webview_window(CHAOXING_TASK_VIEWER_LABEL) {
            let _ = existing.set_title(&clean_title);
            if let Err(err) = existing.navigate(parsed) {
                return Ok(ApiResponse::internal_error(format!(
                    "打开学习通任务页面失败：{}",
                    err
                )));
            }
            let _ = existing.unminimize();
            let _ = existing.set_focus();
            return Ok(ApiResponse::ok((), "已在应用内窗口打开学习通任务"));
        }

        let profile_dir = state.base_dir.join("auth_profiles").join("chaoxing");
        let _ = std::fs::create_dir_all(&profile_dir);
        let app_for_new_win = app.clone();

        let build_res = WebviewWindowBuilder::new(
            &app,
            CHAOXING_TASK_VIEWER_LABEL,
            WebviewUrl::External(parsed),
        )
        .title(&clean_title)
        .data_directory(profile_dir)
        .inner_size(1120.0, 780.0)
        .center()
        .resizable(true)
        .on_new_window(move |url, _features| {
            if crate::features::account::webview_auth::should_intercept_new_window_url(&url) {
                if let Some(win) = app_for_new_win.get_webview_window(CHAOXING_TASK_VIEWER_LABEL) {
                    let _ = win.navigate(url);
                }
                return NewWindowResponse::Deny;
            }
            NewWindowResponse::Allow
        })
        .build();

        return match build_res {
            Ok(_) => Ok(ApiResponse::ok((), "已在应用内窗口打开学习通任务")),
            Err(err) => Ok(ApiResponse::internal_error(format!(
                "创建学习通任务窗口失败：{}",
                err
            ))),
        };
    }

    #[cfg(target_os = "android")]
    {
        let _ = state;
        let plugin = app.android_auth().clone();
        return match plugin
            .open_auth_session(OpenAuthSessionRequest {
                title: clean_title,
                url: valid_url,
                clear_browsing_data: false,
                intercept_hosts: vec!["chaoxing.com".to_string()],
            })
            .await
        {
            Ok(()) => Ok(ApiResponse::ok((), "已在应用内打开学习通任务")),
            Err(err) => Ok(ApiResponse::internal_error(err)),
        };
    }

    #[cfg(target_os = "ios")]
    {
        let _ = state;
        let plugin = app.ios_auth().clone();
        return match plugin
            .open_auth_session(OpenAuthSessionRequest {
                title: clean_title,
                url: valid_url,
                clear_browsing_data: false,
                intercept_hosts: vec!["chaoxing.com".to_string()],
            })
            .await
        {
            Ok(()) => Ok(ApiResponse::ok((), "已在应用内打开学习通任务")),
            Err(err) => Ok(ApiResponse::internal_error(err)),
        };
    }

    #[cfg(not(any(desktop, target_os = "android", target_os = "ios")))]
    {
        let _ = (app, state, valid_url, clean_title);
        Ok(ApiResponse::not_implemented(
            "当前平台暂不支持应用内打开学习通任务",
        ))
    }
}
