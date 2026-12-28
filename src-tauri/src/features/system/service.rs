use crate::features::account::service as account_service;
use crate::features::system::models::{
    ClearLocalDataResult, ExportLogsResult, FriendLinkItem, FrontendLogEntry,
};
use crate::shared::logger::{
    clear_logs, log_info, read_backend_logs, sanitize_log_text,
};
use crate::shared::storage::AppState;
use crate::shared::time::{now_iso_shanghai, shanghai_offset};
use chrono::Utc;
use std::fs;
use std::path::{Path, PathBuf};
use url::Url;

pub struct StaticFriendLink {
    pub id: &'static str,
    pub name: &'static str,
    pub description: &'static str,
    pub url: &'static str,
    pub tag: Option<&'static str>,
}

/// 友情链接单一配置源（同时作为受控外链打开白名单）。
pub const FRIEND_LINKS: &[StaticFriendLink] = &[StaticFriendLink {
    id: "chaoxing-edge-toolbox",
    name: "学习工具箱",
    description: "面向学习通与浙学的浏览器扩展工具箱（Edge / Chrome）",
    url: "https://github.com/chenni0828/chaoxing-edge-toolbox",
    tag: Some("Edge 扩展"),
}];

pub fn list_friend_links() -> Vec<FriendLinkItem> {
    crate::shared::school::active_school_manifest()
        .friend_links
        .iter()
        .filter(|item| validate_https_url(&item.url).is_ok())
        .map(|item| FriendLinkItem {
            id: item.id.clone(),
            name: item.name.clone(),
            description: item.description.clone(),
            url: item.url.clone(),
            tag: item.tag.clone(),
        })
        .collect()
}

pub fn list_friend_links_from(entries: &[StaticFriendLink]) -> Vec<FriendLinkItem> {
    entries
        .iter()
        .filter(|item| validate_https_url(item.url).is_ok())
        .map(|item| FriendLinkItem {
            id: item.id.to_string(),
            name: item.name.to_string(),
            description: item.description.to_string(),
            url: item.url.to_string(),
            tag: item.tag.map(ToOwned::to_owned),
        })
        .collect()
}

pub fn resolve_friend_link_url(id: &str) -> Result<String, String> {
    let clean_id = id.trim();
    if clean_id.is_empty() {
        return Err("友情链接标识不能为空".to_string());
    }
    let manifest = crate::shared::school::active_school_manifest();
    let Some(entry) = manifest.friend_links.iter().find(|item| item.id == clean_id) else {
        return Err("未找到对应的友情链接配置".to_string());
    };
    validate_https_url(&entry.url)?;
    Ok(entry.url.clone())
}

pub fn resolve_friend_link_url_from<'a>(
    id: &str,
    entries: &'a [StaticFriendLink],
) -> Result<&'a str, String> {
    let clean_id = id.trim();
    if clean_id.is_empty() {
        return Err("友情链接标识不能为空".to_string());
    }
    let Some(entry) = entries.iter().find(|item| item.id == clean_id) else {
        return Err("未找到对应的友情链接配置".to_string());
    };
    validate_https_url(entry.url)?;
    Ok(entry.url)
}

pub fn validate_https_url(raw: &str) -> Result<Url, String> {
    let parsed = Url::parse(raw.trim()).map_err(|e| format!("无效的外部链接：{}", e))?;
    if !parsed.scheme().eq_ignore_ascii_case("https") {
        return Err("出于安全限制，友情链接仅支持 https:// 协议".to_string());
    }
    if parsed.host_str().is_none() {
        return Err("外部链接缺少有效域名".to_string());
    }
    Ok(parsed)
}

/// 生成带时间戳的脱敏诊断日志文件名，如 `<AppName>-logs-20261214-182000.txt`。
pub fn build_export_log_filename() -> String {
    let stamp = Utc::now()
        .with_timezone(&shanghai_offset())
        .format("%Y%m%d-%H%M%S");
    let app_name = &crate::shared::school::active_school_manifest().app_name;
    format!("{}-logs-{}.txt", app_name, stamp)
}

