use crate::features::schedule::models::{
    CourseMutationInput, ScheduleQuery, ScheduleSettings, ScheduleSnapshot, ScheduleSyncInput,
};
use crate::features::schedule::service;
use crate::shared::storage::AppState;
use crate::shared::ApiResponse;
use tauri::State;

/// 获取课表快照（合并本地学期配置、教务缓存与本地手工增删改课程）
#[tauri::command]
pub async fn schedule_get_snapshot(
    state: State<'_, AppState>,
    query: ScheduleQuery,
) -> Result<ApiResponse<ScheduleSnapshot>, String> {
    let target = match (query.academic_year, query.term_code) {
        (Some(y), Some(t)) => Some((y, t)),
        (None, None) => None,
        _ => return Ok(ApiResponse::validation_error("请选择完整学期")),
    };
    Ok(service::get_snapshot(&state, target).await)
}

/// 获取学期时间轴初始化配置
#[tauri::command]
pub async fn schedule_get_settings(
    state: State<'_, AppState>,
) -> Result<ApiResponse<ScheduleSettings>, String> {
    Ok(service::get_settings(&state).await)
}

/// 保存用户手动初始化的学期时间轴配置
#[tauri::command]
pub async fn schedule_save_settings(
    state: State<'_, AppState>,
    settings: ScheduleSettings,
) -> Result<ApiResponse<ScheduleSettings>, String> {
    Ok(service::save_settings(&state, settings).await)
}

/// 新增或更新本地手工课程
#[tauri::command]
pub async fn schedule_upsert_course(
    state: State<'_, AppState>,
    input: CourseMutationInput,
) -> Result<ApiResponse<bool>, String> {
    Ok(service::upsert_local_course(&state, input).await)
}

/// 删除课程（仅影响本地视图，不回写教务系统）
#[tauri::command]
pub async fn schedule_delete_course(
    state: State<'_, AppState>,
    course_id: String,
) -> Result<ApiResponse<bool>, String> {
    Ok(service::delete_local_course(&state, course_id).await)
}

/// 从教务系统同步指定学年/学期课表
#[tauri::command]
pub async fn schedule_sync(
    state: State<'_, AppState>,
    input: Option<ScheduleSyncInput>,
) -> Result<ApiResponse<ScheduleSnapshot>, String> {
    Ok(service::sync_from_jwxt(&state, input).await)
}

#[tauri::command]
pub async fn schedule_overview(
    state: State<'_, AppState>,
) -> Result<ApiResponse<serde_json::Value>, String> {
    let session = state.sessions.lock().await;
    let mut data = state.db.read(super::repository::overview).await?;
    let batch = state.schedule.lock().await;
    if session.portal == batch.version {
        data["progress"] = serde_json::json!(&*batch);
    }
    Ok(ApiResponse::ok(data, "课表状态"))
}
#[tauri::command]
pub async fn schedule_resolve(
    state: State<'_, AppState>,
    id: i64,
    year: String,
    term: String,
    pair: Option<(usize, usize)>,
) -> Result<ApiResponse<bool>, String> {
    let _session = state.sessions.lock().await;
    match state
        .db
        .write_tx(move |tx| super::repository::resolve(tx, id, &year, &term, pair))
        .await
    {
        Ok(v) => Ok(ApiResponse::ok(v, "已处理")),
        Err(e) => Ok(ApiResponse::validation_error(e)),
    }
}
#[tauri::command]
pub async fn schedule_retry(
    state: State<'_, AppState>,
) -> Result<ApiResponse<ScheduleSnapshot>, String> {
    Ok(service::start_batch(&state, None, true).await)
}
