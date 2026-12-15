use crate::features::account::repository::{self as account_repo, StoredAccountMeta};
use crate::features::account::service::sync_portal_subsession_metadata;
use crate::features::electricity::models::{ElectricityDetail, ElectricityPreferencesInput};
use crate::features::electricity::repository as electricity_repo;
use crate::features::exams::models::ExamsListResponse;
use crate::features::exams::repository as exams_repo;
use crate::features::library_seat::models::StoredLibrarySeatCache;
use crate::features::library_seat::repository as library_seat_repo;
use crate::features::schedule::models::ScheduleSettings;
use crate::features::schedule::repository as schedule_repo;
use crate::features::schedule::service::{ScheduleJwxtCache, ScheduleLocalEdits};
use crate::features::tasks::models::{TaskIgnoreRules, TaskSyncScope, TasksListResponse};
use crate::features::tasks::parser::deduplicate_ignore_rules;
use crate::features::tasks::repository as tasks_repo;
use crate::shared::db::{get_meta_on_conn, set_meta_on_tx, Database};
use crate::shared::logger::{log_info, log_warn};
use crate::shared::time::now_iso_shanghai;
use serde::de::DeserializeOwned;
use serde::Deserialize;
use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};

pub const LEGACY_MIGRATION_META_KEY: &str = "legacy_json_migrated_v1";

pub const LEGACY_ACCOUNT_META_FILE: &str = "account_meta.json";
pub const LEGACY_SCHEDULE_SETTINGS_FILE: &str = "schedule_settings.json";
pub const LEGACY_SCHEDULE_CACHE_FILE: &str = "schedule_jwxt_cache.json";
pub const LEGACY_SCHEDULE_LOCAL_EDITS_FILE: &str = "schedule_local_edits.json";
pub const LEGACY_EXAMS_CACHE_FILE: &str = "exams_cache.json";
pub const LEGACY_ELECTRICITY_PREFS_FILE: &str = "electricity_prefs.json";
pub const LEGACY_ELECTRICITY_CACHE_FILE: &str = "electricity_cache.json";
pub const LEGACY_TASKS_CACHE_NEAR_FILE: &str = "tasks_cache_near.json";
pub const LEGACY_TASKS_CACHE_FULL_FILE: &str = "tasks_cache_full.json";
pub const LEGACY_TASKS_CACHE_FILE: &str = "tasks_cache.json";
pub const LEGACY_TASKS_IGNORE_RULES_FILE: &str = "tasks_ignore_rules.json";
pub const LEGACY_LIBRARY_SEAT_CACHE_FILE: &str = "library_seat_cache.json";

const ALL_LEGACY_JSON_FILES: &[&str] = &[
    LEGACY_ACCOUNT_META_FILE,
    LEGACY_SCHEDULE_SETTINGS_FILE,
    LEGACY_SCHEDULE_CACHE_FILE,
    LEGACY_SCHEDULE_LOCAL_EDITS_FILE,
    LEGACY_EXAMS_CACHE_FILE,
    LEGACY_ELECTRICITY_PREFS_FILE,
    LEGACY_ELECTRICITY_CACHE_FILE,
    LEGACY_TASKS_CACHE_NEAR_FILE,
    LEGACY_TASKS_CACHE_FULL_FILE,
    LEGACY_TASKS_CACHE_FILE,
    LEGACY_TASKS_IGNORE_RULES_FILE,
    LEGACY_LIBRARY_SEAT_CACHE_FILE,
];

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct LegacyMigrationReport {
    pub already_migrated: bool,
    pub migrated_files: usize,
    pub skipped_files: usize,
}

#[derive(Deserialize)]
#[serde(untagged)]
enum LegacyStoredExams {
    ByTerm(BTreeMap<String, ExamsListResponse>),
    Legacy(ExamsListResponse),
}

enum JsonReadOutcome<T> {
    Missing,
    Empty,
    Parsed(T),
    Invalid(String),
}