/// 汇总应用诊断头、后端脱敏日志与前端传入缓冲，统一再次脱敏并生成导出文本。
pub async fn build_diagnostic_log_content(
    state: &AppState,
    app_version: &str,
    platform_label: &str,
    frontend_logs: &[FrontendLogEntry],
) -> (String, usize) {
    let exported_at = now_iso_shanghai();
    let db_summary = state.db.storage_summary().await;
    let vault_file_count = state.vault.count_vault_files();
    let backend_lines = read_backend_logs(&state.base_dir);

    let mut lines: Vec<String> = Vec::with_capacity(backend_lines.len() + frontend_logs.len() + 20);
    lines.push("===== SuperWZBC Diagnostic Log =====".to_string());
    lines.push(format!("App Version: {}", sanitize_log_text(app_version)));
    lines.push(format!("Platform: {}", sanitize_log_text(platform_label)));
    lines.push(format!("Exported At: {}", exported_at));
    lines.push(format!(
        "Local Storage Summary: dbSchemaVersion={}, dbSizeBytes={}, activeTables={}, encryptedVaults={}",
        db_summary.schema_version,
        db_summary.db_size_bytes,
        db_summary.non_empty_tables,
        vault_file_count
    ));
    lines.push(
        "Privacy Notice: Cookie, SessionID, Token, Password and account identifiers are redacted."
            .to_string(),
    );
    lines.push(String::new());

    lines.push(format!("--- Backend Logs ({}) ---", backend_lines.len()));
    if backend_lines.is_empty() {
        lines.push("(no backend log entries yet)".to_string());
    } else {
        for line in backend_lines {
            lines.push(sanitize_log_text(&line));
        }
    }

    lines.push(String::new());
    lines.push(format!("--- Frontend Logs ({}) ---", frontend_logs.len()));
    if frontend_logs.is_empty() {
        lines.push("(no frontend log entries yet)".to_string());
    } else {
        for entry in frontend_logs.iter().take(200) {
            let ts = sanitize_log_text(&entry.timestamp);
            let lvl = sanitize_log_text(&entry.level);
            let scope = sanitize_log_text(&entry.scope);
            let msg = sanitize_log_text(&entry.message);
            lines.push(format!("[{}] [{}] [{}] {}", ts, lvl, scope, msg));
        }
    }

    let line_count = lines.len();
    let content = format!("{}\n", lines.join("\n"));
    (content, line_count)
}

/// 将诊断日志写入目标目录并清理同名目录中超过保留上限的旧导出文件。
pub fn write_exported_log_file(
    export_dir: &Path,
    file_name: &str,
    content: &str,
    keep_previous: bool,
) -> Result<PathBuf, String> {
    fs::create_dir_all(export_dir).map_err(|e| format!("创建日志导出目录失败：{}", e))?;
    if !keep_previous {
        cleanup_old_export_files(export_dir, Some(file_name));
    }

    let target = export_dir.join(file_name);
    let tmp = export_dir.join(format!("{}.tmp", file_name));
    fs::write(&tmp, content.as_bytes()).map_err(|e| format!("写入导出日志临时文件失败：{}", e))?;
    if target.exists() {
        let _ = fs::remove_file(&target);
    }
    fs::rename(&tmp, &target).map_err(|e| {
        let _ = fs::remove_file(&tmp);
        format!("落盘导出日志文件失败：{}", e)
    })?;
    Ok(target)
}

pub fn cleanup_old_export_files(export_dir: &Path, keep_name: Option<&str>) -> usize {
    let Ok(entries) = fs::read_dir(export_dir) else {
        return 0;
    };
    let mut removed = 0usize;
    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_file() {
            continue;
        }
        let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
            continue;
        };
        if keep_name == Some(name) {
            continue;
        }
        if name.starts_with("SuperWZBC-logs-")
            && (name.ends_with(".txt") || name.ends_with(".tmp"))
        {
            if fs::remove_file(&path).is_ok() {
                removed += 1;
            }
        }
    }
    removed
}

