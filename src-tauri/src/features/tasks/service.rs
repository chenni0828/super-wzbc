use crate::features::account::models::AccountConnectionStatus;
use crate::features::account::service as account_service;
use crate::features::tasks::models::{
    IgnoredCourseRule, IgnoredTaskRule, TaskEventType, TaskIgnoreAction, TaskIgnoreRules, TaskItem,
    TaskStatus, TaskSyncScope, TasksListResponse, TasksQuery, TasksRefreshInput, TasksSummary,
    UpdateTaskIgnoreInput,
};
use crate::features::tasks::parser::{
    apply_ignore_rules, backfill_missing_course_ids, build_tasks_summary,
    build_unique_course_name_map, collapse_whitespace, course_ids_for_rules,
    deduplicate_ignore_rules, is_aggregate_work, is_chaoxing_login_response,
    is_chaoxing_rate_limited, is_course_ignored, is_encoded_work, is_same_course,
    map_chaoxing_status, merge_near_and_full_caches, merge_sort_and_build_list,
    merge_sort_and_build_list_with_course_map, normalize_course_key, normalize_match_text,
    parse_course_list_html, parse_course_tokens_html, parse_exam_list_html_for_course,
    parse_recommended_course_list, parse_work_detail_due_at, parse_work_list_html_for_course,
    parse_work_list_next_page, refresh_overdue_statuses, resolve_ignored_task, sort_tasks,
    ChaoxingNearOutcome, CourseCardRef, CourseDetailTokens,
};
use crate::shared::http::{HttpClient, HttpResponseData};
use crate::shared::storage::AppState;
use crate::shared::time::{now_iso_shanghai, now_shanghai, now_shanghai_ms};
use crate::shared::vault::{find_cookie_value, StoredCookie};
use crate::shared::ApiResponse;
use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tokio::sync::Semaphore;
use url::Url;

pub const TASKS_SYNC_PROGRESS_EVENT: &str = "tasks://sync-progress";

pub const CHAOXING_NEAR_TASKS_URL: &str =
    "https://stat2-ans.chaoxing.com/stat2/learning/plan/recommended-course-list";
pub const CHAOXING_COURSE_LIST_URL: &str =
    "https://mooc2-ans.chaoxing.com/mooc2-ans/visit/courselistdata";
pub const CHAOXING_COURSE_MIDDLE_URL: &str = "https://mooc1.chaoxing.com/visit/stucoursemiddle";
pub const CHAOXING_WORK_LIST_URL: &str = "https://mooc1.chaoxing.com/mooc2/work/list";
pub const CHAOXING_EXAM_LIST_URL: &str =
    "https://mooc1.chaoxing.com/exam-ans/mooc2/exam/exam-list";

/// 拆分双口径缓存文件，防止快捷刷新（near）覆盖完整同步（full）的已完成历史（v1.1 §12.2 P1-3）
pub const TASKS_CACHE_NEAR_FILE: &str = "tasks_cache_near.json";
pub const TASKS_CACHE_FULL_FILE: &str = "tasks_cache_full.json";
/// 兼容 v0.1.2 旧版单缓存文件名（仅只读迁移与清理）
pub const TASKS_CACHE_FILE: &str = "tasks_cache.json";
/// 持久化用户双粒度忽略规则（单条任务 + 整门课程），不随重新同步丢失
pub const TASKS_IGNORE_RULES_FILE: &str = "tasks_ignore_rules.json";

/// v1.1 §5.8 / §7.3：逐课兜底并发不超过 2，请求间加 300–800ms 抖动
const FULL_SYNC_CONCURRENCY: usize = 2;
const DEFAULT_JITTER_MIN_MS: u64 = 300;
const DEFAULT_JITTER_MAX_MS: u64 = 800;
const LOGIN_RETRY_DELAY_MS: u64 = 600;
/// 课程级令牌内存缓存有效期 15 分钟（v1.1 §5.2 建议 10–30 分钟）
const COURSE_TOKEN_CACHE_TTL: Duration = Duration::from_secs(15 * 60);
/// 触发 9010 风控后的全量同步冷却时间（10 分钟，v1.1 §7.3 建议 10–30 分钟）
const RATE_LIMIT_COOLDOWN: Duration = Duration::from_secs(10 * 60);
/// 单门课程作业分页兜底最大页数上限
const MAX_WORK_LIST_PAGES: u32 = 5;

/// 学习通跨子域共享会话 Cookie 名称清单（用于 Android 端剥离域属性后的跨子域兼容）
const CHAOXING_SHARED_COOKIE_NAMES: &[&str] = &[
    "_uid",
    "uid",
    "_d",
    "uf",
    "fid",
    "xxtenc",
    "vc3",
    "cx_p_token",
    "web_uname",
    "dsstash_log",
];

#[derive(Debug, Clone)]
pub struct ChaoxingEndpoints {
    pub near_tasks_url: String,
    pub course_list_url: String,
    pub course_middle_url: String,
    pub work_list_url: String,
    pub exam_list_url: String,
    pub jitter_min_ms: u64,
    pub jitter_max_ms: u64,
    pub login_retry_delay_ms: u64,
    pub use_token_cache: bool,
}

impl Default for ChaoxingEndpoints {
    fn default() -> Self {
        Self {
            near_tasks_url: CHAOXING_NEAR_TASKS_URL.to_string(),
            course_list_url: CHAOXING_COURSE_LIST_URL.to_string(),
            course_middle_url: CHAOXING_COURSE_MIDDLE_URL.to_string(),
            work_list_url: CHAOXING_WORK_LIST_URL.to_string(),
            exam_list_url: CHAOXING_EXAM_LIST_URL.to_string(),
            jitter_min_ms: DEFAULT_JITTER_MIN_MS,
            jitter_max_ms: DEFAULT_JITTER_MAX_MS,
            login_retry_delay_ms: LOGIN_RETRY_DELAY_MS,
            use_token_cache: true,
        }
    }
}

#[derive(Debug, Clone)]
struct CachedCourseTokens {
    tokens: CourseDetailTokens,
    detail_final_url: String,
    cached_at: Instant,
}

#[derive(Debug, Clone)]
pub enum ChaoxingSyncError {
    SessionExpired(String),
    RateLimited(String),
    Failed(String),
}

#[derive(Debug, Clone)]
pub struct FullSyncResult {
    pub items: Vec<TaskItem>,
    pub total_courses: usize,
    pub skipped_ignored_courses: usize,
    pub skipped_course_ids: HashSet<String>,
    pub failed_courses: usize,
    pub failed_course_ids: HashSet<String>,
    /// 本次在修课程列表中「规范化课程名 -> 唯一 course_id」映射，用于补齐 near 缺失的 course_id
    pub course_name_to_id: HashMap<String, String>,
}

fn course_token_cache() -> &'static Mutex<HashMap<String, CachedCourseTokens>> {
    static CACHE: OnceLock<Mutex<HashMap<String, CachedCourseTokens>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn rate_limit_until() -> &'static Mutex<Option<Instant>> {
    static UNTIL: OnceLock<Mutex<Option<Instant>>> = OnceLock::new();
    UNTIL.get_or_init(|| Mutex::new(None))
}

fn clear_runtime_caches() {
    if let Ok(mut guard) = course_token_cache().lock() {
        guard.clear();
    }
    if let Ok(mut guard) = rate_limit_until().lock() {
        *guard = None;
    }
}

fn get_cached_course_tokens(cache_key: &str) -> Option<(CourseDetailTokens, String)> {
    let mut guard = course_token_cache().lock().ok()?;
    if let Some(entry) = guard.get(cache_key) {
        if entry.cached_at.elapsed() < COURSE_TOKEN_CACHE_TTL {
            return Some((entry.tokens.clone(), entry.detail_final_url.clone()));
        }
    }
    guard.remove(cache_key);
    None
}

