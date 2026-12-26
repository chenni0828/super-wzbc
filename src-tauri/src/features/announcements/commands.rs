use crate::features::announcements::models::{
    AnnouncementRuntimeScope, PublicAnnouncementFeed,
};
use crate::features::announcements::service;
use crate::shared::storage::AppState;
use crate::shared::ApiResponse;
use tauri::State;

#[tauri::command]
pub async fn announcements_get_feed(
    state: State<'_, AppState>,
    school_id: Option<String>,
) -> Result<ApiResponse<PublicAnnouncementFeed>, String> {
    Ok(service::get_public_feed(&state, school_id).await)
}

#[tauri::command]
pub async fn announcements_get_scope(
    state: State<'_, AppState>,
) -> Result<ApiResponse<AnnouncementRuntimeScope>, String> {
    Ok(service::get_runtime_scope(&state).await)
}
