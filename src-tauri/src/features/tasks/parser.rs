use crate::features::tasks::models::{
    IgnoredCourseRule, IgnoredTaskRule, TaskEventType, TaskIgnoreRules, TaskItem, TaskStatus,
    TaskSyncScope, TasksListResponse, TasksSummary,
};
use crate::shared::time::{
    parse_iso_to_ms, parse_shanghai_md_hm_pair_end_to_iso, parse_shanghai_md_hm_to_iso,
    parse_shanghai_ymd_hms_to_iso, unix_ms_to_iso_shanghai,
};
use chrono::{DateTime, FixedOffset};
use regex::Regex;
use scraper::{ElementRef, Html, Selector};
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::sync::OnceLock;
use url::Url;

const MOOC1_ORIGIN: &str = "https://mooc1.chaoxing.com";

#[derive(Debug, Clone)]
pub enum ChaoxingNearOutcome {
    Ok {
        cache_generate_time: Option<String>,
        items: Vec<TaskItem>,
    },
    SessionExpired,
}

#[derive(Debug, Clone)]
pub struct CourseCardRef {
    pub course_id: String,
    pub clazz_id: String,
    pub cpi: String,
    pub course_name: String,
}

#[derive(Debug, Clone)]
pub struct CourseDetailTokens {
    pub enc: String,
    pub work_enc: String,
    pub exam_enc: String,
    pub enc2: String,
    pub openc: String,
    pub user_id: String,
    pub t: String,
}

#[derive(Debug, Clone)]
pub struct ParsedWorkRow {
    pub work_id: String,
    pub title: String,
    pub raw_status: String,
    pub detail_url: Option<String>,
    /// 列表页 `.time` 文本（如 `剩余8小时13分钟`），仅供无 `due_at` 时展示参考，不参与逾期判断
    pub remain_hint: Option<String>,
}

/// 判断学习通页面响应是否已跳转到登录页或返回登录表单 HTML（v1.1 §1.2-6 / §7.2）。
/// 防止跟随 302 后拿到 HTTP 200 登录页并因登录页自带 `#enc` 误判令牌成功。
pub fn is_chaoxing_login_response(final_url: &str, body: &str) -> bool {
    if is_chaoxing_login_url(final_url) {
        return true;
    }
    is_chaoxing_login_html(body)
}

pub fn is_chaoxing_login_url(url_str: &str) -> bool {
    let Ok(parsed) = Url::parse(url_str.trim()) else {
        return url_str
            .to_ascii_lowercase()
            .contains("passport2.chaoxing.com");
    };
    let Some(host) = parsed.host_str().map(|h| h.to_ascii_lowercase()) else {
        return false;
    };
    if host == "passport2.chaoxing.com" || host.ends_with(".passport2.chaoxing.com") {
        return true;
    }
    if host == "chaoxing.com" || host.ends_with(".chaoxing.com") {
        let path = parsed.path().to_ascii_lowercase();
        if path == "/login" || path.starts_with("/login/") || path.ends_with("/login") {
            return true;
        }
    }
    false
}

pub fn is_chaoxing_login_html(body: &str) -> bool {
    let trimmed = body.trim();
    if trimmed.is_empty() || !trimmed.contains('<') {
        return false;
    }

    // 业务页特征排除：页面已含课程/作业/考试有效业务标记时，直接判为正常业务页
    if trimmed.contains("goTask(") || trimmed.contains("goTest(") {
        return false;
    }

    let doc = Html::parse_document(trimmed);

    for biz_sel in [
        "#workEnc",
        "#examEnc",
        "input[name=\"workEnc\"]",
        "input[name=\"examEnc\"]",
        ".infoHead",
        "div.course",
    ] {
        if let Ok(sel) = Selector::parse(biz_sel) {
            if doc.select(&sel).next().is_some() {
                return false;
            }
        }
    }

    // 强证据 1：<title> 明确为登录页
    if let Ok(sel_title) = Selector::parse("title") {
        if let Some(title_el) = doc.select(&sel_title).next() {
            let title_text = title_el.text().collect::<String>();
            if title_text.contains("用户登录")
                || title_text.contains("超星登录")
                || title_text.contains("账号登录")
            {
                return true;
            }
        }
    }

    // 强证据 2：存在真实登录 <form>（id/action 命中登录端点，或同一 form 内同时含账号与密码字段）
    if let Ok(sel_form) = Selector::parse("form") {
        let sel_account =
            Selector::parse("input#phone, input#uname, input[name=\"uname\"]").ok();
        let sel_password =
            Selector::parse("input#pwd, input#password, input[name=\"password\"]").ok();

        for form in doc.select(&sel_form) {
            if let Some(id) = form.value().attr("id") {
                if id.eq_ignore_ascii_case("loginForm") {
                    return true;
                }
            }
            if let Some(action) = form.value().attr("action") {
                let action_lower = action.to_ascii_lowercase();
                if action_lower.contains("fanyalogin")
                    || action_lower.contains("passport2.chaoxing.com/login")
                    || action_lower == "/login"
                {
                    return true;
                }
            }
            let has_account = sel_account
                .as_ref()
                .map(|s| form.select(s).next().is_some())
                .unwrap_or(false);
            let has_password = sel_password
                .as_ref()
                .map(|s| form.select(s).next().is_some())
                .unwrap_or(false);
            if has_account && has_password {
                return true;
            }
        }
    }

    false
}

/// 判断学习通是否返回 9010 风控或频率限制响应（v1.1 §7.3）。
pub fn is_chaoxing_rate_limited(status: u16, body: &str) -> bool {
    if status == 429 {
        return true;
    }
    let trimmed = body.trim();
    if trimmed.is_empty() {
        return false;
    }
    let compact: String = trimmed.chars().filter(|c| !c.is_whitespace()).collect();
    if compact.contains("\"code\":9010")
        || compact.contains("\"code\":\"9010\"")
        || compact.contains("访问过于频繁")
        || compact.contains("请求过于频繁")
    {
        return true;
    }
    // 仅在短响应页面中结合关键词识别 9010，避免正常长课程页中数字误报
    if trimmed.len() <= 8192
        && trimmed.contains("9010")
        && (trimmed.contains("频繁")
            || trimmed.contains("风控")
            || trimmed.contains("限制")
            || trimmed.contains("验证"))
    {
        return true;
    }
    false
}