fn put_cached_course_tokens(cache_key: String, tokens: CourseDetailTokens, detail_final_url: String) {
    if let Ok(mut guard) = course_token_cache().lock() {
        guard.insert(
            cache_key,
            CachedCourseTokens {
                tokens,
                detail_final_url,
                cached_at: Instant::now(),
            },
        );
    }
}

fn invalidate_cached_course_tokens(cache_key: &str) {
    if let Ok(mut guard) = course_token_cache().lock() {
        guard.remove(cache_key);
    }
}

fn check_rate_limit_cooldown() -> Option<u64> {
    let mut guard = rate_limit_until().lock().ok()?;
    if let Some(deadline) = *guard {
        let now = Instant::now();
        if now < deadline {
            return Some(deadline.saturating_duration_since(now).as_secs());
        }
        *guard = None;
    }
    None
}

fn mark_rate_limited() {
    if let Ok(mut guard) = rate_limit_until().lock() {
        *guard = Some(Instant::now() + RATE_LIMIT_COOLDOWN);
    }
}

/// 规范化学习通 Cookie 域：
/// 1. 优先完整保留输入中已具备 `.chaoxing.com` / `chaoxing.com` 域的原始权威记录，不被子域同名项覆盖；
/// 2. 仅当某个标准跨子域共享 Cookie 缺失通配域记录（如 Android `CookieManager.getCookie` 剥离域属性）时，
///    补充一条 `.chaoxing.com` 域记录，确保可同时访问 `stat2-ans`、`mooc2-ans`、`mooc1`、`mooc1-api`。
pub fn normalize_chaoxing_cookies(cookies: &[StoredCookie]) -> Vec<StoredCookie> {
    let mut dedup: HashMap<(String, String, String), StoredCookie> = HashMap::new();
    let mut has_root_domain: HashSet<String> = HashSet::new();

    for cookie in cookies {
        let lower_domain = cookie.domain.trim().to_ascii_lowercase();
        let trimmed_domain = lower_domain.trim_start_matches('.');
        if trimmed_domain == "chaoxing.com" && !cookie.value.trim().is_empty() {
            has_root_domain.insert(cookie.name.to_ascii_lowercase());
        }
        let key = (
            cookie.name.clone(),
            lower_domain,
            cookie.path.clone(),
        );
        dedup.insert(key, cookie.clone());
    }

    for cookie in cookies {
        if cookie.value.trim().is_empty() {
            continue;
        }
        let name_lower = cookie.name.to_ascii_lowercase();
        if has_root_domain.contains(&name_lower) {
            continue;
        }
        let trimmed_domain = cookie
            .domain
            .trim()
            .trim_start_matches('.')
            .to_ascii_lowercase();
        let is_cx_subdomain = trimmed_domain.ends_with(".chaoxing.com");
        let is_shared_name = CHAOXING_SHARED_COOKIE_NAMES
            .iter()
            .any(|name| name_lower == *name);
        if is_cx_subdomain && is_shared_name {
            let mut root_copy = cookie.clone();
            root_copy.domain = ".chaoxing.com".to_string();
            root_copy.path = "/".to_string();
            let key = (
                root_copy.name.clone(),
                ".chaoxing.com".to_string(),
                "/".to_string(),
            );
            dedup.entry(key).or_insert(root_copy);
            has_root_domain.insert(name_lower);
        }
    }

    dedup.into_values().collect()
}

/// 校验学习通任务跳转 `actionUrl`：仅允许 `https://` 且目标主机为 `chaoxing.com` 或 `*.chaoxing.com`。
pub fn validate_chaoxing_action_url(raw_url: &str) -> Result<String, String> {
    let trimmed = raw_url.trim();
    if trimmed.is_empty() {
        return Err("任务跳转链接为空".to_string());
    }
    let parsed = Url::parse(trimmed).map_err(|_| "无效的任务跳转链接格式".to_string())?;
    if !parsed.scheme().eq_ignore_ascii_case("https") {
        return Err("仅允许打开 HTTPS 协议的学习通任务链接".to_string());
    }
    let host = parsed
        .host_str()
        .map(|h| h.to_ascii_lowercase())
        .ok_or_else(|| "任务链接缺少有效主机名".to_string())?;
    if host != "chaoxing.com" && !host.ends_with(".chaoxing.com") {
        return Err("仅允许打开学习通官方域名（*.chaoxing.com）的任务链接".to_string());
    }
    Ok(parsed.to_string())
}

async fn read_near_cache(state: &AppState) -> Result<Option<TasksListResponse>, String> {
    if let Some(near) = state
        .read_json::<TasksListResponse>(TASKS_CACHE_NEAR_FILE)
        .await?
    {
        return Ok(Some(near));
    }
    if let Some(legacy) = state.read_json::<TasksListResponse>(TASKS_CACHE_FILE).await? {
        if matches!(legacy.sync_scope, Some(TaskSyncScope::Near)) {
            return Ok(Some(legacy));
        }
    }
    Ok(None)
}

async fn read_full_cache(state: &AppState) -> Result<Option<TasksListResponse>, String> {
    if let Some(full) = state
        .read_json::<TasksListResponse>(TASKS_CACHE_FULL_FILE)
        .await?
    {
        return Ok(Some(full));
    }
    if let Some(legacy) = state.read_json::<TasksListResponse>(TASKS_CACHE_FILE).await? {
        if matches!(legacy.sync_scope, Some(TaskSyncScope::Full)) {
            return Ok(Some(legacy));
        }
    }
    Ok(None)
}

async fn load_effective_cache(state: &AppState) -> Result<Option<TasksListResponse>, String> {
    let near = read_near_cache(state).await?;
    let full = read_full_cache(state).await?;
    Ok(merge_near_and_full_caches(
        near.as_ref(),
        full.as_ref(),
        now_shanghai_ms(),
    ))
}

pub async fn load_ignore_rules(state: &AppState) -> Result<TaskIgnoreRules, String> {
    let raw = state
        .read_json::<TaskIgnoreRules>(TASKS_IGNORE_RULES_FILE)
        .await?
        .unwrap_or_default();
    Ok(deduplicate_ignore_rules(&raw))
}

async fn save_ignore_rules(state: &AppState, rules: &TaskIgnoreRules) -> Result<(), String> {
    state
        .write_json_atomic(TASKS_IGNORE_RULES_FILE, rules)
        .await
}

fn build_empty_list_response(rules: &TaskIgnoreRules) -> TasksListResponse {
    TasksListResponse {
        sync_scope: None,
        items: Vec::new(),
        pending_count: None,
        overdue_count: None,
        completed_count: None,
        ignored_count: Some((rules.ignored_courses.len() + rules.ignored_tasks.len()) as u32),
        ignored_courses: rules.ignored_courses.clone(),
        ignored_tasks: rules.ignored_tasks.clone(),
        cache_generate_time: None,
        last_synced_at: None,
        failed_courses: None,
        sync_warning: None,
    }
}

pub async fn get_summary(state: &AppState) -> ApiResponse<TasksSummary> {
    let rules = match load_ignore_rules(state).await {
        Ok(r) => r,
        Err(err) => return ApiResponse::internal_error(err),
    };
    match load_effective_cache(state).await {
        Ok(Some(mut cached)) => {
            apply_ignore_rules(&mut cached, &rules);
            ApiResponse::ok(build_tasks_summary(&cached), "已加载本地待办摘要")
        }
        Ok(None) => ApiResponse::empty(
            TasksSummary {
                sync_scope: None,
                pending_count: None,
                overdue_count: None,
                nearest_pending_title: None,
                nearest_pending_due_at: None,
                nearest_overdue_title: None,
                nearest_overdue_due_at: None,
                cache_generate_time: None,
                last_synced_at: None,
                failed_courses: None,
                sync_warning: None,
            },
            "尚未同步学习通待办数据",
        ),
        Err(err) => ApiResponse::internal_error(err),
    }
}