fn read_legacy_json<T: DeserializeOwned>(data_dir: &Path, filename: &str) -> JsonReadOutcome<T> {
    let path = data_dir.join(filename);
    if !path.exists() {
        return JsonReadOutcome::Missing;
    }
    let content = match fs::read_to_string(&path) {
        Ok(c) => c,
        Err(e) => return JsonReadOutcome::Invalid(format!("读取失败：{}", e)),
    };
    if content.trim().is_empty() {
        return JsonReadOutcome::Empty;
    }
    match serde_json::from_str::<T>(&content) {
        Ok(val) => JsonReadOutcome::Parsed(val),
        Err(e) => JsonReadOutcome::Invalid(format!("解析失败：{}", e)),
    }
}

fn parse_legacy_exams_entries(
    stored: LegacyStoredExams,
) -> Vec<(String, String, String, ExamsListResponse)> {
    match stored {
        LegacyStoredExams::ByTerm(map) => map
            .into_iter()
            .filter_map(|(key, data)| {
                let mut parts = key.splitn(3, ':');
                let year = parts.next()?.trim().to_string();
                let term = parts.next()?.trim().to_string();
                let kind = parts.next().unwrap_or("").trim().to_string();
                if year.is_empty() || term.is_empty() {
                    return None;
                }
                Some((year, term, kind, data))
            })
            .collect(),
        LegacyStoredExams::Legacy(data) => {
            if let Some((years, term)) = data
                .semester_label
                .as_deref()
                .and_then(|v| v.split_once("学年第"))
            {
                let code = match term {
                    "1学期" => Some("3"),
                    "2学期" => Some("12"),
                    "3学期" => Some("16"),
                    _ => None,
                };
                if let (Some((year, _)), Some(code)) = (years.split_once('-'), code) {
                    return vec![(year.to_string(), code.to_string(), String::new(), data)];
                }
            }
            Vec::new()
        }
    }
}

