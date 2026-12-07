use crate::features::electricity::models::{
    ElectricityDetail, ElectricityPreferencesInput, ElectricitySummary,
};
use crate::features::electricity::service;
use crate::shared::storage::AppState;
use crate::shared::ApiResponse;
use tauri::State;

/// 获取首页电费摘要
#[tauri::command]
pub async fn electricity_get_summary(
    state: State<'_, AppState>,
) -> Result<ApiResponse<ElectricitySummary>, String> {
    Ok(service::get_summary(&state).await)
}

/// 获取电费详情页数据（用电度数记录与人民币充值记录分离）
#[tauri::command]
pub async fn electricity_get_detail(
    state: State<'_, AppState>,
) -> Result<ApiResponse<ElectricityDetail>, String> {
    Ok(service::get_detail(&state).await)
}

/// 保存本地寝室备注名与可选电价配置
#[tauri::command]
pub async fn electricity_save_preferences(
    state: State<'_, AppState>,
    input: ElectricityPreferencesInput,
) -> Result<ApiResponse<ElectricitySummary>, String> {
    Ok(service::save_preferences(&state, input).await)
}

/// 手动刷新电费（调用用电接口 act=查看用电 与充值接口 act=查看更多记录）
#[tauri::command]
pub async fn electricity_refresh(
    state: State<'_, AppState>,
) -> Result<ApiResponse<ElectricityDetail>, String> {
    Ok(service::refresh_electricity(&state).await)
}
