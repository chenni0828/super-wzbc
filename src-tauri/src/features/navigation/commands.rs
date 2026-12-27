use super::models::{NavigationPreferencesSnapshot, SaveNavigationLayoutInput};
use super::repository::{load_navigation_preferences_on_conn, save_navigation_layout_on_tx};
use crate::shared::storage::AppState;
use crate::shared::ApiResponse;
use tauri::State;

#[tauri::command]
pub async fn navigation_get_preferences(
    state: State<'_, AppState>,
) -> Result<ApiResponse<NavigationPreferencesSnapshot>, ()> {
    match state.db.read(load_navigation_preferences_on_conn).await {
        Ok(snapshot) => Ok(ApiResponse::ok(snapshot, "已读取导航布局配置")),
        Err(err) => Ok(ApiResponse::internal_error(err)),
    }
}

#[tauri::command]
pub async fn navigation_save_layout(
    state: State<'_, AppState>,
    input: SaveNavigationLayoutInput,
) -> Result<ApiResponse<NavigationPreferencesSnapshot>, ()> {
    let result = state
        .db
        .write_tx(move |tx| Ok(save_navigation_layout_on_tx(tx, &input)))
        .await;

    match result {
        Ok(Ok(snapshot)) => Ok(ApiResponse::ok(snapshot, "导航已更新")),
        Ok(Err(save_err)) => Ok(ApiResponse::err(save_err.code, save_err.message)),
        Err(err) => Ok(ApiResponse::internal_error(err)),
    }
}
