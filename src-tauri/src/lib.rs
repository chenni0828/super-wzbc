pub mod features;
pub mod shared;

use crate::features::updater::commands::PendingUpdateState;
use crate::shared::logger::{init_app_logger, log_info};
use crate::shared::storage::AppState;
#[cfg(any(target_os = "android", target_os = "ios"))]
use crate::shared::vault::ByteSealer;
#[cfg(any(target_os = "android", target_os = "ios"))]
use std::sync::Arc;
use tauri::Manager;
#[cfg(target_os = "android")]
use tauri_plugin_android_auth::{AndroidAuth, AndroidAuthExt};
#[cfg(target_os = "ios")]
use tauri_plugin_ios_auth::{IosAuth, IosAuthExt};

#[cfg(target_os = "android")]
struct AndroidKeystoreSealer {
    plugin: AndroidAuth<tauri::Wry>,
}

#[cfg(target_os = "android")]
impl ByteSealer for AndroidKeystoreSealer {
    fn seal(&self, plain: &[u8]) -> Result<Vec<u8>, String> {
        self.plugin.protect_bytes(plain)
    }

    fn unseal(&self, sealed: &[u8]) -> Result<Vec<u8>, String> {
        self.plugin.unprotect_bytes(sealed)
    }
}

#[cfg(target_os = "ios")]
struct IosKeychainSealer {
    plugin: IosAuth<tauri::Wry>,
}

#[cfg(target_os = "ios")]
impl ByteSealer for IosKeychainSealer {
    fn seal(&self, plain: &[u8]) -> Result<Vec<u8>, String> {
        self.plugin.protect_bytes(plain)
    }