pub async fn list_tasks(state: &AppState, query: TasksQuery) -> ApiResponse<TasksListResponse> {
    let rules = match load_ignore_rules(state).await {
        Ok(r) => r,
        Err(err) => return ApiResponse::internal_error(err),
    };
    match load_effective_cache(state).await {
        Ok(Some(mut cached)) => {
            refresh_overdue_statuses(&mut cached.items, now_shanghai_ms());
            sort_tasks(&mut cached.items);
            apply_ignore_rules(&mut cached, &rules);

            let filter = query.filter.as_deref().unwrap_or("all");
            let filtered_items: Vec<TaskItem> = cached
                .items
                .into_iter()
                .filter(|item| match filter {
                    "pending" => !item.ignored && matches!(item.status, TaskStatus::Pending),
                    "overdue" => !item.ignored && matches!(item.status, TaskStatus::Overdue),
                    "completed" => !item.ignored && matches!(item.status, TaskStatus::Completed),
                    "ignored" => item.ignored,
                    "all_including_ignored" => true,
                    _ => !item.ignored,
                })
                .collect();

            ApiResponse::ok(
                TasksListResponse {
                    sync_scope: cached.sync_scope,
                    items: filtered_items,
                    pending_count: cached.pending_count,
                    overdue_count: cached.overdue_count,
                    completed_count: cached.completed_count,
                    ignored_count: cached.ignored_count,
                    ignored_courses: cached.ignored_courses,
                    ignored_tasks: cached.ignored_tasks,
                    cache_generate_time: cached.cache_generate_time,
                    last_synced_at: cached.last_synced_at,
                    failed_courses: cached.failed_courses,
                    sync_warning: cached.sync_warning,
                },
                "已加载本地任务列表",
            )
        }
        Ok(None) => ApiResponse::empty(build_empty_list_response(&rules), "尚未同步任务列表"),
        Err(err) => ApiResponse::internal_error(err),
    }
}

/// 更新用户双粒度忽略规则（单条任务 / 整门课程 / 批量忽略与恢复），并返回最新标注后的全量任务列表。
pub async fn update_ignore_rules(
    state: &AppState,
    input: UpdateTaskIgnoreInput,
) -> ApiResponse<TasksListResponse> {
    let _session = state.sessions.lock().await;
    let mut rules = match load_ignore_rules(state).await {
        Ok(r) => r,
        Err(err) => return ApiResponse::internal_error(err),
    };
    let effective_cache = match load_effective_cache(state).await {
        Ok(c) => c,
        Err(err) => return ApiResponse::internal_error(err),
    };
    let cached_by_id: HashMap<&str, &TaskItem> = effective_cache
        .as_ref()
        .map(|c| c.items.iter().map(|i| (i.id.as_str(), i)).collect())
        .unwrap_or_default();

    let cached_items = effective_cache
        .as_ref()
        .map_or(&[][..], |c| c.items.as_slice());
    let now_iso = now_iso_shanghai();
    let msg: String;

    match input.action {
        TaskIgnoreAction::IgnoreTask => {
            let Some(task_id) = input
                .task_id
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToOwned::to_owned)
            else {
                return ApiResponse::validation_error("缺少需要忽略的任务 ID");
            };

            let matched = cached_by_id.get(task_id.as_str()).copied();
            let title = input
                .title
                .as_deref()
                .map(collapse_whitespace)
                .filter(|s| !s.is_empty())
                .or_else(|| matched.map(|i| i.title.clone()))
                .unwrap_or_else(|| task_id.clone());
            let course_name = input
                .course_name
                .as_deref()
                .map(collapse_whitespace)
                .filter(|s| !s.is_empty())
                .or_else(|| matched.and_then(|i| i.course_name.clone()));
            let course_id = input
                .course_id
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToOwned::to_owned)
                .or_else(|| matched.and_then(|i| i.course_id.clone()));

            let new_rule = IgnoredTaskRule {
                aggregate_id: matched.map(is_aggregate_work),
                task_id,
                title: title.clone(),
                course_name,
                course_id,
                event_type: matched.map(|i| i.event_type.clone()),
                due_at: matched.and_then(|i| i.due_at.clone()),
                ignored_at: now_iso,
            };

            rules
                .ignored_tasks
                .retain(|r| r.task_id != new_rule.task_id);
            rules.ignored_tasks.push(new_rule);
            msg = format!("已忽略任务「{}」", title);
        }
        TaskIgnoreAction::RestoreTask => {
            let Some(task_id) = input
                .task_id
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            else {
                return ApiResponse::validation_error("缺少需要恢复的任务 ID");
            };

            let matched_cached = cached_by_id.get(task_id).copied();
            let display_title = rules
                .ignored_tasks
                .iter()
                .find(|r| r.task_id == task_id)
                .map(|r| r.title.clone())
                .or_else(|| {
                    input
                        .title
                        .as_deref()
                        .map(collapse_whitespace)
                        .filter(|s| !s.is_empty())
                })
                .or_else(|| matched_cached.map(|i| i.title.clone()))
                .unwrap_or_else(|| task_id.to_string());

            rules.ignored_tasks.retain(|r| {
                r.task_id != task_id
                    && !resolve_ignored_task(cached_items, &cached_by_id, r)
                        .is_some_and(|item| item.id == task_id)
            });
            msg = format!("已恢复任务「{}」", display_title);
        }
        TaskIgnoreAction::IgnoreCourse => {
            let mut clean_cid = input
                .course_id
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToOwned::to_owned);
            let clean_name = input
                .course_name
                .as_deref()
                .map(collapse_whitespace)
                .filter(|s| !s.is_empty());

            if clean_cid.is_none() {
                if let Some(name) = &clean_name {
                    let ids = course_ids_for_rules(cached_items, &rules);
                    match ids.get(&normalize_match_text(name)) {
                        Some(None) => {
                            return ApiResponse::validation_error(
                                "存在同名课程，请选择具体课程或仅忽略此任务",
                            )
                        }
                        Some(id) => clean_cid = id.clone(),
                        None => {}
                    }
                }
            }

            let Some(key) = normalize_course_key(clean_cid.as_deref(), clean_name.as_deref())
            else {
                return ApiResponse::validation_error("缺少可识别的课程信息（课程 ID 或课程名）");
            };

            let display_name = clean_name
                .clone()
                .or_else(|| clean_cid.clone())
                .unwrap_or_else(|| key.clone());

            rules.ignored_courses.retain(|r| {
                if r.key == key {
                    return false;
                }
                !is_same_course(
                    r.course_id.as_deref(),
                    Some(r.course_name.as_str()),
                    clean_cid.as_deref(),
                    Some(display_name.as_str()),
                )
            });
            rules.ignored_courses.push(IgnoredCourseRule {
                key,
                course_id: clean_cid,
                course_name: display_name.clone(),
                ignored_at: now_iso,
            });
            msg = format!("已忽略课程「{}」的全部任务", display_name);
        }
        TaskIgnoreAction::RestoreCourse => {
            let target_key = input
                .course_key
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToOwned::to_owned)
                .or_else(|| {
                    normalize_course_key(input.course_id.as_deref(), input.course_name.as_deref())
                });
            let clean_cid = input
                .course_id
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty());
            let clean_name = input
                .course_name
                .as_deref()
                .map(collapse_whitespace)
                .filter(|s| !s.is_empty());

            if target_key.is_none() && clean_cid.is_none() && clean_name.is_none() {
                return ApiResponse::validation_error("缺少需要恢复的课程标识");
            }

            let exact_key = rules
                .ignored_courses
                .iter()
                .any(|r| Some(&r.key) == target_key.as_ref());
            if !exact_key && clean_cid.is_none() {
                if let Some(name) = &clean_name {
                    let ids = course_ids_for_rules(cached_items, &rules);
                    if matches!(ids.get(&normalize_match_text(name)), Some(None)) {
                        return ApiResponse::validation_error("存在同名课程，请选择需要恢复的课程");
                    }
                }
            }
            let mut removed_name: Option<String> = None;
            rules.ignored_courses.retain(|r| {
                let matched = if exact_key {
                    Some(&r.key) == target_key.as_ref()
                } else {
                    is_same_course(
                        r.course_id.as_deref(),
                        Some(r.course_name.as_str()),
                        clean_cid,
                        clean_name.as_deref(),
                    )
                };
                if matched && removed_name.is_none() {
                    removed_name = Some(r.course_name.clone());
                }
                !matched
            });

            let display_name = removed_name
                .or(clean_name)
                .or(target_key)
                .unwrap_or_else(|| "所选课程".to_string());
            msg = format!(
                "已恢复课程「{}」，若期间有新发布任务可点击「完整同步」更新",
                display_name
            );
        }
        TaskIgnoreAction::IgnoreTasksBatch => {
            let clean_ids: Vec<String> = input
                .task_ids
                .iter()
                .map(|s| s.trim())
                .filter(|s| !s.is_empty())
                .map(ToOwned::to_owned)
                .collect();
            if clean_ids.is_empty() {
                return ApiResponse::validation_error("缺少需要批量忽略的任务列表");
            }
            let mut added = 0usize;
            for task_id in clean_ids {
                let matched = cached_by_id.get(task_id.as_str()).copied();
                let new_rule = IgnoredTaskRule {
                    aggregate_id: matched.map(is_aggregate_work),
                    title: matched
                        .map(|i| i.title.clone())
                        .unwrap_or_else(|| task_id.clone()),
                    course_name: matched.and_then(|i| i.course_name.clone()),
                    course_id: matched.and_then(|i| i.course_id.clone()),
                    event_type: matched.map(|i| i.event_type.clone()),
                    due_at: matched.and_then(|i| i.due_at.clone()),
                    task_id,
                    ignored_at: now_iso.clone(),
                };
                if rules
                    .ignored_tasks
                    .iter()
                    .any(|r| r.task_id == new_rule.task_id)
                {
                    continue;
                }
                rules.ignored_tasks.push(new_rule);
                added += 1;
            }
            msg = format!("已批量忽略 {} 项任务", added);
        }
        TaskIgnoreAction::RestoreTasksBatch => {
            let id_set: HashSet<&str> = input
                .task_ids
                .iter()
                .map(|s| s.trim())
                .filter(|s| !s.is_empty())
                .collect();
            if id_set.is_empty() {
                return ApiResponse::validation_error("缺少需要批量恢复的任务列表");
            }
            let before = rules.ignored_tasks.len();
            rules.ignored_tasks.retain(|r| {
                !id_set.contains(r.task_id.as_str())
                    && !resolve_ignored_task(cached_items, &cached_by_id, r)
                        .is_some_and(|item| id_set.contains(item.id.as_str()))
            });
            let restored = before.saturating_sub(rules.ignored_tasks.len());
            msg = format!("已恢复 {} 项任务", restored);
        }
    }

    rules = deduplicate_ignore_rules(&rules);

    if let Err(err) = save_ignore_rules(state, &rules).await {
        return ApiResponse::internal_error(err);
    }

    match effective_cache {
        Some(mut cached) => {
            refresh_overdue_statuses(&mut cached.items, now_shanghai_ms());
            sort_tasks(&mut cached.items);
            apply_ignore_rules(&mut cached, &rules);
            ApiResponse::ok(cached, msg)
        }
        None => ApiResponse::ok(build_empty_list_response(&rules), msg),
    }
}