/// 在应用启动打开 SQLite 后执行一次性、幂等、单事务的存量 v0.2.0 JSON 无损迁移。
/// 事务成功提交后才清理已成功迁入的旧 `.json` / `.json.tmp` 文件；出错回滚则完整保留原文件。
pub fn migrate_legacy_json_if_needed(
    data_dir: &Path,
    db: &Database,
) -> Result<LegacyMigrationReport, String> {
    if db.get_meta_sync(LEGACY_MIGRATION_META_KEY)?.is_some() {
        return Ok(LegacyMigrationReport {
            already_migrated: true,
            migrated_files: 0,
            skipped_files: 0,
        });
    }

    let has_any_legacy = ALL_LEGACY_JSON_FILES
        .iter()
        .any(|name| data_dir.join(name).exists());

    let now = now_iso_shanghai();
    if !has_any_legacy {
        db.write_tx_sync(|tx| {
            if get_meta_on_conn(tx, LEGACY_MIGRATION_META_KEY)?.is_none() {
                set_meta_on_tx(tx, LEGACY_MIGRATION_META_KEY, &format!("fresh:{}", now), &now)?;
            }
            Ok(())
        })?;
        return Ok(LegacyMigrationReport::default());
    }

    let mut files_to_cleanup: Vec<PathBuf> = Vec::new();
    let mut migrated_files = 0usize;
    let mut skipped_files = 0usize;

    let account_meta = read_legacy_json::<StoredAccountMeta>(data_dir, LEGACY_ACCOUNT_META_FILE);
    let schedule_settings =
        read_legacy_json::<ScheduleSettings>(data_dir, LEGACY_SCHEDULE_SETTINGS_FILE);
    let schedule_cache = read_legacy_json::<ScheduleJwxtCache>(data_dir, LEGACY_SCHEDULE_CACHE_FILE);
    let schedule_edits =
        read_legacy_json::<ScheduleLocalEdits>(data_dir, LEGACY_SCHEDULE_LOCAL_EDITS_FILE);
    let exams_cache = read_legacy_json::<LegacyStoredExams>(data_dir, LEGACY_EXAMS_CACHE_FILE);
    let elec_prefs =
        read_legacy_json::<ElectricityPreferencesInput>(data_dir, LEGACY_ELECTRICITY_PREFS_FILE);
    let elec_cache = read_legacy_json::<ElectricityDetail>(data_dir, LEGACY_ELECTRICITY_CACHE_FILE);
    let tasks_near = read_legacy_json::<TasksListResponse>(data_dir, LEGACY_TASKS_CACHE_NEAR_FILE);
    let tasks_full = read_legacy_json::<TasksListResponse>(data_dir, LEGACY_TASKS_CACHE_FULL_FILE);
    let tasks_legacy = read_legacy_json::<TasksListResponse>(data_dir, LEGACY_TASKS_CACHE_FILE);
    let tasks_ignore = read_legacy_json::<TaskIgnoreRules>(data_dir, LEGACY_TASKS_IGNORE_RULES_FILE);
    let seat_cache =
        read_legacy_json::<StoredLibrarySeatCache>(data_dir, LEGACY_LIBRARY_SEAT_CACHE_FILE);

    db.write_tx_sync(|tx| {
        if get_meta_on_conn(tx, LEGACY_MIGRATION_META_KEY)?.is_some() {
            return Ok(());
        }

        // 1. 账号元数据
        match account_meta {
            JsonReadOutcome::Parsed(mut meta) => {
                sync_portal_subsession_metadata(&mut meta.portal);
                account_repo::save_meta_on_tx(tx, &meta)?;
                files_to_cleanup.push(data_dir.join(LEGACY_ACCOUNT_META_FILE));
                migrated_files += 1;
            }
            JsonReadOutcome::Empty => {
                files_to_cleanup.push(data_dir.join(LEGACY_ACCOUNT_META_FILE));
            }
            JsonReadOutcome::Invalid(err) => {
                log_warn("db", format!("迁移旧文件 {} 跳过：{}", LEGACY_ACCOUNT_META_FILE, err));
                skipped_files += 1;
            }
            JsonReadOutcome::Missing => {}
        }

        // 2. 课表设置、教务缓存与本地编辑
        match schedule_settings {
            JsonReadOutcome::Parsed(settings) => {
                schedule_repo::save_settings_on_tx(tx, &settings)?;
                files_to_cleanup.push(data_dir.join(LEGACY_SCHEDULE_SETTINGS_FILE));
                migrated_files += 1;
            }
            JsonReadOutcome::Empty => {
                files_to_cleanup.push(data_dir.join(LEGACY_SCHEDULE_SETTINGS_FILE));
            }
            JsonReadOutcome::Invalid(err) => {
                log_warn("db", format!("迁移旧文件 {} 跳过：{}", LEGACY_SCHEDULE_SETTINGS_FILE, err));
                skipped_files += 1;
            }
            JsonReadOutcome::Missing => {}
        }

        match schedule_cache {
            JsonReadOutcome::Parsed(cache) => {
                schedule_repo::save_jwxt_cache_on_tx(tx, &cache)?;
                files_to_cleanup.push(data_dir.join(LEGACY_SCHEDULE_CACHE_FILE));
                migrated_files += 1;
            }
            JsonReadOutcome::Empty => {
                files_to_cleanup.push(data_dir.join(LEGACY_SCHEDULE_CACHE_FILE));
            }
            JsonReadOutcome::Invalid(err) => {
                log_warn("db", format!("迁移旧文件 {} 跳过：{}", LEGACY_SCHEDULE_CACHE_FILE, err));
                skipped_files += 1;
            }
            JsonReadOutcome::Missing => {}
        }

        match schedule_edits {
            JsonReadOutcome::Parsed(edits) => {
                schedule_repo::save_local_edits_on_tx(tx, &edits)?;
                files_to_cleanup.push(data_dir.join(LEGACY_SCHEDULE_LOCAL_EDITS_FILE));
                migrated_files += 1;
            }
            JsonReadOutcome::Empty => {
                files_to_cleanup.push(data_dir.join(LEGACY_SCHEDULE_LOCAL_EDITS_FILE));
            }
            JsonReadOutcome::Invalid(err) => {
                log_warn("db", format!("迁移旧文件 {} 跳过：{}", LEGACY_SCHEDULE_LOCAL_EDITS_FILE, err));
                skipped_files += 1;
            }
            JsonReadOutcome::Missing => {}
        }

        // 3. 教务考试缓存（兼容 ByTerm 与 Legacy 单学期）
        match exams_cache {
            JsonReadOutcome::Parsed(stored) => {
                for (year, term, kind, data) in parse_legacy_exams_entries(stored) {
                    exams_repo::save_scope_on_tx(tx, &year, &term, &kind, &data)?;
                }
                files_to_cleanup.push(data_dir.join(LEGACY_EXAMS_CACHE_FILE));
                migrated_files += 1;
            }
            JsonReadOutcome::Empty => {
                files_to_cleanup.push(data_dir.join(LEGACY_EXAMS_CACHE_FILE));
            }
            JsonReadOutcome::Invalid(err) => {
                log_warn("db", format!("迁移旧文件 {} 跳过：{}", LEGACY_EXAMS_CACHE_FILE, err));
                skipped_files += 1;
            }
            JsonReadOutcome::Missing => {}
        }

        // 4. 宿舍电费偏好与缓存
        match elec_prefs {
            JsonReadOutcome::Parsed(prefs) => {
                electricity_repo::save_preferences_on_tx(tx, &prefs)?;
                files_to_cleanup.push(data_dir.join(LEGACY_ELECTRICITY_PREFS_FILE));
                migrated_files += 1;
            }
            JsonReadOutcome::Empty => {
                files_to_cleanup.push(data_dir.join(LEGACY_ELECTRICITY_PREFS_FILE));
            }
            JsonReadOutcome::Invalid(err) => {
                log_warn("db", format!("迁移旧文件 {} 跳过：{}", LEGACY_ELECTRICITY_PREFS_FILE, err));
                skipped_files += 1;
            }
            JsonReadOutcome::Missing => {}
        }

        match elec_cache {
            JsonReadOutcome::Parsed(detail) => {
                electricity_repo::save_detail_on_tx(tx, &detail)?;
                files_to_cleanup.push(data_dir.join(LEGACY_ELECTRICITY_CACHE_FILE));
                migrated_files += 1;
            }
            JsonReadOutcome::Empty => {
                files_to_cleanup.push(data_dir.join(LEGACY_ELECTRICITY_CACHE_FILE));
            }
            JsonReadOutcome::Invalid(err) => {
                log_warn("db", format!("迁移旧文件 {} 跳过：{}", LEGACY_ELECTRICITY_CACHE_FILE, err));
                skipped_files += 1;
            }
            JsonReadOutcome::Missing => {}
        }

        // 5. 学习通任务双口径缓存、v0.1.2 旧缓存与忽略规则
        let mut has_near = false;
        let mut has_full = false;
        match tasks_near {
            JsonReadOutcome::Parsed(near) => {
                tasks_repo::save_scope_cache_on_tx(tx, TaskSyncScope::Near, &near)?;
                files_to_cleanup.push(data_dir.join(LEGACY_TASKS_CACHE_NEAR_FILE));
                has_near = true;
                migrated_files += 1;
            }
            JsonReadOutcome::Empty => {
                files_to_cleanup.push(data_dir.join(LEGACY_TASKS_CACHE_NEAR_FILE));
            }
            JsonReadOutcome::Invalid(err) => {
                log_warn("db", format!("迁移旧文件 {} 跳过：{}", LEGACY_TASKS_CACHE_NEAR_FILE, err));
                skipped_files += 1;
            }
            JsonReadOutcome::Missing => {}
        }

        match tasks_full {
            JsonReadOutcome::Parsed(full) => {
                tasks_repo::save_scope_cache_on_tx(tx, TaskSyncScope::Full, &full)?;
                files_to_cleanup.push(data_dir.join(LEGACY_TASKS_CACHE_FULL_FILE));
                has_full = true;
                migrated_files += 1;
            }
            JsonReadOutcome::Empty => {
                files_to_cleanup.push(data_dir.join(LEGACY_TASKS_CACHE_FULL_FILE));
            }
            JsonReadOutcome::Invalid(err) => {
                log_warn("db", format!("迁移旧文件 {} 跳过：{}", LEGACY_TASKS_CACHE_FULL_FILE, err));
                skipped_files += 1;
            }
            JsonReadOutcome::Missing => {}
        }

        match tasks_legacy {
            JsonReadOutcome::Parsed(legacy) => {
                match legacy.sync_scope {
                    Some(TaskSyncScope::Near) if !has_near => {
                        tasks_repo::save_scope_cache_on_tx(tx, TaskSyncScope::Near, &legacy)?;
                    }
                    Some(TaskSyncScope::Full) if !has_full => {
                        tasks_repo::save_scope_cache_on_tx(tx, TaskSyncScope::Full, &legacy)?;
                    }
                    _ => {}
                }
                files_to_cleanup.push(data_dir.join(LEGACY_TASKS_CACHE_FILE));
                migrated_files += 1;
            }
            JsonReadOutcome::Empty => {
                files_to_cleanup.push(data_dir.join(LEGACY_TASKS_CACHE_FILE));
            }
            JsonReadOutcome::Invalid(err) => {
                log_warn("db", format!("迁移旧文件 {} 跳过：{}", LEGACY_TASKS_CACHE_FILE, err));
                skipped_files += 1;
            }
            JsonReadOutcome::Missing => {}
        }

        match tasks_ignore {
            JsonReadOutcome::Parsed(rules) => {
                let deduped = deduplicate_ignore_rules(&rules);
                tasks_repo::save_ignore_rules_on_tx(tx, &deduped)?;
                files_to_cleanup.push(data_dir.join(LEGACY_TASKS_IGNORE_RULES_FILE));
                migrated_files += 1;
            }
            JsonReadOutcome::Empty => {
                files_to_cleanup.push(data_dir.join(LEGACY_TASKS_IGNORE_RULES_FILE));
            }
            JsonReadOutcome::Invalid(err) => {
                log_warn("db", format!("迁移旧文件 {} 跳过：{}", LEGACY_TASKS_IGNORE_RULES_FILE, err));
                skipped_files += 1;
            }
            JsonReadOutcome::Missing => {}
        }

        // 6. 图书馆固定座位缓存
        match seat_cache {
            JsonReadOutcome::Parsed(cache) => {
                library_seat_repo::save_full_cache_on_tx(tx, &cache)?;
                files_to_cleanup.push(data_dir.join(LEGACY_LIBRARY_SEAT_CACHE_FILE));
                migrated_files += 1;
            }
            JsonReadOutcome::Empty => {
                files_to_cleanup.push(data_dir.join(LEGACY_LIBRARY_SEAT_CACHE_FILE));
            }
            JsonReadOutcome::Invalid(err) => {
                log_warn("db", format!("迁移旧文件 {} 跳过：{}", LEGACY_LIBRARY_SEAT_CACHE_FILE, err));
                skipped_files += 1;
            }
            JsonReadOutcome::Missing => {}
        }

        let marker = format!(
            "migrated:{}:files={}:skipped={}",
            now, migrated_files, skipped_files
        );
        set_meta_on_tx(tx, LEGACY_MIGRATION_META_KEY, &marker, &now)?;
        Ok(())
    })?;

    // 事务已提交落盘，安全清理已迁入的旧 JSON 及其潜在 .tmp 文件。
    for path in files_to_cleanup {
        let _ = fs::remove_file(&path);
        let mut tmp_os = path.as_os_str().to_os_string();
        tmp_os.push(".tmp");
        let tmp_path = PathBuf::from(tmp_os);
        if tmp_path.exists() {
            let _ = fs::remove_file(&tmp_path);
        }
    }

    log_info(
        "db",
        format!(
            "已完成存量 JSON 至 SQLite 迁移（migratedFiles={}, skippedFiles={}）",
            migrated_files, skipped_files
        ),
    );

    Ok(LegacyMigrationReport {
        already_migrated: false,
        migrated_files,
        skipped_files,
    })
}