/// 解析学习通聚合主接口 `GET stat2-ans.chaoxing.com/stat2/learning/plan/recommended-course-list`。
/// 自动剥离未登录响应常见的前导 `@` 字符，并对 `allNearTasks`、`courseList[].nearTaskList`
/// 与 `otherCourseList[].nearTaskList` 取并集去重（v1.1 §12.3-7），同时尽量补全 `courseId` 并对齐 `workId`。
pub fn parse_recommended_course_list(
    raw: &str,
    now_ms: i64,
) -> Result<ChaoxingNearOutcome, String> {
    let cleaned = raw.trim().trim_start_matches('@').trim();
    if cleaned.starts_with('<') || is_chaoxing_login_html(cleaned) {
        return Ok(ChaoxingNearOutcome::SessionExpired);
    }

    let root: Value = serde_json::from_str(cleaned)
        .map_err(|e| format!("解析学习通聚合接口 JSON 失败：{}", e))?;

    let code = root.get("code").and_then(Value::as_i64).unwrap_or(-1);
    let msg = root.get("msg").and_then(Value::as_str).unwrap_or("");
    if code == -1 || msg.contains("未登录") {
        return Ok(ChaoxingNearOutcome::SessionExpired);
    }

    let data = root.get("data").unwrap_or(&Value::Null);
    let cache_generate_time = data.get("cacheGenerateTime").and_then(val_str);

    let mut course_pairs: Vec<(Option<String>, Option<String>)> = Vec::new();
    for list_key in ["courseList", "otherCourseList"] {
        if let Some(courses) = data.get(list_key).and_then(Value::as_array) {
            for course in courses {
                let c_name = course
                    .get("courseName")
                    .and_then(val_str)
                    .map(|s| collapse_whitespace(&s))
                    .filter(|s| !s.is_empty());
                let c_id = course
                    .get("courseId")
                    .and_then(val_str)
                    .or_else(|| course.get("courseid").and_then(val_str));
                if c_id.is_some() && c_name.is_some() {
                    course_pairs.push((c_id, c_name));
                }
            }
        }
    }
    let near_course_map = build_unique_course_name_map(
        course_pairs
            .iter()
            .map(|(cid, name)| (cid.as_deref(), name.as_deref())),
    );

    // 同一条目可能同时出现在总表和课程表，只有其中一份携带官方链接。
    let mut entries = Vec::new();
    let mut aliases = HashMap::<String, Option<String>>::new();
    let mut collect = |item: TaskItem| {
        let canonical = canonical_task_id(&item);
        if let Some(id) = &canonical {
            aliases
                .entry(item.id.clone())
                .and_modify(|existing| {
                    if existing.as_ref() != Some(id) {
                        *existing = None;
                    }
                })
                .or_insert_with(|| Some(id.clone()));
        }
        entries.push((item, canonical));
    };

    if let Some(arr) = data.get("allNearTasks").and_then(Value::as_array) {
        for raw_item in arr {
            if let Some(item) = parse_near_task_value(raw_item, None, None, now_ms) {
                collect(item);
            }
        }
    }

    for list_key in ["courseList", "otherCourseList"] {
        if let Some(courses) = data.get(list_key).and_then(Value::as_array) {
            for course in courses {
                let fallback_course_name = course
                    .get("courseName")
                    .and_then(val_str)
                    .map(|s| collapse_whitespace(&s))
                    .filter(|s| !s.is_empty());
                let fallback_course_id = course
                    .get("courseId")
                    .and_then(val_str)
                    .or_else(|| course.get("courseid").and_then(val_str));
                if let Some(near_list) = course.get("nearTaskList").and_then(Value::as_array) {
                    for raw_item in near_list {
                        if let Some(item) = parse_near_task_value(
                            raw_item,
                            fallback_course_name.as_deref(),
                            fallback_course_id.as_deref(),
                            now_ms,
                        ) {
                            collect(item);
                        }
                    }
                }
            }
        }
    }

    let mut items = Vec::with_capacity(entries.len());
    let mut by_id = HashMap::new();
    for (mut item, canonical) in entries {
        if let Some(id) = canonical.or_else(|| aliases.get(&item.id).cloned().flatten()) {
            item.id = id;
        }
        insert_by_id(&mut items, &mut by_id, item);
    }
    backfill_missing_course_ids(&mut items, Some(&near_course_map));

    Ok(ChaoxingNearOutcome::Ok {
        cache_generate_time,
        items,
    })
}

fn parse_near_task_value(
    raw_item: &Value,
    fallback_course_name: Option<&str>,
    fallback_course_id: Option<&str>,
    now_ms: i64,
) -> Option<TaskItem> {
    let raw_id = raw_item.get("id").and_then(val_str)?;
    let event_type_str = raw_item
        .get("eventType")
        .and_then(val_str)
        .unwrap_or_else(|| "other".to_string());
    let event_type = match event_type_str.as_str() {
        "work" => TaskEventType::Work,
        "exam" => TaskEventType::Exam,
        _ => TaskEventType::Other,
    };
    let title = raw_item
        .get("name")
        .and_then(val_str)
        .map(|s| collapse_whitespace(&s))
        .filter(|s| !s.is_empty())?;
    let end_time_ms = raw_item.get("endTime").and_then(Value::as_i64);
    let due_at = end_time_ms.and_then(unix_ms_to_iso_shanghai);

    // 严禁使用 remainTimeStr 做逻辑判断，完全以绝对时间戳 endTime 为准
    let status = match end_time_ms {
        Some(ms) if ms <= now_ms => TaskStatus::Overdue,
        _ => TaskStatus::Pending,
    };

    let question_num = raw_item
        .get("questionNum")
        .and_then(Value::as_u64)
        .and_then(|n| u32::try_from(n).ok());

    let action_url = raw_item.get("url").and_then(val_str);

    let course_name = raw_item
        .get("courseName")
        .and_then(val_str)
        .or_else(|| fallback_course_name.map(ToOwned::to_owned))
        .map(|s| collapse_whitespace(&s))
        .filter(|s| !s.is_empty());
    let course_id = raw_item
        .get("courseId")
        .and_then(val_str)
        .or_else(|| raw_item.get("courseid").and_then(val_str))
        .or_else(|| fallback_course_id.map(ToOwned::to_owned))
        .or_else(|| action_url.as_deref().and_then(extract_course_id_from_url));

    Some(TaskItem {
        id: format!("{event_type_str}-{raw_id}"),
        event_type,
        title,
        course_name,
        course_id,
        source_provider: "chaoxing".to_string(),
        due_at,
        time_range: raw_item.get("timeRange").and_then(val_str),
        remain_hint: None,
        question_num,
        action_url,
        status,
        ignored: false,
        ignored_by_course: false,
    })
}

// 同一来源只按明确 ID 合并，重复的标题和截止时间不能证明两条作业相同。
fn insert_by_id(items: &mut Vec<TaskItem>, by_id: &mut HashMap<String, usize>, incoming: TaskItem) {
    if let Some(&idx) = by_id.get(&incoming.id) {
        let existing = &mut items[idx];
        if incoming.status == TaskStatus::Completed && existing.status != TaskStatus::Completed {
            let old = std::mem::replace(existing, incoming);
            enrich_primary_from_secondary(existing, &old);
        } else {
            enrich_primary_from_secondary(existing, &incoming);
        }
    } else {
        by_id.insert(incoming.id.clone(), items.len());
        items.push(incoming);
    }
}

/// 解析 `POST mooc2-ans.chaoxing.com/mooc2-ans/visit/courselistdata` 返回的课程卡片 HTML 片段。
pub fn parse_course_list_html(html: &str) -> Vec<CourseCardRef> {
    let doc = Html::parse_fragment(html);
    let sel_card = match Selector::parse("div.course") {
        Ok(s) => s,
        Err(_) => return Vec::new(),
    };
    let sel_cid = Selector::parse("input.courseId").ok();
    let sel_clid = Selector::parse("input.clazzId").ok();
    let sel_cpi = Selector::parse("input.curPersonId").ok();
    let sel_name = Selector::parse(".course-name").ok();

    let mut result = Vec::new();
    let mut seen_keys = std::collections::HashSet::new();
    for card in doc.select(&sel_card) {
        let course_id = sel_cid
            .as_ref()
            .and_then(|s| card.select(s).next())
            .and_then(|el| el.value().attr("value"))
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let clazz_id = sel_clid
            .as_ref()
            .and_then(|s| card.select(s).next())
            .and_then(|el| el.value().attr("value"))
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let cpi = sel_cpi
            .as_ref()
            .and_then(|s| card.select(s).next())
            .and_then(|el| el.value().attr("value"))
            .map(str::trim)
            .filter(|s| !s.is_empty());

        let (Some(course_id), Some(clazz_id), Some(cpi)) = (course_id, clazz_id, cpi) else {
            continue;
        };

        let dedup_key = (
            course_id.to_string(),
            clazz_id.to_string(),
            cpi.to_string(),
        );
        if !seen_keys.insert(dedup_key) {
            continue;
        }

        let course_name = sel_name
            .as_ref()
            .and_then(|s| card.select(s).next())
            .map(|el| {
                el.value()
                    .attr("title")
                    .map(collapse_whitespace)
                    .filter(|t| !t.is_empty())
                    .unwrap_or_else(|| collapse_whitespace(&el.text().collect::<String>()))
            })
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| format!("课程 {}", course_id));

        result.push(CourseCardRef {
            course_id: course_id.to_string(),
            clazz_id: clazz_id.to_string(),
            cpi: cpi.to_string(),
            course_name,
        });
    }

    result
}