/// 校验指定 Cookie 是否为已认证的学习通会话（匿名或过期 Cookie 会返回 code=-1 或跳登录页）。
pub async fn probe_chaoxing_cookies(
    state: &AppState,
    cookies: &[StoredCookie],
) -> Result<ChaoxingProbeStatus, String> {
    if cookies.is_empty() {
        return Ok(ChaoxingProbeStatus::Unauthenticated);
    }
    let normalized = normalize_chaoxing_cookies(cookies);
    let resp = state
        .http
        .get_text(CHAOXING_NEAR_TASKS_URL, &normalized, None)
        .await?;
    if is_chaoxing_login_response(&resp.final_url, &resp.body) {
        return Ok(ChaoxingProbeStatus::Expired);
    }
    if resp.status != 200 {
        return Err(format!("学习通返回异常状态码 HTTP {}", resp.status));
    }
    match parse_recommended_course_list(&resp.body, now_shanghai_ms())? {
        ChaoxingNearOutcome::Ok { .. } => Ok(ChaoxingProbeStatus::Authenticated),
        ChaoxingNearOutcome::SessionExpired => Ok(ChaoxingProbeStatus::Expired),
    }
}

/// 供账号会话校验复用的学习通聚合接口探测。
pub async fn probe_chaoxing_session(state: &AppState) -> Result<ChaoxingProbeStatus, String> {
    let cookies = state.vault.load_cookies("chaoxing")?;
    probe_chaoxing_cookies(state, &cookies).await
}

pub enum ChaoxingProbeStatus {
    Unauthenticated,
    Authenticated,
    Expired,
}

pub async fn refresh_tasks(
    state: &AppState,
    input: Option<TasksRefreshInput>,
) -> ApiResponse<TasksListResponse> {
    refresh_tasks_with_progress(state, input, Arc::new(|_, _, _| {})).await
}

pub async fn refresh_tasks_with_progress(
    state: &AppState,
    input: Option<TasksRefreshInput>,
    on_progress: Arc<dyn Fn(Option<u32>, Option<u32>, String) + Send + Sync>,
) -> ApiResponse<TasksListResponse> {
    let endpoints = ChaoxingEndpoints::default();
    refresh_tasks_with_endpoints(state, input, &endpoints, on_progress).await
}

