use crate::features::exams::models::{ExamsListResponse, ExamsQuery};
use crate::features::exams::service;
use crate::shared::storage::AppState;
use crate::shared::ApiResponse;
use tauri::State;

/// 获取本地缓存的期末/分散考试安排
#[tauri::command]
pub async fn exams_list(
    state: State<'_, AppState>,
    query: Option<ExamsQuery>,
) -> Result<ApiResponse<ExamsListResponse>, String> {
    Ok(service::list_exams(&state, query).await)
}

/// 从教务系统拉取指定学年/学期的考试安排
#[tauri::command]
pub async fn exams_refresh(
    state: State<'_, AppState>,
    query: Option<ExamsQuery>,
) -> Result<ApiResponse<ExamsListResponse>, String> {
    Ok(service::refresh_exams(&state, query).await)
}