/// 解析课程详情页（`stucoursemiddle` 302 目标页）的隐藏令牌字段。
/// 纵深防御（v1.1 §12.2 P1-1 / §12.3-3）：
/// 1. 自动拒绝登录页 HTML（登录页也含 `#enc`，禁止误判成功）；
/// 2. 同时支持 `#id` 与 `input[name="..."]` 双选择器；
/// 3. 禁止仅凭孤立的 `#enc` 判定有效，要求存在 `workEnc`/`examEnc` 或课程上下文标识。
pub fn parse_course_tokens_html(html: &str) -> Option<CourseDetailTokens> {
    if is_chaoxing_login_html(html) {
        return None;
    }

    let doc = Html::parse_document(html);
    let read_input = |key: &str| -> String {
        let by_id = Selector::parse(&format!("#{}", key))
            .ok()
            .and_then(|sel| doc.select(&sel).next())
            .and_then(|el| el.value().attr("value"))
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned);
        if let Some(val) = by_id {
            return val;
        }
        Selector::parse(&format!("input[name=\"{}\"]", key))
            .ok()
            .and_then(|sel| doc.select(&sel).next())
            .and_then(|el| el.value().attr("value"))
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned)
            .unwrap_or_default()
    };

    let enc = read_input("enc");
    let work_enc = read_input("workEnc");
    let exam_enc = read_input("examEnc");
    let course_id = read_input("courseid");
    let clazz_id = read_input("clazzid");

    let has_task_enc = !work_enc.is_empty() || !exam_enc.is_empty();
    let has_course_context = !course_id.is_empty() || !clazz_id.is_empty();
    if !has_task_enc && !(has_course_context && !enc.is_empty()) {
        return None;
    }

    Some(CourseDetailTokens {
        enc,
        work_enc,
        exam_enc,
        enc2: read_input("enc2"),
        openc: read_input("openc"),
        user_id: read_input("userId"),
        t: read_input("t"),
    })
}

/// 解析单门课程作业列表页 `mooc1.chaoxing.com/mooc2/work/list`（兼容无 course_id 调用）。
pub fn parse_work_list_html(html: &str) -> Vec<ParsedWorkRow> {
    parse_work_list_html_for_course(html, None)
}

/// 解析单门课程作业列表页（v1.1 §5.3.1 / §12.1 P0-1 / §12.3-5）：
/// - 优先读取 `li[aria-label]` 状态，`.status` 仅作旧版兜底；
/// - 严格筛选包含 `work/task` 的 `data` 属性并补全相对路径，过滤 `data="0/1/2"` 等干扰值；
/// - 提取 `.time` 纯展示文本；
/// - 无 workId 时使用课程和标题，详情解析后再补教学班和截止时间。
pub fn parse_work_list_html_for_course(
    html: &str,
    course_id: Option<&str>,
) -> Vec<ParsedWorkRow> {
    let doc = Html::parse_document(html);
    let sel_row = match Selector::parse("li[onclick*=\"goTask\"]") {
        Ok(s) => s,
        Err(_) => return Vec::new(),
    };
    let sel_title = Selector::parse(".overHidden2").ok();
    let sel_status = Selector::parse(".status").ok();
    let sel_time = Selector::parse(".time").ok();
    let sel_aria_child = Selector::parse("[aria-label]").ok();
    let sel_data_child = Selector::parse("[data*=\"work/task\"]").ok();
    let sel_link_child = Selector::parse("a[href*=\"work/task\"]").ok();

    let mut rows = Vec::new();
    for li in doc.select(&sel_row) {
        let title = sel_title
            .as_ref()
            .and_then(|s| li.select(s).next())
            .map(|el| collapse_whitespace(&el.text().collect::<String>()))
            .filter(|s| !s.is_empty());
        let Some(title) = title else { continue };

        let raw_status = extract_work_raw_status(
            &li,
            sel_aria_child.as_ref(),
            sel_status.as_ref(),
        );

        let detail_url = extract_work_detail_url(
            &li,
            sel_data_child.as_ref(),
            sel_link_child.as_ref(),
        );

        let remain_hint = sel_time
            .as_ref()
            .and_then(|s| li.select(s).next())
            .map(|el| el.text().collect::<String>().trim().to_string())
            .filter(|s| !s.is_empty());

        let work_id = detail_url
            .as_deref()
            .and_then(extract_work_id_from_url)
            .unwrap_or_else(|| {
                use sha2::{Digest, Sha256};
                let key = format!(
                    "{}\0{}",
                    course_id.unwrap_or_default(),
                    normalize_match_text(&title)
                );
                let digest = Sha256::digest(key.as_bytes());
                let mut id = String::from("local-");
                for byte in digest {
                    id.push_str(&format!("{byte:02x}"));
                }
                id
            });

        rows.push(ParsedWorkRow {
            work_id,
            title,
            raw_status,
            detail_url,
            remain_hint,
        });
    }
    rows
}

fn contains_known_work_status_keyword(text: &str) -> bool {
    const KEYWORDS: &[&str] = &[
        "未交",
        "未提交",
        "待做",
        "已完成",
        "待批阅",
        "已提交",
        "已交",
        "已批阅",
        "已结束",
        "已过期",
    ];
    KEYWORDS.iter().any(|kw| text.contains(kw))
}

fn extract_work_raw_status(
    li: &ElementRef<'_>,
    sel_aria_child: Option<&Selector>,
    sel_status: Option<&Selector>,
) -> String {
    let li_aria = li
        .value()
        .attr("aria-label")
        .map(str::trim)
        .filter(|s| !s.is_empty());

    // 1. 第一优先：li[aria-label] 本身包含已知状态词（2026-12-08 实测）
    if let Some(aria) = li_aria {
        if contains_known_work_status_keyword(aria) {
            return aria.to_string();
        }
    }

    // 2. 次优：li 内部带 aria-label 的子元素包含状态词
    if let Some(sel) = sel_aria_child {
        for child in li.select(sel) {
            if let Some(val) = child
                .value()
                .attr("aria-label")
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                if contains_known_work_status_keyword(val) {
                    return val.to_string();
                }
            }
        }
    }

    // 3. 旧版页面兜底：.status 元素文本
    if let Some(sel) = sel_status {
        if let Some(status_text) = li
            .select(sel)
            .next()
            .map(|el| el.text().collect::<String>().trim().to_string())
            .filter(|s| !s.is_empty())
        {
            return status_text;
        }
    }

    // 4. 保留 li[aria-label] 原始值（避免丢失新状态词）
    li_aria.unwrap_or_default().to_string()
}