pub async fn refresh_tasks_with_endpoints(
    state: &AppState,
    input: Option<TasksRefreshInput>,
    endpoints: &ChaoxingEndpoints,
    on_progress: Arc<dyn Fn(Option<u32>, Option<u32>, String) + Send + Sync>,
) -> ApiResponse<TasksListResponse> {
    let mode = input.map(|i| i.mode).unwrap_or(TaskSyncScope::Near);
    let version = state.sessions.lock().await.chaoxing;
    let raw_cookies = match state.vault.load_cookies("chaoxing") {
        Ok(c) if !c.is_empty() => c,
        Ok(_) => return ApiResponse::unauthenticated("尚未授权登录学习通，请先在个人中心扫码登录"),
        Err(err) => return ApiResponse::internal_error(err),
    };
    let cookies = normalize_chaoxing_cookies(&raw_cookies);

    let now_ms = now_shanghai_ms();
    let near_resp = match state
        .http
        .get_text(&endpoints.near_tasks_url, &cookies, None)
        .await
    {
        Ok(r) => r,
        Err(err) => return ApiResponse::internal_error(format!("连接学习通失败：{}", err)),
    };

    let session = state.sessions.lock().await;
    if session.chaoxing != version {
        return ApiResponse::internal_error("账号已切换，已丢弃旧会话的结果");
    }
    if is_chaoxing_login_response(&near_resp.final_url, &near_resp.body) {
        return handle_session_expired(state, "学习通页面跳转至登录页，请重新扫码登录").await;
    }

    if is_chaoxing_rate_limited(near_resp.status, &near_resp.body) {
        mark_rate_limited();
        return ApiResponse::internal_error(
            "学习通请求过于频繁（触发风控限制），已保留本地缓存，请 10 分钟后再试",
        );
    }

    if near_resp.status != 200 {
        return ApiResponse::internal_error(format!(
            "学习通聚合接口返回异常状态码 HTTP {}",
            near_resp.status
        ));
    }

    let (cache_generate_time, near_items) =
        match parse_recommended_course_list(&near_resp.body, now_ms) {
            Ok(ChaoxingNearOutcome::SessionExpired) => {
                return handle_session_expired(
                    state,
                    "学习通会话已失效（code=-1），请重新扫码登录",
                )
                .await;
            }
            Ok(ChaoxingNearOutcome::Ok {
                cache_generate_time,
                items,
            }) => (cache_generate_time, items),
            Err(err) => return ApiResponse::internal_error(err),
        };

    let _ = account_service::update_chaoxing_status(
        state,
        AccountConnectionStatus::Authenticated,
        None,
    )
    .await;

    let near_synced_at = now_iso_shanghai();
    let near_list = merge_sort_and_build_list(
        near_items.clone(),
        Vec::new(),
        TaskSyncScope::Near,
        cache_generate_time.clone(),
        near_synced_at,
        now_ms,
    );

    if let Err(err) = state
        .write_json_atomic(TASKS_CACHE_NEAR_FILE, &near_list)
        .await
    {
        return ApiResponse::internal_error(err);
    }

    let ignore_rules = load_ignore_rules(state).await.unwrap_or_default();

    match mode {
        TaskSyncScope::Near => {
            let existing_full = read_full_cache(state).await.ok().flatten();
            let mut effective = merge_near_and_full_caches(
                Some(&near_list),
                existing_full.as_ref(),
                now_shanghai_ms(),
            )
            .unwrap_or(near_list);
            apply_ignore_rules(&mut effective, &ignore_rules);

            let msg = if existing_full.is_some() {
                format!(
                    "已快捷刷新临近待办并保留完整同步历史（待完成 {} 项、已逾期 {} 项）",
                    effective.pending_count.unwrap_or(0),
                    effective.overdue_count.unwrap_or(0)
                )
            } else {
                format!(
                    "学习通临近待办已刷新（待完成 {} 项、已逾期 {} 项）",
                    effective.pending_count.unwrap_or(0),
                    effective.overdue_count.unwrap_or(0)
                )
            };
            ApiResponse::ok(effective, msg)
        }
        TaskSyncScope::Full => {
            if let Some(remaining_secs) = check_rate_limit_cooldown() {
                let mins = (remaining_secs + 59) / 60;
                return ApiResponse::internal_error(format!(
                    "学习通刚触发频率限制，已暂停完整同步并保留本地缓存，请约 {} 分钟后再试",
                    mins.max(1)
                ));
            }

            // 架构扩展位（v1.1 §5.9 / §5.10）：
            // 待全校 examlist 与全局 stu-work 的字段级 DOM 结构在文档 v1.2 抓包固化后，
            // 可在此处优先调用全局接口并在成功时跳过对应逐课拉取。
            drop(session);
            let result = run_full_course_sync_with_endpoints_and_ignore(
                &state.http,
                &cookies,
                &near_items,
                endpoints,
                &ignore_rules,
                Arc::clone(&on_progress),
            )
            .await;
            let session = state.sessions.lock().await;
            if session.chaoxing != version {
                return ApiResponse::internal_error("账号已切换，已丢弃旧会话的结果");
            }
            let sync_res = match result {
                Ok(res) => res,
                Err(ChaoxingSyncError::SessionExpired(detail)) => {
                    return handle_session_expired(state, &detail).await;
                }
                Err(ChaoxingSyncError::RateLimited(detail)) => {
                    mark_rate_limited();
                    return ApiResponse::internal_error(detail);
                }
                Err(ChaoxingSyncError::Failed(detail)) => {
                    return ApiResponse::internal_error(detail);
                }
            };

            let attempted_courses = sync_res
                .total_courses
                .saturating_sub(sync_res.skipped_ignored_courses);
            if attempted_courses > 0 && sync_res.failed_courses >= attempted_courses {
                return ApiResponse::internal_error(format!(
                    "全部 {} 门待同步在修课程均拉取失败，已保留本地缓存，请稍后重试",
                    attempted_courses
                ));
            }

            let mut realtime_items = sync_res.items;

            // 部分课程失败或已忽略跳过时，保留旧 full 缓存中对应课程的条目（跳过网络抓取但保留去重旧缓存，取消忽略后可即时展示）
            if !sync_res.failed_course_ids.is_empty()
                || !sync_res.skipped_course_ids.is_empty()
                || !ignore_rules.ignored_courses.is_empty()
            {
                if let Ok(Some(mut prev_full)) = read_full_cache(state).await {
                    backfill_missing_course_ids(
                        &mut prev_full.items,
                        Some(&sync_res.course_name_to_id),
                    );
                    let mut seen: HashSet<_> =
                        realtime_items.iter().map(|item| item.id.clone()).collect();
                    for old_item in prev_full.items {
                        let by_failed_or_skipped = old_item
                            .course_id
                            .as_ref()
                            .map(|cid| {
                                sync_res.failed_course_ids.contains(cid)
                                    || sync_res.skipped_course_ids.contains(cid)
                            })
                            .unwrap_or(false);
                        let by_ignored_rule = is_course_ignored(
                            &ignore_rules,
                            old_item.course_id.as_deref(),
                            old_item.course_name.as_deref(),
                        );
                        let preserve = by_failed_or_skipped || by_ignored_rule;
                        if preserve && seen.insert(old_item.id.clone()) {
                            realtime_items.push(old_item);
                        }
                    }
                }
            }

            let mut list = merge_sort_and_build_list_with_course_map(
                near_items,
                realtime_items,
                TaskSyncScope::Full,
                None,
                now_iso_shanghai(),
                now_shanghai_ms(),
                Some(&sync_res.course_name_to_id),
            );
            list.failed_courses = Some(sync_res.failed_courses as u32);
            list.sync_warning = if sync_res.failed_courses > 0 {
                Some(format!(
                    "另有 {} / {} 门在修课程拉取失败，部分任务可能未更新",
                    sync_res.failed_courses, attempted_courses
                ))
            } else {
                None
            };

            if let Err(err) = state.write_json_atomic(TASKS_CACHE_FULL_FILE, &list).await {
                return ApiResponse::internal_error(err);
            }

            let current_rules = load_ignore_rules(state).await.unwrap_or(ignore_rules);
            apply_ignore_rules(&mut list, &current_rules);

            let skip_suffix = if sync_res.skipped_ignored_courses > 0 {
                format!("，跳过 {} 门已忽略课程", sync_res.skipped_ignored_courses)
            } else {
                String::new()
            };

            let msg = if sync_res.failed_courses > 0 {
                let warning = list.sync_warning.clone().unwrap_or_default();
                format!(
                    "完整同步部分完成（待完成 {} 项、已逾期 {} 项{}；{}）",
                    list.pending_count.unwrap_or(0),
                    list.overdue_count.unwrap_or(0),
                    skip_suffix,
                    warning
                )
            } else if attempted_courses == 0 && sync_res.skipped_ignored_courses > 0 {
                format!(
                    "全部 {} 门在修课程均已忽略，已跳过课程拉取",
                    sync_res.total_courses
                )
            } else {
                format!(
                    "完整实时同步完成（待完成 {} 项、已逾期 {} 项，已同步 {} 门在修课程{}）",
                    list.pending_count.unwrap_or(0),
                    list.overdue_count.unwrap_or(0),
                    attempted_courses,
                    skip_suffix
                )
            };

            ApiResponse::ok(list, msg)
        }
    }
}

async fn handle_session_expired(
    state: &AppState,
    detail: &str,
) -> ApiResponse<TasksListResponse> {
    clear_runtime_caches();
    let _ = account_service::update_chaoxing_status(
        state,
        AccountConnectionStatus::Expired,
        Some(detail.to_string()),
    )
    .await;
    ApiResponse::session_expired("学习通会话已失效，请前往个人中心重新扫码登录")
}

