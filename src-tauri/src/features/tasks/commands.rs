use crate::features::tasks::models::{
    TasksListResponse, TasksQuery, TasksRefreshInput, TasksSummary,
};
use crate::features::tasks::service;
use crate::shared::storage::AppState;
use crate::shared::ApiResponse;
use tauri::State;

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

/// 手动同步学习通任务：mode=near 聚合缓存接口；mode=full 完整实时同步
#[tauri::command]
pub async fn tasks_refresh(
    state: State<'_, AppState>,
    input: Option<TasksRefreshInput>,
) -> Result<ApiResponse<TasksListResponse>, String> {
    Ok(service::refresh_tasks(&state, input).await)
}