fn extract_work_detail_url(
    li: &ElementRef<'_>,
    sel_data_child: Option<&Selector>,
    sel_link_child: Option<&Selector>,
) -> Option<String> {
    if let Some(raw) = li
        .value()
        .attr("data")
        .map(str::trim)
        .filter(|s| s.contains("work/task"))
    {
        return normalize_chaoxing_mooc1_url(raw);
    }
    if let Some(sel) = sel_data_child {
        if let Some(raw) = li
            .select(sel)
            .next()
            .and_then(|el| el.value().attr("data"))
            .map(str::trim)
            .filter(|s| s.contains("work/task"))
        {
            return normalize_chaoxing_mooc1_url(raw);
        }
    }
    if let Some(sel) = sel_link_child {
        if let Some(raw) = li
            .select(sel)
            .next()
            .and_then(|el| el.value().attr("href"))
            .map(str::trim)
            .filter(|s| s.contains("work/task"))
        {
            return normalize_chaoxing_mooc1_url(raw);
        }
    }
    None
}

fn normalize_chaoxing_mooc1_url(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    if trimmed.starts_with("https://") || trimmed.starts_with("http://") {
        return Some(trimmed.to_string());
    }
    if trimmed.starts_with("//") {
        return Some(format!("https:{}", trimmed));
    }
    if trimmed.starts_with('/') {
        return Some(format!("{}{}", MOOC1_ORIGIN, trimmed));
    }
    None
}

/// 检测单门课作业列表 HTML 是否存在下一页（v1.1 §12.3-8 分页兜底；无分页标记返回 None）。
pub fn parse_work_list_next_page(html: &str, current_page: u32) -> Option<u32> {
    let next_page = current_page.saturating_add(1);
    let doc = Html::parse_document(html);

    for sel_str in [
        "input#totalPage",
        "input[name=\"totalPage\"]",
        "input#pageCount",
        "input[name=\"pageCount\"]",
    ] {
        if let Ok(sel) = Selector::parse(sel_str) {
            if let Some(total) = doc
                .select(&sel)
                .next()
                .and_then(|el| el.value().attr("value"))
                .and_then(|v| v.trim().parse::<u32>().ok())
            {
                return if next_page <= total {
                    Some(next_page)
                } else {
                    None
                };
            }
        }
    }

    let marker = format!("pageNum={}", next_page);
    if html.contains(&marker) {
        return Some(next_page);
    }
    None
}

pub fn extract_query_param_ci(raw_url: &str, target_key: &str) -> Option<String> {
    let parsed = Url::parse(raw_url.trim()).ok()?;
    parsed
        .query_pairs()
        .find(|(k, _)| k.eq_ignore_ascii_case(target_key))
        .map(|(_, v)| v.trim().to_string())
        .filter(|s| !s.is_empty())
}

pub fn extract_work_id_from_url(raw_url: &str) -> Option<String> {
    extract_query_param_ci(raw_url, "workId")
}

pub fn extract_course_id_from_url(raw_url: &str) -> Option<String> {
    extract_query_param_ci(raw_url, "courseId")
}

pub fn extract_exam_id_from_url(raw_url: &str) -> Option<String> {
    extract_query_param_ci(raw_url, "examId")
        .or_else(|| extract_query_param_ci(raw_url, "testPaperId"))
}

/// 解析单门作业详情页截止时间（v1.1 §5.4.1 / §12.1 P0-2 多级兜底）：
/// 1. 旧结构 `.infoHead p` 含「作答时间」的 `<em>` 起止对（精准跨年）；
/// 2. `.infoHead` 全文本匹配「作答时间/截止时间/结束时间/提交时间」（不限 `p` / `em`）；
/// 3. 主文档文本匹配显式带冒号的「截止时间/作答时间/结束时间/提交时间」；
/// 4. 全部失败返回 `None`，绝不伪造未来时间。
pub fn parse_work_detail_due_at(
    html: &str,
    now_shanghai: DateTime<FixedOffset>,
) -> Option<String> {
    if is_chaoxing_login_html(html) {
        return None;
    }

    let doc = Html::parse_document(html);

    // 策略 1：保留旧路径 `.infoHead p` + `<em>`，但升级为带开始时间的精确跨年推算
    if let (Ok(sel_p), Ok(sel_em)) = (Selector::parse(".infoHead p"), Selector::parse("em")) {
        for p in doc.select(&sel_p) {
            let full_text: String = p.text().collect();
            if !full_text.contains("作答时间")
                && !full_text.contains("截止时间")
                && !full_text.contains("结束时间")
            {
                continue;
            }
            let ems: Vec<String> = p
                .select(&sel_em)
                .map(|em| em.text().collect::<String>().trim().to_string())
                .filter(|s| !s.is_empty())
                .collect();
            if ems.len() >= 2 {
                if let Some(iso) =
                    parse_shanghai_md_hm_pair_end_to_iso(Some(&ems[0]), &ems[1], now_shanghai)
                {
                    return Some(iso);
                }
            } else if let Some(only) = ems.first() {
                if let Some(iso) = parse_shanghai_md_hm_to_iso(only, now_shanghai) {
                    return Some(iso);
                }
            }
        }
    }

    // 策略 2：扫描 `.infoHead` 全文本（不限定 p 与 em 标签）
    if let Ok(sel_head) = Selector::parse(".infoHead") {
        for head in doc.select(&sel_head) {
            let text: String = head.text().collect();
            if let Some(iso) = extract_deadline_from_labeled_text(&text, now_shanghai, false) {
                return Some(iso);
            }
        }
    }

    // 策略 3：受限全文兜底（要求显式关键词 + 冒号，避免误扫题目正文中的普通日期）
    let body_text: String = doc.root_element().text().collect();
    extract_deadline_from_labeled_text(&body_text, now_shanghai, true)
}

fn extract_deadline_from_labeled_text(
    raw_text: &str,
    now_shanghai: DateTime<FixedOffset>,
    require_colon: bool,
) -> Option<String> {
    static RE_PAIR_FLEX: OnceLock<Regex> = OnceLock::new();
    static RE_SINGLE_FLEX: OnceLock<Regex> = OnceLock::new();
    static RE_PAIR_STRICT: OnceLock<Regex> = OnceLock::new();
    static RE_SINGLE_STRICT: OnceLock<Regex> = OnceLock::new();

    const DT_PAT: &str = r"((?:\d{4}[-/])?\d{1,2}[-/]\d{1,2}\s+\d{1,2}:\d{2}(?::\d{2})?)";

    let pair_re = if require_colon {
        RE_PAIR_STRICT.get_or_init(|| {
            Regex::new(&format!(
                r"(?:作答时间|截止时间|结束时间|提交时间|作答截止)\s*[:：]\s*{}\s*(?:至|~|～|—|-|到)\s*{}",
                DT_PAT, DT_PAT
            ))
            .expect("valid strict pair deadline regex")
        })
    } else {
        RE_PAIR_FLEX.get_or_init(|| {
            Regex::new(&format!(
                r"(?:作答时间|截止时间|结束时间|提交时间|作答截止)\s*[:：]?\s*{}\s*(?:至|~|～|—|-|到)\s*{}",
                DT_PAT, DT_PAT
            ))
            .expect("valid flex pair deadline regex")
        })
    };

    if let Some(caps) = pair_re.captures(raw_text) {
        let start_str = caps.get(1).map(|m| m.as_str());
        if let Some(end_str) = caps.get(2).map(|m| m.as_str()) {
            if let Some(iso) =
                parse_shanghai_md_hm_pair_end_to_iso(start_str, end_str, now_shanghai)
            {
                return Some(iso);
            }
        }
    }

    let single_re = if require_colon {
        RE_SINGLE_STRICT.get_or_init(|| {
            Regex::new(&format!(
                r"(?:作答时间|截止时间|结束时间|提交时间|作答截止)\s*[:：]\s*{}",
                DT_PAT
            ))
            .expect("valid strict single deadline regex")
        })
    } else {
        RE_SINGLE_FLEX.get_or_init(|| {
            Regex::new(&format!(
                r"(?:作答时间|截止时间|结束时间|提交时间|作答截止)\s*[:：]?\s*{}",
                DT_PAT
            ))
            .expect("valid flex single deadline regex")
        })
    };

    if let Some(caps) = single_re.captures(raw_text) {
        if let Some(end_str) = caps.get(1).map(|m| m.as_str()) {
            if let Some(iso) = parse_shanghai_md_hm_to_iso(end_str, now_shanghai) {
                return Some(iso);
            }
        }
    }

    None
}