/// 带“跳登录单次重试 + 9010 风控检测”的页面级 GET 请求（v1.1 §1.2-6 / §7.2）。
async fn fetch_chaoxing_page_get(
    http: &HttpClient,
    url: &str,
    cookies: &[StoredCookie],
    referer: Option<&str>,
    retry_delay_ms: u64,
) -> Result<HttpResponseData, ChaoxingSyncError> {
    for attempt in 0..2 {
        let resp = http
            .get_text(url, cookies, referer)
            .await
            .map_err(ChaoxingSyncError::Failed)?;

        if is_chaoxing_login_response(&resp.final_url, &resp.body) {
            if attempt == 0 {
                if retry_delay_ms > 0 {
                    tokio::time::sleep(Duration::from_millis(retry_delay_ms)).await;
                }
                continue;
            }
            return Err(ChaoxingSyncError::SessionExpired(
                "学习通页面连续跳转登录页，会话已失效".to_string(),
            ));
        }

        if is_chaoxing_rate_limited(resp.status, &resp.body) {
            return Err(ChaoxingSyncError::RateLimited(
                "学习通触发频率限制（9010），已暂停同步并保留本地缓存".to_string(),
            ));
        }

        if resp.status != 200 {
            return Err(ChaoxingSyncError::Failed(format!(
                "学习通页面返回异常状态码 HTTP {}",
                resp.status
            )));
        }

        return Ok(resp);
    }

    Err(ChaoxingSyncError::SessionExpired(
        "学习通会话已失效".to_string(),
    ))
}

/// 带“跳登录单次重试 + 9010 风控检测”的页面级表单 POST 请求。
async fn fetch_chaoxing_page_post(
    http: &HttpClient,
    url: &str,
    cookies: &[StoredCookie],
    form: &[(&str, &str)],
    referer: Option<&str>,
    retry_delay_ms: u64,
) -> Result<HttpResponseData, ChaoxingSyncError> {
    for attempt in 0..2 {
        let resp = http
            .post_form(url, cookies, form, referer)
            .await
            .map_err(ChaoxingSyncError::Failed)?;

        if is_chaoxing_login_response(&resp.final_url, &resp.body) {
            if attempt == 0 {
                if retry_delay_ms > 0 {
                    tokio::time::sleep(Duration::from_millis(retry_delay_ms)).await;
                }
                continue;
            }
            return Err(ChaoxingSyncError::SessionExpired(
                "学习通课程列表跳转登录页，会话已失效".to_string(),
            ));
        }

        if is_chaoxing_rate_limited(resp.status, &resp.body) {
            return Err(ChaoxingSyncError::RateLimited(
                "学习通触发频率限制（9010），已暂停同步并保留本地缓存".to_string(),
            ));
        }

        if resp.status != 200 {
            return Err(ChaoxingSyncError::Failed(format!(
                "获取学习通课程列表失败（HTTP {}）",
                resp.status
            )));
        }

        return Ok(resp);
    }

    Err(ChaoxingSyncError::SessionExpired(
        "学习通会话已失效".to_string(),
    ))
}

fn compute_jitter_ms(min_ms: u64, max_ms: u64, salt: usize) -> u64 {
    if max_ms == 0 || max_ms < min_ms {
        return 0;
    }
    let span = max_ms - min_ms + 1;
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.subsec_nanos() as u64)
        .unwrap_or(0);
    let mixed = nanos
        .wrapping_mul(6_364_136_223_846_793_005)
        .wrapping_add((salt as u64).wrapping_mul(1_442_695_040_888_963_407));
    min_ms + (mixed % span)
}

pub async fn run_full_course_sync_with_endpoints(
    http: &HttpClient,
    cookies: &[StoredCookie],
    near_items: &[TaskItem],
    endpoints: &ChaoxingEndpoints,
    on_progress: Arc<dyn Fn(Option<u32>, Option<u32>, String) + Send + Sync>,
) -> Result<FullSyncResult, ChaoxingSyncError> {
    let empty_rules = TaskIgnoreRules::default();
    run_full_course_sync_with_endpoints_and_ignore(
        http,
        cookies,
        near_items,
        endpoints,
        &empty_rules,
        on_progress,
    )
    .await
}