/// 清理 `<base_dir>` 与可选缓存目录下的业务数据、加密会话、桌面 WebView 隔离目录及日志。
/// 当 `include_question_banks` 为 `false` 时，默认保护用户长期学习资产（题库与刷题记录）。
pub async fn clear_local_data_core(
    state: &AppState,
    cache_dir: Option<&Path>,
    include_logs: bool,
    include_question_banks: bool,
    android_webview_cleared: Option<bool>,
) -> Result<ClearLocalDataResult, String> {
    let _cloud = state.cloud_operation.lock().await;
    // 1. 递增会话版本，使在途同步请求返回时不会把旧数据写回磁盘
    {
        let mut sessions = state.sessions.lock().await;
        sessions.portal = sessions.portal.saturating_add(1);
        sessions.chaoxing = sessions.chaoxing.saturating_add(1);
        sessions.verified_courses = None;
    }

    // 2. 在事务内清空 SQLite 业务表（WAL checkpoint + VACUUM）及可能残留的历史 JSON 文件
    let mut cleared_data_files = state.clear_all_local_data(include_question_banks).await?;

    // 2.5 清理恢复前整库安全副本（.db.bak 包含全量个人数据，必须受清除本地数据流程管理）
    let cleared_safety_backups =
        crate::features::cloud::packager::clear_pre_restore_safety_snapshots(&state.data_dir)?;
    cleared_data_files = cleared_data_files.saturating_add(cleared_safety_backups);

    // 3. 清空全部加密会话 Cookie
    let cleared_vault_files = state.vault.clear_all()?;

    // 4. 清理更新 APK 与历史日志导出缓存
    let mut cleared_cache_files = 0usize;
    if let Some(cache_root) = cache_dir {
        cleared_cache_files += clear_directory_files(&cache_root.join("updates"));
        cleared_cache_files += cleanup_old_export_files(&cache_root.join("exports"), None);
    }
    cleared_cache_files += cleanup_old_export_files(&state.base_dir.join("exports"), None);

    // 5. 清理桌面端 WebView2 隔离目录（若进程暂锁则写入延迟清理标记兜底）
    let (webview_cleared, webview_deferred_clear) = match android_webview_cleared {
        Some(ok) => (ok, !ok),
        None => {
            let auth_profiles = state.base_dir.join("auth_profiles");
            if !auth_profiles.exists() {
                (true, false)
            } else {
                match fs::remove_dir_all(&auth_profiles) {
                    Ok(()) => (true, false),
                    Err(_) => {
                        let _ = account_service::mark_all_webviews_clear_next(state).await;
                        (false, true)
                    }
                }
            }
        }
    };

    // 6. 按选项清理日志文件，并留下一条脱敏审计事件
    let cleared_log_files = if include_logs {
        clear_logs(&state.base_dir)?
    } else {
        0
    };
    log_info(
        "system",
        format!(
            "已执行清除本地数据（dataFiles={}, vaults={}, cacheFiles={}, logs={}, qbCleared={}, webviewCleared={}, deferred={}）",
            cleared_data_files,
            cleared_vault_files,
            cleared_cache_files,
            cleared_log_files,
            include_question_banks,
            webview_cleared,
            webview_deferred_clear
        ),
    );

    Ok(ClearLocalDataResult {
        cleared_data_files,
        cleared_vault_files,
        cleared_log_files,
        cleared_cache_files,
        webview_cleared,
        webview_deferred_clear,
        question_banks_cleared: include_question_banks,
        cleared_at: now_iso_shanghai(),
    })
}

fn clear_directory_files(dir: &Path) -> usize {
    let Ok(entries) = fs::read_dir(dir) else {
        return 0;
    };
    let mut removed = 0usize;
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_file() && fs::remove_file(&path).is_ok() {
            removed += 1;
        }
    }
    removed
}

pub fn build_export_result(
    file_name: String,
    file_path: PathBuf,
    content: String,
    line_count: usize,
    opened_location: bool,
    shared_via_system: bool,
) -> ExportLogsResult {
    ExportLogsResult {
        file_name,
        file_path: file_path.to_string_lossy().to_string(),
        bytes: content.len(),
        line_count,
        opened_location,
        shared_via_system,
        exported_at: now_iso_shanghai(),
        content,
    }
}