/// 解析考试列表页 `mooc1.chaoxing.com/exam-ans/mooc2/exam/exam-list`（兼容无 course_id 调用）。
pub fn parse_exam_list_html(html: &str, course_name: &str, now_ms: i64) -> Vec<TaskItem> {
    parse_exam_list_html_for_course(html, None, course_name, now_ms)
}

/// 解析考试列表页（按文档 §5.5：权威截止时间来自 `div[onclick^="goTest"]` 第 4 参数）。
pub fn parse_exam_list_html_for_course(
    html: &str,
    course_id: Option<&str>,
    course_name: &str,
    now_ms: i64,
) -> Vec<TaskItem> {
    static RE_GO_TEST: OnceLock<Regex> = OnceLock::new();
    let re = RE_GO_TEST.get_or_init(|| {
        Regex::new(
            r#"goTest\(\s*['"]?[^'",)]*['"]?\s*,\s*['"]?(\d+)['"]?\s*,\s*[^,]+\s*,\s*['"]([^'"]+)['"]"#,
        )
        .expect("valid goTest regex")
    });

    let doc = Html::parse_document(html);
    let sel_item = match Selector::parse("div[onclick^=\"goTest\"]") {
        Ok(s) => s,
        Err(_) => return Vec::new(),
    };
    let sel_title = Selector::parse(".overHidden2").ok();
    let sel_status = Selector::parse(".status").ok();

    let fallback_id_prefix = course_id
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|cid| format!("c{}-", cid))
        .unwrap_or_default();

    let mut items = Vec::new();
    for (idx, node) in doc.select(&sel_item).enumerate() {
        let onclick = node.value().attr("onclick").unwrap_or("");
        let (exam_id, due_at) = match re.captures(onclick) {
            Some(caps) => {
                let id = caps
                    .get(1)
                    .map(|m| m.as_str().to_string())
                    .unwrap_or_else(|| format!("{}row-{}", fallback_id_prefix, idx));
                let due = caps
                    .get(2)
                    .and_then(|m| parse_shanghai_ymd_hms_to_iso(m.as_str()));
                (id, due)
            }
            None => (format!("{}row-{}", fallback_id_prefix, idx), None),
        };

        let title = sel_title
            .as_ref()
            .and_then(|s| node.select(s).next())
            .map(|el| collapse_whitespace(&el.text().collect::<String>()))
            .filter(|s| !s.is_empty());
        let Some(title) = title else { continue };

        let raw_status = sel_status
            .as_ref()
            .and_then(|s| node.select(s).next())
            .map(|el| el.text().collect::<String>().trim().to_string())
            .unwrap_or_default();

        let status = map_chaoxing_status(&raw_status, due_at.as_deref(), now_ms);

        items.push(TaskItem {
            id: format!("exam-{}", exam_id),
            event_type: TaskEventType::Exam,
            title,
            course_name: Some(course_name.to_string()),
            course_id: course_id.map(ToOwned::to_owned),
            source_provider: "chaoxing".to_string(),
            due_at,
            time_range: None,
            remain_hint: None,
            question_num: None,
            action_url: None,
            status,
            ignored: false,
            ignored_by_course: false,
        });
    }

    items
}

/// 按学习通接口参考 v1.1 §6.2 映射原始中文状态，并结合绝对截止时间判定逾期。
pub fn map_chaoxing_status(raw_status: &str, due_at_iso: Option<&str>, now_ms: i64) -> TaskStatus {
    let trimmed = raw_status.trim();
    if trimmed.contains("已完成")
        || trimmed.contains("待批阅")
        || trimmed.contains("已提交")
        || trimmed.contains("已交")
        || trimmed.contains("已批阅")
    {
        return TaskStatus::Completed;
    }
    if let Some(due_ms) = due_at_iso.and_then(parse_iso_to_ms) {
        if due_ms <= now_ms || trimmed.contains("已结束") {
            return TaskStatus::Overdue;
        }
    }
    TaskStatus::Pending
}

/// 对缓存中的任务按当前时间实时重算 Pending -> Overdue，防止跨过截止点后显示失真。
pub fn refresh_overdue_statuses(items: &mut [TaskItem], now_ms: i64) {
    for item in items.iter_mut() {
        if matches!(item.status, TaskStatus::Pending) {
            if let Some(due_ms) = item.due_at.as_deref().and_then(parse_iso_to_ms) {
                if due_ms <= now_ms {
                    item.status = TaskStatus::Overdue;
                }
            }
        }
    }
}

const DUE_AT_MATCH_TOLERANCE_MS: i64 = 60_000;