pub async fn run_full_course_sync_with_endpoints_and_ignore(
    http: &HttpClient,
    cookies: &[StoredCookie],
    near_items: &[TaskItem],
    endpoints: &ChaoxingEndpoints,
    ignore_rules: &TaskIgnoreRules,
    on_progress: Arc<dyn Fn(Option<u32>, Option<u32>, String) + Send + Sync>,
) -> Result<FullSyncResult, ChaoxingSyncError> {
    on_progress(None, None, "正在获取学习通在修课程列表…".to_string());

    // v1.1 §12.3-4：fid 缺失时回退 "-1"，避免传空值触发权限异常
    let fid = find_cookie_value(cookies, "fid")
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("-1");
    let form = [
        ("courseType", "1"),
        ("courseFolderId", "0"),
        ("query", ""),
        ("pageHeader", "-1"),
        ("single", "0"),
        ("superstarClass", "0"),
        ("isFirefly", "0"),
        ("courseLevelLabelId", "0"),
        ("fid", fid),
        ("from", ""),
    ];

    let list_resp = fetch_chaoxing_page_post(
        http,
        &endpoints.course_list_url,
        cookies,
        &form,
        None,
        endpoints.login_retry_delay_ms,
    )
    .await?;

    let all_courses = parse_course_list_html(&list_resp.body);
    let total_courses = all_courses.len();
    let course_name_to_id = build_unique_course_name_map(
        all_courses
            .iter()
            .map(|c| (Some(c.course_id.as_str()), Some(c.course_name.as_str()))),
    );
    if total_courses == 0 {
        on_progress(Some(0), Some(0), "当前账号暂无本学期在修课程".to_string());
        return Ok(FullSyncResult {
            items: Vec::new(),
            total_courses: 0,
            skipped_ignored_courses: 0,
            skipped_course_ids: HashSet::new(),
            failed_courses: 0,
            failed_course_ids: HashSet::new(),
            course_name_to_id,
        });
    }

    let mut courses = Vec::with_capacity(total_courses);
    let mut skipped_course_ids = HashSet::new();
    let mut skipped_ignored_courses = 0usize;
    for course in all_courses {
        let name = normalize_match_text(&course.course_name);
        if is_course_ignored(
            ignore_rules,
            Some(&course.course_id),
            course_name_to_id
                .contains_key(&name)
                .then_some(course.course_name.as_str()),
        ) {
            skipped_ignored_courses += 1;
            skipped_course_ids.insert(course.course_id);
        } else {
            courses.push(course);
        }
    }
    let active_courses_count = courses.len();

    if active_courses_count == 0 {
        on_progress(
            Some(0),
            Some(0),
            format!("全部 {} 门在修课程均已忽略，已跳过拉取", total_courses),
        );
        return Ok(FullSyncResult {
            items: Vec::new(),
            total_courses,
            skipped_ignored_courses,
            skipped_course_ids,
            failed_courses: 0,
            failed_course_ids: HashSet::new(),
            course_name_to_id,
        });
    }

    let discover_msg = if skipped_ignored_courses > 0 {
        format!(
            "已发现 {} 门在修课程（跳过 {} 门已忽略），正在低频同步 {} 门课程…",
            total_courses, skipped_ignored_courses, active_courses_count
        )
    } else {
        format!(
            "已发现 {} 门本学期在修课程，正在低频同步作业与考试…",
            total_courses
        )
    };
    on_progress(Some(0), Some(active_courses_count as u32), discover_msg);

    let near_due_index = build_near_due_index(near_items, &course_name_to_id);

    let semaphore = Arc::new(Semaphore::new(FULL_SYNC_CONCURRENCY));
    let completed_counter = Arc::new(AtomicU32::new(0));
    let abort_flag = Arc::new(AtomicBool::new(false));
    let http_arc = http.clone();
    let cookies_arc = Arc::new(cookies.to_vec());
    let near_index_arc = Arc::new(near_due_index);
    let endpoints_arc = Arc::new(endpoints.clone());

    let mut handles = Vec::with_capacity(active_courses_count);
    for (idx, course) in courses.into_iter().enumerate() {
        let permit_sem = Arc::clone(&semaphore);
        let http_clone = http_arc.clone();
        let cookies_clone = Arc::clone(&cookies_arc);
        let near_clone = Arc::clone(&near_index_arc);
        let endpoints_clone = Arc::clone(&endpoints_arc);
        let progress_clone = Arc::clone(&on_progress);
        let counter_clone = Arc::clone(&completed_counter);
        let abort_clone = Arc::clone(&abort_flag);

        handles.push(tokio::spawn(async move {
            let course_id = course.course_id.clone();
            let _permit = permit_sem
                .acquire_owned()
                .await
                .map_err(|e| (course_id.clone(), ChaoxingSyncError::Failed(e.to_string())))?;

            if abort_clone.load(Ordering::SeqCst) {
                return Err((
                    course_id,
                    ChaoxingSyncError::Failed("同步已提前中止".to_string()),
                ));
            }

            // v1.1 §5.8：请求间增加 300–800ms 抖动降低 9010 风控概率
            if idx > 0 {
                let jitter = compute_jitter_ms(
                    endpoints_clone.jitter_min_ms,
                    endpoints_clone.jitter_max_ms,
                    idx,
                );
                if jitter > 0 {
                    tokio::time::sleep(Duration::from_millis(jitter)).await;
                }
            }

            if abort_clone.load(Ordering::SeqCst) {
                return Err((
                    course_id,
                    ChaoxingSyncError::Failed("同步已提前中止".to_string()),
                ));
            }

            let result = fetch_single_course_tasks_with_endpoints(
                &http_clone,
                &cookies_clone,
                &course,
                &near_clone,
                &endpoints_clone,
            )
            .await;

            // 仅在 9010 风控时提前中止其余课程；单课 SessionExpired 不中止其余课程，由外层按整体结果判定
            if matches!(result, Err(ChaoxingSyncError::RateLimited(_))) {
                abort_clone.store(true, Ordering::SeqCst);
            }

            let done = counter_clone.fetch_add(1, Ordering::SeqCst) + 1;
            let msg = format!("正在同步在修课程 {} / {}", done, active_courses_count);
            progress_clone(Some(done), Some(active_courses_count as u32), msg);
            result
                .map(|items| (course_id.clone(), items))
                .map_err(|e| (course_id, e))
        }));
    }

    let mut all_items = Vec::new();
    let mut succeeded_courses = 0usize;
    let mut failed_courses = 0usize;
    let mut session_expired_courses = 0usize;
    let mut failed_course_ids = HashSet::new();
    let mut first_session_expired: Option<String> = None;
    let mut fatal_rate_limited: Option<String> = None;

    for handle in handles {
        match handle.await {
            Ok(Ok((_, mut course_items))) => {
                succeeded_courses += 1;
                all_items.append(&mut course_items);
            }
            Ok(Err((course_id, ChaoxingSyncError::SessionExpired(msg)))) => {
                failed_courses += 1;
                session_expired_courses += 1;
                failed_course_ids.insert(course_id);
                if first_session_expired.is_none() {
                    first_session_expired = Some(msg);
                }
            }
            Ok(Err((course_id, ChaoxingSyncError::RateLimited(msg)))) => {
                failed_courses += 1;
                failed_course_ids.insert(course_id);
                if fatal_rate_limited.is_none() {
                    fatal_rate_limited = Some(msg);
                }
            }
            Ok(Err((course_id, ChaoxingSyncError::Failed(_)))) => {
                failed_courses += 1;
                failed_course_ids.insert(course_id);
            }
            Err(_) => {
                failed_courses += 1;
            }
        }
    }

    if let Some(msg) = fatal_rate_limited {
        return Err(ChaoxingSyncError::RateLimited(msg));
    }

    // v1.2 §12.0：仅当没有任何课程成功、且全部失败课程均为 SessionExpired 时，才判定为全局会话失效；
    // 只要存在成功课程，个别跳登录的课程只计入 failed_courses 并告警，绝不误杀整个账号状态。
    if succeeded_courses == 0
        && session_expired_courses > 0
        && session_expired_courses == failed_courses
    {
        return Err(ChaoxingSyncError::SessionExpired(
            first_session_expired.unwrap_or_else(|| "学习通会话已失效".to_string()),
        ));
    }

    Ok(FullSyncResult {
        items: all_items,
        total_courses,
        skipped_ignored_courses,
        skipped_course_ids,
        failed_courses,
        failed_course_ids,
        course_name_to_id,
    })
}

fn build_near_due_index(
    near_items: &[TaskItem],
    course_ids: &HashMap<String, String>,
) -> HashMap<String, String> {
    let mut index = HashMap::new();
    let mut candidates = HashMap::new();
    for item in near_items {
        if item.event_type != TaskEventType::Work {
            continue;
        }
        if let Some(due) = &item.due_at {
            index.insert(item.id.clone(), due.clone());
        }
        let cid = item
            .course_id
            .as_ref()
            .or_else(|| course_ids.get(&normalize_match_text(item.course_name.as_deref()?)));
        if let Some(cid) = cid {
            let key = format!("title:{cid}:{}", normalize_match_text(&item.title));
            let candidate = item.due_at.as_ref().filter(|_| is_aggregate_work(item));
            // 多个同名作业即使截止时间相同也不能复用。
            candidates
                .entry(key)
                .and_modify(|v| *v = None)
                .or_insert(candidate);
        }
    }
    index.extend(
        candidates
            .into_iter()
            .filter_map(|(k, v)| v.map(|due| (k, due.clone()))),
    );
    index
}

async fn load_or_fetch_course_tokens(
    http: &HttpClient,
    cookies: &[StoredCookie],
    course: &CourseCardRef,
    endpoints: &ChaoxingEndpoints,
    force_refresh: bool,
) -> Result<(CourseDetailTokens, String, bool), ChaoxingSyncError> {
    let cache_key = format!("{}:{}:{}", course.course_id, course.clazz_id, course.cpi);
    if endpoints.use_token_cache && !force_refresh {
        if let Some((tokens, final_url)) = get_cached_course_tokens(&cache_key) {
            return Ok((tokens, final_url, true));
        }
    }

    let middle_url = format!(
        "{}?courseid={}&clazzid={}&cpi={}&ismooc2=1&v=2",
        endpoints.course_middle_url, course.course_id, course.clazz_id, course.cpi
    );
    let detail_resp = fetch_chaoxing_page_get(
        http,
        &middle_url,
        cookies,
        None,
        endpoints.login_retry_delay_ms,
    )
    .await?;

    let tokens = parse_course_tokens_html(&detail_resp.body)
        .ok_or_else(|| ChaoxingSyncError::Failed("未能解析课程隐藏令牌字段".to_string()))?;

    if endpoints.use_token_cache {
        put_cached_course_tokens(cache_key, tokens.clone(), detail_resp.final_url.clone());
    }
    Ok((tokens, detail_resp.final_url, false))
}

