pub mod features;
pub mod shared;

use crate::features::updater::commands::PendingUpdateState;
use crate::shared::storage::AppState;
#[cfg(target_os = "android")]
use crate::shared::vault::ByteSealer;
#[cfg(target_os = "android")]
use std::sync::Arc;
use tauri::Manager;
#[cfg(target_os = "android")]
use tauri_plugin_android_auth::{AndroidAuth, AndroidAuthExt};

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

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let builder = tauri::Builder::default().plugin(tauri_plugin_opener::init());

    #[cfg(target_os = "android")]
    let builder = builder.plugin(tauri_plugin_android_auth::init());

    builder
        .setup(|app| {
            let base_dir = app
                .path()
                .app_data_dir()
                .map_err(|e| format!("无法获取应用数据目录：{}", e))?;

            #[cfg(target_os = "android")]
            let state = {
                let sealer = Arc::new(AndroidKeystoreSealer {
                    plugin: app.android_auth().clone(),
                });
                AppState::new_with_sealer(base_dir, sealer)?
            };

            #[cfg(not(target_os = "android"))]
            let state = AppState::new(base_dir)?;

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
            // 教务考试安排模块接口
            features::exams::commands::exams_list,
            features::exams::commands::exams_refresh,
            // 电费模块接口
            features::electricity::commands::electricity_get_summary,
            features::electricity::commands::electricity_get_detail,
            features::electricity::commands::electricity_save_preferences,
            features::electricity::commands::electricity_refresh,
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
            // 应用更新模块接口（Windows 应用内更新 + Android 浏览器下载）
            features::updater::commands::updater_get_status,
            features::updater::commands::updater_check,
            features::updater::commands::updater_install_or_open,
            features::updater::commands::updater_relaunch,
        ])
        .run(tauri::generate_context!())
        .expect("error while running SuperWZBC Tauri application");
}