/// 清洗展示用文本中的多余换行与连续空白（保留原文大小写与标点）。
pub fn collapse_whitespace(raw: &str) -> String {
    raw.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// 归一化匹配键文本（用于课程名与任务标题跨源匹配，不影响展示原文）：
/// 统一全角/不间断空格与常见全半角标点，合并连续空白并转小写。
pub fn normalize_match_text(raw: &str) -> String {
    let mapped: String = raw
        .chars()
        .map(|ch| match ch {
            '\u{3000}' | '\u{00A0}' => ' ',
            '（' => '(',
            '）' => ')',
            '：' => ':',
            '，' => ',',
            '－' | '—' | '–' => '-',
            '【' => '[',
            '】' => ']',
            other => other,
        })
        .collect();
    mapped
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .to_lowercase()
}

/// 双方均有课程 ID 时必须相同，仅在缺 ID 时按名称兜底。
pub fn is_same_course(
    cid_a: Option<&str>,
    name_a: Option<&str>,
    cid_b: Option<&str>,
    name_b: Option<&str>,
) -> bool {
    let clean_cid_a = cid_a.map(str::trim).filter(|s| !s.is_empty());
    let clean_cid_b = cid_b.map(str::trim).filter(|s| !s.is_empty());
    if let (Some(a), Some(b)) = (clean_cid_a, clean_cid_b) {
        return a == b;
    }
    let norm_a = name_a.map(normalize_match_text).unwrap_or_default();
    let norm_b = name_b.map(normalize_match_text).unwrap_or_default();
    !norm_a.is_empty() && norm_a == norm_b
}

/// 判断两个截止时间是否兼容（双方均有值时误差 ≤ 60 秒；任一方缺失视为兼容）。
pub fn is_due_at_compatible(due_a: Option<&str>, due_b: Option<&str>) -> bool {
    match (
        due_a.and_then(parse_iso_to_ms),
        due_b.and_then(parse_iso_to_ms),
    ) {
        (Some(a), Some(b)) => (a - b).abs() <= DUE_AT_MATCH_TOLERANCE_MS,
        _ => true,
    }
}

/// 从 `(course_id, course_name)` 列表构建「规范化课程名 -> 唯一 course_id」映射；同名多 ID 时跳过避免误回填。
pub fn build_unique_course_name_map<'a, I>(pairs: I) -> HashMap<String, String>
where
    I: IntoIterator<Item = (Option<&'a str>, Option<&'a str>)>,
{
    course_ids_by_name(pairs)
        .into_iter()
        .filter_map(|(k, v)| v.map(|cid| (k, cid)))
        .collect()
}

fn course_ids_by_name<'a, I>(pairs: I) -> HashMap<String, Option<String>>
where
    I: IntoIterator<Item = (Option<&'a str>, Option<&'a str>)>,
{
    let mut map: HashMap<String, Option<String>> = HashMap::new();
    for (cid_opt, name_opt) in pairs {
        let Some(cid) = cid_opt.map(str::trim).filter(|s| !s.is_empty()) else {
            continue;
        };
        let Some(name) = name_opt.map(normalize_match_text).filter(|s| !s.is_empty()) else {
            continue;
        };
        map.entry(name)
            .and_modify(|existing| {
                if let Some(prev_cid) = existing {
                    if prev_cid != cid {
                        *existing = None;
                    }
                }
            })
            .or_insert_with(|| Some(cid.to_string()));
    }
    map
}

/// 同时考虑任务与已忽略课程，保留同名多 ID 的歧义标记。
pub(super) fn course_ids_for_rules(
    items: &[TaskItem],
    rules: &TaskIgnoreRules,
) -> HashMap<String, Option<String>> {
    course_ids_by_name(
        items
            .iter()
            .map(|i| (i.course_id.as_deref(), i.course_name.as_deref()))
            .chain(
                rules
                    .ignored_courses
                    .iter()
                    .map(|r| (r.course_id.as_deref(), Some(r.course_name.as_str()))),
            ),
    )
}

/// 为缺失 `course_id` 的任务条目按唯一规范化课程名映射补全 `course_id`（优先从 URL 提取，再查映射表）。
pub fn backfill_missing_course_ids(
    items: &mut [TaskItem],
    extra_course_map: Option<&HashMap<String, String>>,
) {
    for item in items.iter_mut() {
        if item
            .course_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .is_none()
        {
            if let Some(url_cid) = item
                .action_url
                .as_deref()
                .and_then(extract_course_id_from_url)
            {
                item.course_id = Some(url_cid);
            }
        }
    }

    let known_ids = build_unique_course_name_map(
        items
            .iter()
            .map(|i| (i.course_id.as_deref(), i.course_name.as_deref()))
            .chain(
                extra_course_map
                    .into_iter()
                    .flatten()
                    .map(|(name, id)| (Some(id.as_str()), Some(name.as_str()))),
            ),
    );
    for item in items {
        if item
            .course_id
            .as_deref()
            .is_none_or(|id| id.trim().is_empty())
        {
            item.course_id = item
                .course_name
                .as_deref()
                .and_then(|name| known_ids.get(&normalize_match_text(name)))
                .cloned();
        }
    }
}

fn canonical_task_id(item: &TaskItem) -> Option<String> {
    let url = item.action_url.as_deref()?;
    match item.event_type {
        TaskEventType::Work => extract_work_id_from_url(url).map(|id| format!("work-{id}")),
        TaskEventType::Exam => extract_exam_id_from_url(url).map(|id| format!("exam-{id}")),
        TaskEventType::Other => None,
    }
}

fn is_numeric_work(id: &str) -> bool {
    id.strip_prefix("work-")
        .is_some_and(|s| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit()))
}

pub(super) fn is_aggregate_work(item: &TaskItem) -> bool {
    item.event_type == TaskEventType::Work
        && is_numeric_work(&item.id)
        && canonical_task_id(item).is_none()
}

pub(super) fn is_encoded_work(id: &str) -> bool {
    id.strip_prefix("work-").is_some_and(|s| {
        !s.is_empty() && s.bytes().all(|b| b.is_ascii_hexdigit()) && !is_numeric_work(id)
    })
}

fn enrich_primary_from_secondary(primary: &mut TaskItem, secondary: &TaskItem) {
    if primary.due_at.is_none() {
        primary.due_at = secondary.due_at.clone();
    }
    if primary.action_url.is_none() {
        primary.action_url = secondary.action_url.clone();
    }
    if primary.question_num.is_none() {
        primary.question_num = secondary.question_num;
    }
    if primary.time_range.is_none() {
        primary.time_range = secondary.time_range.clone();
    }
    if primary.course_name.is_none() {
        primary.course_name = secondary.course_name.clone();
    }
    if primary.course_id.is_none() {
        primary.course_id = secondary.course_id.clone();
    }
    if primary.due_at.is_some() || matches!(primary.status, TaskStatus::Completed) {
        primary.remain_hint = None;
    }
}

// 先按 URL 或任务 ID 建索引。只有不同来源的一对一候选才允许用课名、标题和时间补齐。
fn merge_task_items(
    full: Vec<TaskItem>,
    near: Vec<TaskItem>,
    course_map: Option<&HashMap<String, String>>,
    legacy: bool,
) -> Vec<TaskItem> {
    let mut items = Vec::with_capacity(full.len() + near.len());
    let mut by_id = HashMap::new();
    let mut append = |source: Vec<TaskItem>| {
        for mut item in source {
            if let Some(id) = canonical_task_id(&item) {
                item.id = id;
            }
            insert_by_id(&mut items, &mut by_id, item);
        }
        items.len()
    };
    let full_count = append(full);
    append(near);
    backfill_missing_course_ids(&mut items, course_map);
    // 相同 ID 已经合并，后续新增项的下标即表示其来自聚合接口。
    if full_count == 0 || (!legacy && full_count == items.len()) {
        return items;
    }
    let mut groups: HashMap<_, Vec<usize>> = HashMap::new();
    for (idx, item) in items.iter().enumerate() {
        if item.event_type != TaskEventType::Work {
            continue;
        }
        if let Some(key) =
            normalize_course_key(item.course_id.as_deref(), item.course_name.as_deref())
        {
            let title = normalize_match_text(&item.title);
            if !title.is_empty() {
                groups.entry((key, title)).or_default().push(idx);
            }
        }
    }
    let mut removed = HashSet::new();
    for group in groups.values() {
        let &[a, b] = group.as_slice() else { continue };
        let (agg, rt) = if is_aggregate_work(&items[a]) {
            (a, b)
        } else {
            (b, a)
        };
        let aggregate = &items[agg];
        let realtime = &items[rt];
        if !is_aggregate_work(aggregate)
            || !is_encoded_work(&realtime.id)
            || rt >= full_count
            || !is_due_at_compatible(aggregate.due_at.as_deref(), realtime.due_at.as_deref())
        {
            continue;
        }
        let from_near = agg >= full_count;
        // 只在读取旧混合缓存时修复已有重复，实时列表内部不按名称合并。
        if !from_near
            && !(legacy && (aggregate.question_num.is_some() || aggregate.time_range.is_some()))
        {
            continue;
        }
        if aggregate
            .due_at
            .as_deref()
            .and_then(parse_iso_to_ms)
            .is_none()
            || (realtime.due_at.is_none()
                && (!from_near || realtime.status == TaskStatus::Completed))
        {
            continue;
        }
        let extra = aggregate.clone();
        enrich_primary_from_secondary(&mut items[rt], &extra);
        removed.insert(agg);
    }
    if removed.is_empty() {
        return items;
    }
    items
        .into_iter()
        .enumerate()
        .filter_map(|(i, item)| (!removed.contains(&i)).then_some(item))
        .collect()
}

