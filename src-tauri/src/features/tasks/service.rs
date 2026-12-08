use crate::features::account::models::AccountConnectionStatus;
use crate::features::account::service as account_service;
use crate::features::tasks::models::{
    TaskEventType, TaskItem, TaskStatus, TaskSyncScope, TasksListResponse, TasksQuery,
    TasksRefreshInput, TasksSummary,
};
use crate::features::tasks::parser::{
    build_tasks_summary, map_chaoxing_status, merge_sort_and_build_list, parse_course_list_html,
    parse_course_tokens_html, parse_exam_list_html, parse_recommended_course_list,
    parse_work_detail_due_at, parse_work_list_html, refresh_overdue_statuses, sort_tasks,
    ChaoxingNearOutcome,
};
use crate::shared::storage::AppState;
use crate::shared::time::{now_iso_shanghai, now_shanghai, now_shanghai_ms};
use crate::shared::vault::{find_cookie_value, StoredCookie};
use crate::shared::ApiResponse;
use std::collections::HashMap;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::Arc;
use tokio::sync::Semaphore;

pub const CHAOXING_NEAR_TASKS_URL: &str =
    "https://stat2-ans.chaoxing.com/stat2/learning/plan/recommended-course-list";
pub const CHAOXING_COURSE_LIST_URL: &str =
    "https://mooc2-ans.chaoxing.com/mooc2-ans/visit/courselistdata";
pub const CHAOXING_COURSE_MIDDLE_URL: &str = "https://mooc1.chaoxing.com/visit/stucoursemiddle";
pub const CHAOXING_WORK_LIST_URL: &str = "https://mooc1.chaoxing.com/mooc2/work/list";
pub const CHAOXING_EXAM_LIST_URL: &str = "https://mooc1.chaoxing.com/exam-ans/mooc2/exam/exam-list";
pub const TASKS_CACHE_FILE: &str = "tasks_cache.json";

const FULL_SYNC_CONCURRENCY: usize = 3;

pub async fn get_summary(state: &AppState) -> ApiResponse<TasksSummary> {
    match state.read_json::<TasksListResponse>(TASKS_CACHE_FILE).await {
        Ok(Some(mut cached)) => {
            refresh_overdue_statuses(&mut cached.items, now_shanghai_ms());
            sort_tasks(&mut cached.items);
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
            },
            "尚未同步学习通待办数据",
        ),
        Err(err) => ApiResponse::internal_error(err),
    }
}

pub async fn list_tasks(state: &AppState, query: TasksQuery) -> ApiResponse<TasksListResponse> {
    match state.read_json::<TasksListResponse>(TASKS_CACHE_FILE).await {
        Ok(Some(mut cached)) => {
            refresh_overdue_statuses(&mut cached.items, now_shanghai_ms());
            sort_tasks(&mut cached.items);

            let pending_count = cached
                .items
                .iter()
                .filter(|i| matches!(i.status, TaskStatus::Pending))
                .count() as u32;
            let overdue_count = cached
                .items
                .iter()
                .filter(|i| matches!(i.status, TaskStatus::Overdue))
                .count() as u32;

            let filter = query.filter.as_deref().unwrap_or("all");
            let filtered_items: Vec<TaskItem> = cached
                .items
                .into_iter()
                .filter(|item| match filter {
                    "pending" => matches!(item.status, TaskStatus::Pending),
                    "overdue" => matches!(item.status, TaskStatus::Overdue),
                    "completed" => matches!(item.status, TaskStatus::Completed),
                    _ => true,
                })
                .collect();

            ApiResponse::ok(
                TasksListResponse {
                    sync_scope: cached.sync_scope,
                    items: filtered_items,
                    pending_count: Some(pending_count),
                    overdue_count: Some(overdue_count),
                    cache_generate_time: cached.cache_generate_time,
                    last_synced_at: cached.last_synced_at,
                },
                "已加载本地任务列表",
            )
        }
        Ok(None) => ApiResponse::empty(
            TasksListResponse {
                sync_scope: None,
                items: Vec::new(),
                pending_count: None,
                overdue_count: None,
                cache_generate_time: None,
                last_synced_at: None,
            },
            "尚未同步任务列表",
        ),
        Err(err) => ApiResponse::internal_error(err),
    }
}

