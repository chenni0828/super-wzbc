use crate::features::countdown::models::{
    CountdownExamCandidate, CountdownIdInput, CountdownItem, CountdownOverviewSummary,
    CountdownTogglePinInput, CountdownUpsertInput,
};
use crate::features::countdown::service;
use crate::shared::storage::AppState;
use crate::shared::ApiResponse;
use tauri::State;

/// 读取本地全部关键日子倒计时列表
#[tauri::command]
pub async fn countdown_list(
    state: State<'_, AppState>,
) -> Result<ApiResponse<Vec<CountdownItem>>, String> {
    Ok(service::list_countdowns(&state).await)
}

/// 读取供首页指标卡与功能箱状态行展示的轻量概览摘要
#[tauri::command]
pub async fn countdown_get_overview(
    state: State<'_, AppState>,
) -> Result<ApiResponse<CountdownOverviewSummary>, String> {
    Ok(service::get_overview(&state).await)
}

/// 读取当前教务账号本地缓存中尚未结束的考试，供添加倒计时时快捷导入
#[tauri::command]
pub async fn countdown_list_exam_candidates(
    state: State<'_, AppState>,
) -> Result<ApiResponse<Vec<CountdownExamCandidate>>, String> {
    Ok(service::list_exam_candidates(&state).await)
}

/// 新增或更新单条关键日子倒计时
#[tauri::command]
pub async fn countdown_upsert(
    state: State<'_, AppState>,
    input: CountdownUpsertInput,
) -> Result<ApiResponse<CountdownItem>, String> {
    Ok(service::upsert_countdown(&state, input).await)
}

/// 切换单条倒计时的置顶状态（单置顶互斥）
#[tauri::command]
pub async fn countdown_toggle_pin(
    state: State<'_, AppState>,
    input: CountdownTogglePinInput,
) -> Result<ApiResponse<CountdownItem>, String> {
    Ok(service::toggle_pin(&state, input.id, input.is_pinned).await)
}

/// 删除单条关键日子倒计时
#[tauri::command]
pub async fn countdown_delete(
    state: State<'_, AppState>,
    input: CountdownIdInput,
) -> Result<ApiResponse<bool>, String> {
    Ok(service::delete_countdown(&state, input.id).await)
}