/// 合并、去重（实时条目优先覆盖聚合缓存）、排序并生成严格拆分的统计摘要。
pub fn merge_sort_and_build_list(
    near_items: Vec<TaskItem>,
    realtime_items: Vec<TaskItem>,
    sync_scope: TaskSyncScope,
    cache_generate_time: Option<String>,
    last_synced_at: String,
    now_ms: i64,
) -> TasksListResponse {
    merge_sort_and_build_list_with_course_map(
        near_items,
        realtime_items,
        sync_scope,
        cache_generate_time,
        last_synced_at,
        now_ms,
        None,
    )
}

/// 带外部课程名→`course_id` 映射的语义融合去重（供完整同步回填 `near` 缺失的 `course_id` 并消除跨源重复）。
pub fn merge_sort_and_build_list_with_course_map(
    near_items: Vec<TaskItem>,
    realtime_items: Vec<TaskItem>,
    sync_scope: TaskSyncScope,
    cache_generate_time: Option<String>,
    last_synced_at: String,
    now_ms: i64,
    extra_course_map: Option<&HashMap<String, String>>,
) -> TasksListResponse {
    let mut merged = merge_task_items(realtime_items, near_items, extra_course_map, false);
    for item in &mut merged {
        if item.due_at.is_some() || matches!(item.status, TaskStatus::Completed) {
            item.remain_hint = None;
        }
    }

    refresh_overdue_statuses(&mut merged, now_ms);
    sort_tasks(&mut merged);

    // 4 小时缓存提示仅对聚合口径（Near）生效，完整实时同步置 None
    let effective_cache_time = match sync_scope {
        TaskSyncScope::Near => cache_generate_time,
        TaskSyncScope::Full => None,
    };

    let mut list = TasksListResponse {
        sync_scope: Some(sync_scope),
        items: merged,
        pending_count: None,
        overdue_count: None,
        completed_count: None,
        ignored_count: Some(0),
        ignored_courses: Vec::new(),
        ignored_tasks: Vec::new(),
        cache_generate_time: effective_cache_time,
        last_synced_at: Some(last_synced_at),
        failed_courses: None,
        sync_warning: None,
    };
    recompute_counts(&mut list);
    list
}

/// 语义融合 `near`（快捷刷新）与 `full`（完整同步）双缓存（v1.1 §12.2 P1-3）：
/// - 快捷刷新绝不丢弃完整同步中的已完成历史与非临近课程任务；
/// - 完整同步中已实时确认 `Completed` 的任务，不被 4 小时滞后的 `near` 缓存回退为 `Pending`；
/// - 跨来源匹配必须唯一，避免把同名但 ID 不同的任务当作重复项。
pub fn merge_near_and_full_caches(
    near_opt: Option<&TasksListResponse>,
    full_opt: Option<&TasksListResponse>,
    now_ms: i64,
) -> Option<TasksListResponse> {
    match (near_opt, full_opt) {
        (None, None) => None,
        (Some(single), None) | (None, Some(single)) => {
            let mut res = single.clone();
            if full_opt.is_some() {
                res.items = merge_task_items(res.items, vec![], None, true);
            } else {
                backfill_missing_course_ids(&mut res.items, None);
            }
            refresh_overdue_statuses(&mut res.items, now_ms);
            sort_tasks(&mut res.items);
            recompute_counts(&mut res);
            Some(res)
        }
        (Some(near), Some(full)) => {
            let mut items = merge_task_items(full.items.clone(), near.items.clone(), None, true);
            refresh_overdue_statuses(&mut items, now_ms);
            sort_tasks(&mut items);

            let full_ms = full.last_synced_at.as_deref().and_then(parse_iso_to_ms);
            let near_ms = near.last_synced_at.as_deref().and_then(parse_iso_to_ms);
            let near_is_newer = match (near_ms, full_ms) {
                (Some(n), Some(f)) => n > f,
                (Some(_), None) => true,
                _ => false,
            };

            let last_synced_at = if near_is_newer {
                near.last_synced_at
                    .clone()
                    .or_else(|| full.last_synced_at.clone())
            } else {
                full.last_synced_at
                    .clone()
                    .or_else(|| near.last_synced_at.clone())
            };

            let mut merged = TasksListResponse {
                sync_scope: Some(TaskSyncScope::Full),
                items,
                pending_count: None,
                overdue_count: None,
                completed_count: None,
                ignored_count: None,
                ignored_courses: Vec::new(),
                ignored_tasks: Vec::new(),
                cache_generate_time: if near_is_newer {
                    near.cache_generate_time.clone()
                } else {
                    None
                },
                last_synced_at,
                failed_courses: full.failed_courses,
                sync_warning: full.sync_warning.clone(),
            };
            recompute_counts(&mut merged);
            Some(merged)
        }
    }
}

/// 生成课程级忽略规则唯一键（有 courseId 时优先 `id:<courseId>`，缺省按 `name:<courseName>` 兜底）。
pub fn normalize_course_key(course_id: Option<&str>, course_name: Option<&str>) -> Option<String> {
    if let Some(cid) = course_id.map(str::trim).filter(|s| !s.is_empty()) {
        return Some(format!("id:{}", cid));
    }
    if let Some(name) = course_name
        .map(collapse_whitespace)
        .filter(|s| !s.is_empty())
    {
        return Some(format!("name:{}", name));
    }
    None
}

/// 已知课程 ID 优先，旧规则缺失 ID 时兼容规范化名称。
pub fn is_course_ignored(
    rules: &TaskIgnoreRules,
    course_id: Option<&str>,
    course_name: Option<&str>,
) -> bool {
    rules.ignored_courses.iter().any(|rule| {
        is_same_course(
            rule.course_id.as_deref(),
            Some(rule.course_name.as_str()),
            course_id,
            course_name,
        )
    })
}

/// 旧数字 ID 只能迁移至同课的编码 workId。新规则还需有相符的截止时间。
pub fn is_task_ignored_by_rule(item: &TaskItem, rule: &IgnoredTaskRule) -> bool {
    if item.id == rule.task_id {
        return true;
    }
    if rule.aggregate_id == Some(false)
        || !is_numeric_work(&rule.task_id)
        || !is_encoded_work(&item.id)
        || item.event_type != TaskEventType::Work
        || !is_same_course(
            rule.course_id.as_deref(),
            rule.course_name.as_deref(),
            item.course_id.as_deref(),
            item.course_name.as_deref(),
        )
        || normalize_match_text(&item.title) != normalize_match_text(&rule.title)
    {
        return false;
    }
    if rule.event_type.is_none() && rule.due_at.is_none() {
        return true;
    }
    matches!(rule.event_type, Some(TaskEventType::Work))
        && rule.due_at.as_deref().and_then(parse_iso_to_ms).is_some()
        && item.due_at.as_deref().and_then(parse_iso_to_ms).is_some()
        && is_due_at_compatible(rule.due_at.as_deref(), item.due_at.as_deref())
}

pub(super) fn resolve_ignored_task<'a>(
    items: &'a [TaskItem],
    by_id: &HashMap<&str, &'a TaskItem>,
    rule: &IgnoredTaskRule,
) -> Option<&'a TaskItem> {
    if rule.task_id.starts_with("work-ambiguous-") {
        return None;
    }
    if let Some(exact) = by_id.get(rule.task_id.as_str()) {
        return Some(*exact);
    }
    if rule.aggregate_id == Some(false) || !is_numeric_work(&rule.task_id) {
        return None;
    }
    let mut candidates = items
        .iter()
        .filter(|item| is_task_ignored_by_rule(item, rule));
    let only = candidates.next()?;
    candidates.next().is_none().then_some(only)
}