pub async fn fetch_single_course_tasks_with_endpoints(
    http: &HttpClient,
    cookies: &[StoredCookie],
    course: &CourseCardRef,
    near_due_index: &HashMap<String, String>,
    endpoints: &ChaoxingEndpoints,
) -> Result<Vec<TaskItem>, ChaoxingSyncError> {
    let cache_key = format!("{}:{}:{}", course.course_id, course.clazz_id, course.cpi);
    let (mut tokens, mut detail_final_url, mut from_cache) =
        load_or_fetch_course_tokens(http, cookies, course, endpoints, false).await?;

    loop {
        match fetch_course_work_and_exams(
            http,
            cookies,
            course,
            &tokens,
            &detail_final_url,
            near_due_index,
            endpoints,
        )
        .await
        {
            Ok(items) => return Ok(items),
            Err(err) if from_cache => {
                // 缓存令牌过期自愈：失效该课令牌缓存并重拉一次课程详情页再试（v1.1 §7.2）
                invalidate_cached_course_tokens(&cache_key);
                let refreshed =
                    load_or_fetch_course_tokens(http, cookies, course, endpoints, true).await?;
                tokens = refreshed.0;
                detail_final_url = refreshed.1;
                from_cache = false;
                let _ = err;
            }
            Err(err) => return Err(err),
        }
    }
}

async fn fetch_course_work_and_exams(
    http: &HttpClient,
    cookies: &[StoredCookie],
    course: &CourseCardRef,
    tokens: &CourseDetailTokens,
    detail_final_url: &str,
    near_due_index: &HashMap<String, String>,
    endpoints: &ChaoxingEndpoints,
) -> Result<Vec<TaskItem>, ChaoxingSyncError> {
    if tokens.work_enc.is_empty() && tokens.exam_enc.is_empty() {
        return Err(ChaoxingSyncError::Failed(
            "课程页面缺少作业与考试令牌".to_string(),
        ));
    }

    let mut collected = Vec::new();
    let now_ms = now_shanghai_ms();
    let now_dt = now_shanghai();
    // v1.1 §12.3-4：t 为空时回退当前毫秒时间戳
    let effective_t = if tokens.t.trim().is_empty() {
        now_ms.to_string()
    } else {
        tokens.t.clone()
    };

    // 1. 拉取单门课作业列表（注意 courseId / classId 大小写；支持分页兜底；绝不静默吞错）
    if !tokens.work_enc.is_empty() {
        let mut page = 1u32;
        let mut seen_work_ids: HashSet<String> = HashSet::new();
        let mut work_rows = Vec::new();
        let mut title_counts = HashMap::new();

        loop {
            let work_url = if page == 1 {
                format!(
                    "{}?courseId={}&classId={}&cpi={}&ut=s&t={}&stuenc={}&enc={}",
                    endpoints.work_list_url,
                    course.course_id,
                    course.clazz_id,
                    course.cpi,
                    effective_t,
                    tokens.enc,
                    tokens.work_enc
                )
            } else {
                format!(
                    "{}?courseId={}&classId={}&cpi={}&ut=s&t={}&stuenc={}&enc={}&pageNum={}",
                    endpoints.work_list_url,
                    course.course_id,
                    course.clazz_id,
                    course.cpi,
                    effective_t,
                    tokens.enc,
                    tokens.work_enc,
                    page
                )
            };

            let work_resp = fetch_chaoxing_page_get(
                http,
                &work_url,
                cookies,
                Some(detail_final_url),
                endpoints.login_retry_delay_ms,
            )
            .await?;

            let rows = parse_work_list_html_for_course(&work_resp.body, Some(&course.course_id));
            let mut new_in_page = 0usize;

            for row in rows {
                if !seen_work_ids.insert(row.work_id.clone()) {
                    continue;
                }
                new_in_page += 1;
                let title = normalize_match_text(&row.title);
                *title_counts.entry(title.clone()).or_insert(0usize) += 1;
                work_rows.push((row, title, work_url.clone()));
            }

            if new_in_page == 0 || page >= MAX_WORK_LIST_PAGES {
                break;
            }
            let Some(next_page) = parse_work_list_next_page(&work_resp.body, page) else {
                break;
            };
            page = next_page;

            let jitter = compute_jitter_ms(
                endpoints.jitter_min_ms,
                endpoints.jitter_max_ms,
                page as usize,
            );
            if jitter > 0 {
                tokio::time::sleep(Duration::from_millis(jitter)).await;
            }
        }
        // 看完所有分页才能确定该课的同名作业是否唯一。
        for (row, title, work_url) in work_rows {
            let task_id = format!("work-{}", row.work_id);
            let mut due_at = near_due_index.get(&task_id).cloned();

            // 按文档 v1.1 §5.4.1 / §7.3：仅对“未交且缺少精确截止时间”的作业按需请求详情页
            let is_unsubmitted = row.raw_status.contains("未交")
                || row.raw_status.contains("未提交")
                || row.raw_status.contains("待做");
            if is_unsubmitted
                && due_at.is_none()
                && is_encoded_work(&task_id)
                && title_counts.get(&title) == Some(&1)
            {
                let key = format!("title:{}:{title}", course.course_id);
                due_at = near_due_index.get(&key).cloned();
            }
            if is_unsubmitted && due_at.is_none() {
                if let Some(ref detail_link) = row.detail_url {
                    match fetch_chaoxing_page_get(
                        http,
                        detail_link,
                        cookies,
                        Some(&work_url),
                        endpoints.login_retry_delay_ms,
                    )
                    .await
                    {
                        Ok(task_page) => {
                            due_at = parse_work_detail_due_at(&task_page.body, now_dt);
                        }
                        Err(ChaoxingSyncError::SessionExpired(msg)) => {
                            return Err(ChaoxingSyncError::SessionExpired(msg));
                        }
                        Err(ChaoxingSyncError::RateLimited(msg)) => {
                            return Err(ChaoxingSyncError::RateLimited(msg));
                        }
                        Err(ChaoxingSyncError::Failed(_)) => {
                            // 详情页单条拉取失败时保留 due_at=None，不伪造时间也不丢弃作业条目
                        }
                    }
                }
            }

            let status = map_chaoxing_status(&row.raw_status, due_at.as_deref(), now_ms);
            let remain_hint = if due_at.is_none() && !matches!(status, TaskStatus::Completed) {
                row.remain_hint
            } else {
                None
            };

            collected.push(TaskItem {
                id: task_id,
                event_type: TaskEventType::Work,
                title: row.title,
                course_name: Some(course.course_name.clone()),
                course_id: Some(course.course_id.clone()),
                source_provider: "chaoxing".to_string(),
                due_at,
                time_range: None,
                remain_hint,
                question_num: None,
                action_url: row.detail_url,
                status,
                ignored: false,
                ignored_by_course: false,
            });
        }
    }

    // 2. 拉取单门课考试列表（注意全小写 courseid / clazzid；绝不静默吞错）
    if !tokens.exam_enc.is_empty() {
        let exam_url = format!(
            "{}?courseid={}&clazzid={}&cpi={}&ut=s&t={}&userId={}&enc2={}&stuenc={}&enc={}&openc={}",
            endpoints.exam_list_url,
            course.course_id,
            course.clazz_id,
            course.cpi,
            effective_t,
            tokens.user_id,
            tokens.enc2,
            tokens.enc,
            tokens.exam_enc,
            tokens.openc
        );
        let exam_resp = fetch_chaoxing_page_get(
            http,
            &exam_url,
            cookies,
            Some(detail_final_url),
            endpoints.login_retry_delay_ms,
        )
        .await?;

        let mut exams = parse_exam_list_html_for_course(
            &exam_resp.body,
            Some(&course.course_id),
            &course.course_name,
            now_ms,
        );
        collected.append(&mut exams);
    }

    Ok(collected)
}

pub async fn clear_cache(state: &AppState) -> Result<(), String> {
    clear_runtime_caches();
    let _ = state.remove_data_file(TASKS_CACHE_NEAR_FILE).await;
    let _ = state.remove_data_file(TASKS_CACHE_FULL_FILE).await;
    let _ = state.remove_data_file(TASKS_IGNORE_RULES_FILE).await;
    state.remove_data_file(TASKS_CACHE_FILE).await
}