/// 校验指定 Cookie 是否为已认证的学习通会话（匿名或过期 Cookie 会返回 code=-1）。
pub async fn probe_chaoxing_cookies(
    state: &AppState,
    cookies: &[StoredCookie],
) -> Result<ChaoxingProbeStatus, String> {
    if cookies.is_empty() {
        return Ok(ChaoxingProbeStatus::Unauthenticated);
    }
    let resp = state
        .http
        .get_text(CHAOXING_NEAR_TASKS_URL, cookies, None)
        .await?;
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
    let mode = input.map(|i| i.mode).unwrap_or(TaskSyncScope::Near);
    let cookies = match state.vault.load_cookies("chaoxing") {
        Ok(c) if !c.is_empty() => c,
        Ok(_) => return ApiResponse::unauthenticated("尚未授权登录学习通，请先在个人中心扫码登录"),
        Err(err) => return ApiResponse::internal_error(err),
    };

    let now_ms = now_shanghai_ms();
    let near_resp = match state
        .http
        .get_text(CHAOXING_NEAR_TASKS_URL, &cookies, None)
        .await
    {
        Ok(r) => r,
        Err(err) => return ApiResponse::internal_error(format!("连接学习通失败：{}", err)),
    };

    if near_resp.status != 200 {
        return ApiResponse::internal_error(format!(
            "学习通聚合接口返回异常状态码 HTTP {}",
            near_resp.status
        ));
    }

    let (cache_generate_time, near_items) = match parse_recommended_course_list(&near_resp.body, now_ms)
    {
        Ok(ChaoxingNearOutcome::SessionExpired) => {
            let _ = account_service::update_chaoxing_status(
                state,
                AccountConnectionStatus::Expired,
                Some("学习通会话已失效（code=-1），请重新扫码登录".to_string()),
            )
            .await;
            return ApiResponse::session_expired("学习通会话已失效，请前往个人中心重新扫码登录");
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

    let (list_response, summary_msg) = match mode {
        TaskSyncScope::Near => {
            let list = merge_sort_and_build_list(
                near_items,
                Vec::new(),
                TaskSyncScope::Near,
                cache_generate_time,
                now_iso_shanghai(),
                now_ms,
            );
            let msg = format!(
                "学习通临近待办已刷新（待完成 {} 项、已逾期 {} 项）",
                list.pending_count.unwrap_or(0),
                list.overdue_count.unwrap_or(0)
            );
            (list, msg)
        }
        TaskSyncScope::Full => {
            let (realtime_items, failed_courses) =
                match run_full_course_sync(state, &cookies, &near_items, Arc::clone(&on_progress))
                    .await
                {
                    Ok(res) => res,
                    Err(err) => return ApiResponse::internal_error(err),
                };

            let list = merge_sort_and_build_list(
                near_items,
                realtime_items,
                TaskSyncScope::Full,
                None,
                now_iso_shanghai(),
                now_shanghai_ms(),
            );

            let msg = if failed_courses > 0 {
                format!(
                    "完整实时同步完成（待完成 {} 项、已逾期 {} 项，另有 {} 门课程拉取失败已跳过）",
                    list.pending_count.unwrap_or(0),
                    list.overdue_count.unwrap_or(0),
                    failed_courses
                )
            } else {
                format!(
                    "完整实时同步完成（待完成 {} 项、已逾期 {} 项，已覆盖全部课程）",
                    list.pending_count.unwrap_or(0),
                    list.overdue_count.unwrap_or(0)
                )
            };
            (list, msg)
        }
    };

    if let Err(err) = state
        .write_json_atomic(TASKS_CACHE_FILE, &list_response)
        .await
    {
        return ApiResponse::internal_error(err);
    }

    ApiResponse::ok(list_response, summary_msg)
}

async fn run_full_course_sync(
    state: &AppState,
    cookies: &[StoredCookie],
    near_items: &[TaskItem],
    on_progress: Arc<dyn Fn(Option<u32>, Option<u32>, String) + Send + Sync>,
) -> Result<(Vec<TaskItem>, usize), String> {
    on_progress(None, None, "正在获取学习通课程列表…".to_string());

    let fid = find_cookie_value(cookies, "fid").unwrap_or("");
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

    let list_resp = state
        .http
        .post_form(CHAOXING_COURSE_LIST_URL, cookies, &form, None)
        .await?;
    if list_resp.status != 200 {
        return Err(format!(
            "获取学习通课程列表失败（HTTP {}）",
            list_resp.status
        ));
    }

    let courses = parse_course_list_html(&list_resp.body);
    let total_courses = courses.len() as u32;
    if total_courses == 0 {
        on_progress(Some(0), Some(0), "当前账号暂无在修课程".to_string());
        return Ok((Vec::new(), 0));
    }

    on_progress(
        Some(0),
        Some(total_courses),
        format!("已发现 {} 门课程，正在同步作业与考试…", total_courses),
    );

    let near_due_index: HashMap<String, String> = near_items
        .iter()
        .filter_map(|item| item.due_at.as_ref().map(|d| (item.id.clone(), d.clone())))
        .collect();

    let semaphore = Arc::new(Semaphore::new(FULL_SYNC_CONCURRENCY));
    let completed_counter = Arc::new(AtomicU32::new(0));
    let http = state.http.clone();
    let cookies_arc = Arc::new(cookies.to_vec());
    let near_index_arc = Arc::new(near_due_index);

    let mut handles = Vec::with_capacity(courses.len());
    for course in courses {
        let permit_sem = Arc::clone(&semaphore);
        let http_clone = http.clone();
        let cookies_clone = Arc::clone(&cookies_arc);
        let near_clone = Arc::clone(&near_index_arc);
        let progress_clone = Arc::clone(&on_progress);
        let counter_clone = Arc::clone(&completed_counter);

        handles.push(tokio::spawn(async move {
            let _permit = permit_sem
                .acquire_owned()
                .await
                .map_err(|e| e.to_string())?;
            let result =
                fetch_single_course_tasks(&http_clone, &cookies_clone, &course, &near_clone).await;
            let done = counter_clone.fetch_add(1, Ordering::SeqCst) + 1;
            let label = course.course_name.trim();
            let msg = if label.is_empty() {
                format!("正在同步课程待办 {} / {}", done, total_courses)
            } else {
                format!("正在同步课程 {} / {}（{}）", done, total_courses, label)
            };
            progress_clone(Some(done), Some(total_courses), msg);
            result
        }));
    }

    let mut all_items = Vec::new();
    let mut failed_courses = 0usize;
    for handle in handles {
        match handle.await {
            Ok(Ok(mut course_items)) => all_items.append(&mut course_items),
            _ => failed_courses += 1,
        }
    }

    Ok((all_items, failed_courses))
}

async fn fetch_single_course_tasks(
    http: &crate::shared::http::HttpClient,
    cookies: &[StoredCookie],
    course: &crate::features::tasks::parser::CourseCardRef,
    near_due_index: &HashMap<String, String>,
) -> Result<Vec<TaskItem>, String> {
    let middle_url = format!(
        "{}?courseid={}&clazzid={}&cpi={}&ismooc2=1&v=2",
        CHAOXING_COURSE_MIDDLE_URL, course.course_id, course.clazz_id, course.cpi
    );
    let detail_resp = http.get_text(&middle_url, cookies, None).await?;
    if detail_resp.status != 200 {
        return Err(format!("课程详情页返回 HTTP {}", detail_resp.status));
    }

    let tokens = parse_course_tokens_html(&detail_resp.body)
        .ok_or_else(|| "未能解析课程隐藏令牌字段".to_string())?;

    let mut collected = Vec::new();
    let now_ms = now_shanghai_ms();
    let now_dt = now_shanghai();

    // 1. 拉取单门课作业列表（注意 courseId / classId 大小写）
    if !tokens.work_enc.is_empty() {
        let work_url = format!(
            "{}?courseId={}&classId={}&cpi={}&ut=s&t={}&stuenc={}&enc={}",
            CHAOXING_WORK_LIST_URL,
            course.course_id,
            course.clazz_id,
            course.cpi,
            tokens.t,
            tokens.enc,
            tokens.work_enc
        );
        if let Ok(work_resp) = http
            .get_text(&work_url, cookies, Some(&detail_resp.final_url))
            .await
        {
            if work_resp.status == 200 {
                let rows = parse_work_list_html(&work_resp.body);
                for row in rows {
                    let task_id = format!("work-{}", row.work_id);
                    let mut due_at = near_due_index.get(&task_id).cloned();

                    // 按文档 §7.3：仅对“未交且缺少精确截止时间”的作业按需请求详情页
                    let is_unsubmitted = row.raw_status.contains("未交")
                        || row.raw_status.contains("未提交")
                        || row.raw_status.contains("待做");
                    if is_unsubmitted && due_at.is_none() {
                        if let Some(ref detail_link) = row.detail_url {
                            if let Ok(task_page) =
                                http.get_text(detail_link, cookies, Some(&work_url)).await
                            {
                                if task_page.status == 200 {
                                    due_at = parse_work_detail_due_at(&task_page.body, now_dt);
                                }
                            }
                        }
                    }

                    let status = map_chaoxing_status(&row.raw_status, due_at.as_deref(), now_ms);
                    collected.push(TaskItem {
                        id: task_id,
                        event_type: TaskEventType::Work,
                        title: row.title,
                        course_name: Some(course.course_name.clone()),
                        source_provider: "chaoxing".to_string(),
                        due_at,
                        time_range: None,
                        question_num: None,
                        action_url: row.detail_url,
                        status,
                    });
                }
            }
        }
    }

    // 2. 拉取单门课考试列表（注意全小写 courseid / clazzid）
    if !tokens.exam_enc.is_empty() {
        let exam_url = format!(
            "{}?courseid={}&clazzid={}&cpi={}&ut=s&t={}&userId={}&enc2={}&stuenc={}&enc={}&openc={}",
            CHAOXING_EXAM_LIST_URL,
            course.course_id,
            course.clazz_id,
            course.cpi,
            tokens.t,
            tokens.user_id,
            tokens.enc2,
            tokens.enc,
            tokens.exam_enc,
            tokens.openc
        );
        if let Ok(exam_resp) = http
            .get_text(&exam_url, cookies, Some(&detail_resp.final_url))
            .await
        {
            if exam_resp.status == 200 {
                let mut exams = parse_exam_list_html(&exam_resp.body, &course.course_name, now_ms);
                collected.append(&mut exams);
            }
        }
    }

    Ok(collected)
}

pub async fn clear_cache(state: &AppState) -> Result<(), String> {
    state.remove_data_file(TASKS_CACHE_FILE).await
}