/// 忽略记录只按任务 ID 去重，跨来源的兼容匹配须在列表内确认唯一候选。
pub fn deduplicate_ignore_rules(rules: &TaskIgnoreRules) -> TaskIgnoreRules {
    let mut clean_courses: Vec<IgnoredCourseRule> = Vec::with_capacity(rules.ignored_courses.len());
    for raw_rule in &rules.ignored_courses {
        let mut incoming = raw_rule.clone();
        incoming.course_id = incoming
            .course_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned);
        let clean_name = collapse_whitespace(&incoming.course_name);
        if !clean_name.is_empty() {
            incoming.course_name = clean_name;
        }
        if let Some(norm_key) = normalize_course_key(
            incoming.course_id.as_deref(),
            Some(incoming.course_name.as_str()),
        ) {
            incoming.key = norm_key;
        }

        if let Some(existing) = clean_courses.iter_mut().find(|r| {
            r.key == incoming.key
                || is_same_course(
                    r.course_id.as_deref(),
                    Some(r.course_name.as_str()),
                    incoming.course_id.as_deref(),
                    Some(incoming.course_name.as_str()),
                )
        }) {
            if existing.course_id.is_none() && incoming.course_id.is_some() {
                existing.course_id = incoming.course_id;
                if let Some(upgraded_key) = normalize_course_key(
                    existing.course_id.as_deref(),
                    Some(existing.course_name.as_str()),
                ) {
                    existing.key = upgraded_key;
                }
            }
            if existing.course_name.is_empty() && !incoming.course_name.is_empty() {
                existing.course_name = incoming.course_name;
            }
        } else {
            clean_courses.push(incoming);
        }
    }

    let mut clean_tasks: Vec<IgnoredTaskRule> = Vec::with_capacity(rules.ignored_tasks.len());
    let mut by_id = HashMap::<&str, usize>::new();
    for raw_rule in &rules.ignored_tasks {
        let mut incoming = raw_rule.clone();
        let clean_title = collapse_whitespace(&incoming.title);
        if !clean_title.is_empty() {
            incoming.title = clean_title;
        }
        incoming.course_name = incoming
            .course_name
            .as_deref()
            .map(collapse_whitespace)
            .filter(|s| !s.is_empty());
        incoming.course_id = incoming
            .course_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned);

        if let Some(&idx) = by_id.get(raw_rule.task_id.as_str()) {
            let existing = &mut clean_tasks[idx];
            existing.course_id = existing.course_id.take().or(incoming.course_id);
            existing.course_name = existing.course_name.take().or(incoming.course_name);
            existing.event_type = existing.event_type.take().or(incoming.event_type);
            existing.due_at = existing.due_at.take().or(incoming.due_at);
            existing.aggregate_id = existing.aggregate_id.or(incoming.aggregate_id);
        } else {
            by_id.insert(&raw_rule.task_id, clean_tasks.len());
            clean_tasks.push(incoming);
        }
    }

    TaskIgnoreRules {
        ignored_tasks: clean_tasks,
        ignored_courses: clean_courses,
    }
}

/// 将双粒度忽略规则应用到任务列表：标记每条任务的忽略状态，并仅对未忽略任务重算待办/逾期/已完成计数。
pub fn apply_ignore_rules(list: &mut TasksListResponse, rules: &TaskIgnoreRules) {
    let clean_rules = deduplicate_ignore_rules(rules);
    let course_ids = course_ids_for_rules(&list.items, &clean_rules);
    let mut ignored_task_ids = HashSet::new();
    if !clean_rules.ignored_tasks.is_empty() {
        let by_id = list.items.iter().map(|i| (i.id.as_str(), i)).collect();
        for rule in &clean_rules.ignored_tasks {
            if let Some(item) = resolve_ignored_task(&list.items, &by_id, rule) {
                ignored_task_ids.insert(item.id.clone());
            }
        }
    }

    for item in &mut list.items {
        let name = item
            .course_name
            .as_deref()
            .filter(|name| !matches!(course_ids.get(&normalize_match_text(name)), Some(None)));
        let by_course = is_course_ignored(&clean_rules, item.course_id.as_deref(), name);
        let by_task = ignored_task_ids.contains(&item.id);
        item.ignored_by_course = by_course;
        item.ignored = by_course || by_task;
    }

    recompute_counts(list);
    list.ignored_courses = clean_rules.ignored_courses;
    list.ignored_tasks = clean_rules.ignored_tasks;
    list.ignored_count = Some((list.ignored_courses.len() + list.ignored_tasks.len()) as u32);
}

fn recompute_counts(list: &mut TasksListResponse) {
    let pending_count = list
        .items
        .iter()
        .filter(|i| !i.ignored && matches!(i.status, TaskStatus::Pending))
        .count() as u32;
    let overdue_count = list
        .items
        .iter()
        .filter(|i| !i.ignored && matches!(i.status, TaskStatus::Overdue))
        .count() as u32;
    let completed_count = list
        .items
        .iter()
        .filter(|i| !i.ignored && matches!(i.status, TaskStatus::Completed))
        .count() as u32;
    list.pending_count = Some(pending_count);
    list.overdue_count = Some(overdue_count);
    list.completed_count = Some(completed_count);
}

pub fn sort_tasks(items: &mut [TaskItem]) {
    items.sort_by(|a, b| {
        let rank = |s: &TaskStatus| match s {
            TaskStatus::Pending => 0u8,
            TaskStatus::Overdue => 1u8,
            TaskStatus::Completed => 2u8,
        };
        let ra = rank(&a.status);
        let rb = rank(&b.status);
        if ra != rb {
            return ra.cmp(&rb);
        }
        match a.status {
            TaskStatus::Completed => b.due_at.cmp(&a.due_at),
            _ => match (&a.due_at, &b.due_at) {
                (Some(da), Some(db)) => da.cmp(db),
                (Some(_), None) => std::cmp::Ordering::Less,
                (None, Some(_)) => std::cmp::Ordering::Greater,
                (None, None) => a.title.cmp(&b.title),
            },
        }
    });
}

/// 从已排序的任务列表构建首页 `TasksSummary`（严格拆分 pendingCount 与 overdueCount，自动剔除已忽略项）。
pub fn build_tasks_summary(list: &TasksListResponse) -> TasksSummary {
    let pending_items: Vec<&TaskItem> = list
        .items
        .iter()
        .filter(|i| !i.ignored && matches!(i.status, TaskStatus::Pending))
        .collect();
    let overdue_items: Vec<&TaskItem> = list
        .items
        .iter()
        .filter(|i| !i.ignored && matches!(i.status, TaskStatus::Overdue))
        .collect();

    let nearest_pending = pending_items.first().copied();
    let nearest_overdue = overdue_items.first().copied();

    TasksSummary {
        sync_scope: list.sync_scope.clone(),
        pending_count: Some(pending_items.len() as u32),
        overdue_count: Some(overdue_items.len() as u32),
        nearest_pending_title: nearest_pending.map(|i| i.title.clone()),
        nearest_pending_due_at: nearest_pending.and_then(|i| i.due_at.clone()),
        nearest_overdue_title: nearest_overdue.map(|i| i.title.clone()),
        nearest_overdue_due_at: nearest_overdue.and_then(|i| i.due_at.clone()),
        cache_generate_time: list.cache_generate_time.clone(),
        last_synced_at: list.last_synced_at.clone(),
        failed_courses: list.failed_courses,
        sync_warning: list.sync_warning.clone(),
    }
}

fn val_str(v: &Value) -> Option<String> {
    match v {
        Value::String(s) => {
            let trimmed = s.trim();
            if trimmed.is_empty() {
                None
            } else {
                Some(trimmed.to_string())
            }
        }
        Value::Number(n) => Some(n.to_string()),
        _ => None,
    }
}