    fn unseal(&self, sealed: &[u8]) -> Result<Vec<u8>, String> {
        self.plugin.unprotect_bytes(sealed)
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let builder = tauri::Builder::default().plugin(tauri_plugin_opener::init());

    #[cfg(target_os = "android")]
    let builder = builder.plugin(tauri_plugin_android_auth::init());

    #[cfg(target_os = "ios")]
    let builder = builder.plugin(tauri_plugin_ios_auth::init());

    builder
        .setup(|app| {
            let base_dir = app
                .path()
                .app_data_dir()
                .map_err(|e| format!("无法获取应用数据目录：{}", e))?;

            init_app_logger(&base_dir);
            log_info(
                "app",
                format!(
                    "SuperWZBC v{} 启动（target={}）",
                    app.package_info().version,
                    std::env::consts::OS
                ),
            );

            #[cfg(target_os = "android")]
            let state = {
                let sealer = Arc::new(AndroidKeystoreSealer {
                    plugin: app.android_auth().clone(),
                });
                AppState::new_with_sealer(base_dir, sealer)?
            };

            #[cfg(target_os = "ios")]
            let state = {
                let sealer = Arc::new(IosKeychainSealer {
                    plugin: app.ios_auth().clone(),
                });
                AppState::new_with_sealer(base_dir, sealer)?
            };

            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            let state = AppState::new(base_dir)?;

            let mut state = state;
            let handle = app.handle().clone();
            state.schedule_updated = Some(std::sync::Arc::new(move |is_default| {
                use tauri::Emitter;
                let _ = handle.emit("schedule-updated", is_default);
            }));
            app.manage(state);
            app.manage(PendingUpdateState::default());

            #[cfg(desktop)]
            app.handle()
                .plugin(tauri_plugin_updater::Builder::new().build())?;

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            // 课表模块接口
            features::schedule::commands::schedule_get_snapshot,
            features::schedule::commands::schedule_get_settings,
            features::schedule::commands::schedule_save_settings,
            features::schedule::commands::schedule_upsert_course,
            features::schedule::commands::schedule_delete_course,
            features::schedule::commands::schedule_sync,
            features::schedule::commands::schedule_overview,
            features::schedule::commands::schedule_resolve,
            features::schedule::commands::schedule_retry,
            // 教务考试安排模块接口
            features::exams::commands::exams_list,
            features::exams::commands::exams_refresh,
            // 电费模块接口
            features::electricity::commands::electricity_get_summary,
            features::electricity::commands::electricity_get_detail,
            features::electricity::commands::electricity_save_preferences,
            features::electricity::commands::electricity_refresh,
            // 图书馆固定座位预约模块接口
            features::library_seat::commands::library_seat_get_snapshot,
            features::library_seat::commands::library_seat_refresh_my_seat,
            features::library_seat::commands::library_seat_refresh_zone,
            features::library_seat::commands::library_seat_refresh_all_zones,
            features::library_seat::commands::library_seat_reserve,
            features::library_seat::commands::library_seat_cancel,
            features::library_seat::commands::library_seat_open_official_page,
            // 学习通待办任务模块接口
            features::tasks::commands::tasks_get_summary,
            features::tasks::commands::tasks_list,
            features::tasks::commands::tasks_refresh,
            features::tasks::commands::tasks_update_ignore,
            features::tasks::commands::tasks_open_action_url,
            // 个人中心多账号模块接口
            features::account::commands::account_list_states,
            features::account::commands::account_login,
            features::account::commands::account_sync_provider,
            features::account::commands::account_logout,
            features::account::commands::account_check_session,
            // 应用更新模块接口（Windows 应用内更新 + 移动端清单更新 + 通道切换）
            features::updater::commands::updater_get_status,
            features::updater::commands::updater_set_channel,
            features::updater::commands::updater_check,
            features::updater::commands::updater_install_or_open,
            features::updater::commands::updater_relaunch,
            // 题库与刷题模块接口（本地优先 + FTS5 搜题 + 艾宾浩斯曲线 + 模拟考试 + 双端分享）
            features::question_bank::commands::qb_get_overview_summary,
            features::question_bank::commands::qb_import_exam_candidates,
            features::question_bank::commands::qb_list_banks,
            features::question_bank::commands::qb_list_official_banks,
            features::question_bank::commands::qb_download_official_bank,
            features::question_bank::commands::qb_get_bank_detail,
            features::question_bank::commands::qb_get_bank_memory_analytics,
            features::question_bank::commands::qb_update_bank,
            features::question_bank::commands::qb_delete_bank,
            features::question_bank::commands::qb_reset_bank_progress,
            features::question_bank::commands::qb_list_ai_prompts,
            features::question_bank::commands::qb_preview_import,
            features::question_bank::commands::qb_commit_import,
            features::question_bank::commands::qb_upsert_question,
            features::question_bank::commands::qb_delete_question,
            features::question_bank::commands::qb_search_questions,
            features::question_bank::commands::qb_toggle_favorite,
            features::question_bank::commands::qb_update_note,
            features::question_bank::commands::qb_remove_from_wrong,
            features::question_bank::commands::qb_start_or_resume_session,
            features::question_bank::commands::qb_submit_answer,
            features::question_bank::commands::qb_rate_memory,
            features::question_bank::commands::qb_update_session_cursor,
            features::question_bank::commands::qb_save_practice_slot,
            features::question_bank::commands::qb_mark_practice_unknown,
            features::question_bank::commands::qb_undo_practice_answer,
            features::question_bank::commands::qb_abandon_session,
            features::question_bank::commands::qb_start_exam,
            features::question_bank::commands::qb_save_exam_answer,
            features::question_bank::commands::qb_submit_exam,
            features::question_bank::commands::qb_grade_exam_subjective,
            features::question_bank::commands::qb_list_exam_history,
            features::question_bank::commands::qb_get_exam_detail,
            features::question_bank::commands::qb_abandon_exam,
            features::question_bank::commands::qb_export_bank,
            // 系统数据清理、诊断日志导出与友情链接接口
            features::system::commands::system_clear_local_data,
            features::system::commands::system_export_logs,
            features::system::commands::system_list_friend_links,
            features::system::commands::system_open_friend_link,
            // 倒计时模块接口（本地关键日子管理 + 教务考试候选导入）
            features::countdown::commands::countdown_list,
            features::countdown::commands::countdown_get_overview,
            features::countdown::commands::countdown_list_exam_candidates,
            features::countdown::commands::countdown_upsert,
            features::countdown::commands::countdown_toggle_pin,
            features::countdown::commands::countdown_delete,
            // 本地自动获取调度与云同步范围偏好接口（本机获取零 Appwrite 调用）
            features::sync_center::commands::sync_center_get_snapshot,
            features::sync_center::commands::sync_center_update_policy,
            features::sync_center::commands::sync_center_update_cloud_preferences,
            features::sync_center::commands::sync_center_run_due_local_fetches,
            features::sync_center::commands::sync_center_clear_logs,
            // 全员公告模块接口（公开只读，无需登录）
            features::announcements::commands::announcements_get_feed,
            features::announcements::commands::announcements_get_scope,
            // 云账号、受控同步、冲突解决、完整备份恢复与 MCP 授权管理接口
            features::cloud::commands::cloud_get_status,
            features::cloud::commands::cloud_save_runtime_config,
            features::cloud::commands::cloud_register_with_invite,
            features::cloud::commands::cloud_login,
            features::cloud::commands::cloud_prepare_login_review,
            features::cloud::commands::cloud_apply_login_review,
            features::cloud::commands::cloud_prepare_logout,
            features::cloud::commands::cloud_logout,
            features::cloud::commands::cloud_claim_local_data,
            features::cloud::commands::cloud_scan_sensitive_text,
            features::cloud::commands::cloud_sync_now,
            features::cloud::commands::cloud_list_conflicts,
            features::cloud::commands::cloud_resolve_conflict,
            features::cloud::commands::cloud_preview_restore,
            features::cloud::commands::cloud_execute_restore,
            features::cloud::commands::cloud_clear_campus_category,
            features::cloud::commands::cloud_get_mcp_grants,
            features::cloud::commands::cloud_update_mcp_grants,
            features::cloud::commands::cloud_delete_account,
            features::cloud::commands::cloud_run_due_syncs,
            features::cloud::commands::cloud_download_official_bank,
            // 跨端原生主题同步与安全区读取（Windows 标题栏 / Android 状态栏与安全区）
            shared::theme::app_set_native_theme,
            shared::theme::app_get_safe_area_insets,
            // 导航栏自定义布局偏好接口（按账号空间隔离，复用 app_preferences）
            features::navigation::commands::navigation_get_preferences,
            features::navigation::commands::navigation_save_layout,
        ])
        .run(tauri::generate_context!())
        .expect("error while running SuperWZBC Tauri application");
}
