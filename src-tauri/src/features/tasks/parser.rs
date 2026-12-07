use crate::features::tasks::models::{
    TaskEventType, TaskItem, TaskStatus, TaskSyncScope, TasksListResponse, TasksSummary,
};
use crate::shared::time::{
    parse_iso_to_ms, parse_shanghai_md_hm_to_iso, parse_shanghai_ymd_hms_to_iso,
    unix_ms_to_iso_shanghai,
};
use chrono::{DateTime, FixedOffset};
use regex::Regex;
use scraper::{Html, Selector};
use serde_json::Value;
use std::collections::HashMap;
use std::sync::OnceLock;
use url::Url;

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
}

/// 解析学习通聚合主接口 `GET stat2-ans.chaoxing.com/stat2/learning/plan/recommended-course-list`。
/// 自动剥离未登录响应常见的前导 `@` 字符。
pub fn parse_recommended_course_list(
    raw: &str,
    now_ms: i64,
) -> Result<ChaoxingNearOutcome, String> {
    let cleaned = raw.trim().trim_start_matches('@').trim();
    if cleaned.starts_with('<') {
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
    let cache_generate_time = data
        .get("cacheGenerateTime")
        .and_then(val_str);

    let mut items = Vec::new();
    if let Some(arr) = data.get("allNearTasks").and_then(Value::as_array) {
        for raw_item in arr {
            let raw_id = match raw_item.get("id").and_then(val_str) {
                Some(v) => v,
                None => continue,
            };
            let event_type_str = raw_item
                .get("eventType")
                .and_then(val_str)
                .unwrap_or_else(|| "other".to_string());
            let event_type = match event_type_str.as_str() {
                "work" => TaskEventType::Work,
                "exam" => TaskEventType::Exam,
                _ => TaskEventType::Other,
            };
            let title = match raw_item.get("name").and_then(val_str) {
                Some(v) => v,
                None => continue,
            };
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

            items.push(TaskItem {
                id: format!("{}-{}", event_type_str, raw_id),
                event_type,
                title,
                course_name: raw_item.get("courseName").and_then(val_str),
                source_provider: "chaoxing".to_string(),
                due_at,
                time_range: raw_item.get("timeRange").and_then(val_str),
                question_num,
                action_url: raw_item.get("url").and_then(val_str),
                status,
            });
        }
    }

    Ok(ChaoxingNearOutcome::Ok {
        cache_generate_time,
        items,
    })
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

        let course_name = sel_name
            .as_ref()
            .and_then(|s| card.select(s).next())
            .map(|el| {
                el.value()
                    .attr("title")
                    .map(str::trim)
                    .filter(|t| !t.is_empty())
                    .map(ToOwned::to_owned)
                    .unwrap_or_else(|| el.text().collect::<String>().trim().to_string())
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
pub fn parse_course_tokens_html(html: &str) -> Option<CourseDetailTokens> {
    let doc = Html::parse_document(html);
    let read_input = |id: &str| -> String {
        Selector::parse(&format!("#{}", id))
            .ok()
            .and_then(|sel| doc.select(&sel).next())
            .and_then(|el| el.value().attr("value"))
            .map(str::trim)
            .unwrap_or("")
            .to_string()
    };

    let enc = read_input("enc");
    let work_enc = read_input("workEnc");
    let exam_enc = read_input("examEnc");
    if enc.is_empty() && work_enc.is_empty() && exam_enc.is_empty() {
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

/// 解析单门课程作业列表页 `mooc1.chaoxing.com/mooc2/work/list`。
pub fn parse_work_list_html(html: &str) -> Vec<ParsedWorkRow> {
    let doc = Html::parse_document(html);
    let sel_row = match Selector::parse("li[onclick*=\"goTask\"]") {
        Ok(s) => s,
        Err(_) => return Vec::new(),
    };
    let sel_title = Selector::parse(".overHidden2").ok();
    let sel_status = Selector::parse(".status").ok();

    let mut rows = Vec::new();
    for (idx, li) in doc.select(&sel_row).enumerate() {
        let title = sel_title
            .as_ref()
            .and_then(|s| li.select(s).next())
            .map(|el| el.text().collect::<String>().trim().to_string())
            .filter(|s| !s.is_empty());
        let Some(title) = title else { continue };

        let raw_status = sel_status
            .as_ref()
            .and_then(|s| li.select(s).next())
            .map(|el| el.text().collect::<String>().trim().to_string())
            .unwrap_or_default();

        let detail_url = li
            .value()
            .attr("data")
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned);

        let work_id = detail_url
            .as_deref()
            .and_then(extract_work_id_from_url)
            .unwrap_or_else(|| format!("row-{}", idx));

        rows.push(ParsedWorkRow {
            work_id,
            title,
            raw_status,
            detail_url,
        });
    }
    rows
}

fn extract_work_id_from_url(raw_url: &str) -> Option<String> {
    let parsed = Url::parse(raw_url).ok()?;
    parsed
        .query_pairs()
        .find(|(k, _)| k.eq_ignore_ascii_case("workId"))
        .map(|(_, v)| v.trim().to_string())
        .filter(|s| !s.is_empty())
}

/// 解析单门作业详情页 `.infoHead p` 中的作答时间（第二个 `<em>` 为截止时间 `MM-DD HH:mm`）。
pub fn parse_work_detail_due_at(
    html: &str,
    now_shanghai: DateTime<FixedOffset>,
) -> Option<String> {
    let doc = Html::parse_document(html);
    let sel_p = Selector::parse(".infoHead p").ok()?;
    let sel_em = Selector::parse("em").ok()?;
    for p in doc.select(&sel_p) {
        let full_text: String = p.text().collect();
        if !full_text.contains("作答时间") {
            continue;
        }
        let ems: Vec<String> = p
            .select(&sel_em)
            .map(|em| em.text().collect::<String>().trim().to_string())
            .filter(|s| !s.is_empty())
            .collect();
        if let Some(end_str) = ems.get(1).or_else(|| ems.first()) {
            if let Some(iso) = parse_shanghai_md_hm_to_iso(end_str, now_shanghai) {
                return Some(iso);
            }
        }
    }
    None
}

/// 解析考试列表页 `mooc1.chaoxing.com/exam-ans/mooc2/exam/exam-list`。
/// 按文档 §5.5：权威截止时间来自 `div[onclick^="goTest"]` 的第 4 参数。
pub fn parse_exam_list_html(html: &str, course_name: &str, now_ms: i64) -> Vec<TaskItem> {
    static RE_GO_TEST: OnceLock<Regex> = OnceLock::new();
    let re = RE_GO_TEST.get_or_init(|| {
        Regex::new(r#"goTest\(\s*['"][^'"]*['"]\s*,\s*['"]?(\d+)['"]?\s*,\s*[^,]+\s*,\s*['"]([^'"]+)['"]"#)
            .expect("valid goTest regex")
    });

    let doc = Html::parse_document(html);
    let sel_item = match Selector::parse("div[onclick^=\"goTest\"]") {
        Ok(s) => s,
        Err(_) => return Vec::new(),
    };
    let sel_title = Selector::parse(".overHidden2").ok();
    let sel_status = Selector::parse(".status").ok();

    let mut items = Vec::new();
    for (idx, node) in doc.select(&sel_item).enumerate() {
        let onclick = node.value().attr("onclick").unwrap_or("");
        let (exam_id, due_at) = match re.captures(onclick) {
            Some(caps) => {
                let id = caps
                    .get(1)
                    .map(|m| m.as_str().to_string())
                    .unwrap_or_else(|| format!("row-{}", idx));
                let due = caps
                    .get(2)
                    .and_then(|m| parse_shanghai_ymd_hms_to_iso(m.as_str()));
                (id, due)
            }
            None => (format!("row-{}", idx), None),
        };

        let title = sel_title
            .as_ref()
            .and_then(|s| node.select(s).next())
            .map(|el| el.text().collect::<String>().trim().to_string())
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
            source_provider: "chaoxing".to_string(),
            due_at,
            time_range: None,
            question_num: None,
            action_url: None,
            status,
        });
    }

    items
}

/// 按学习通接口参考 §6.2 映射原始中文状态，并结合绝对截止时间判定逾期。
pub fn map_chaoxing_status(raw_status: &str, due_at_iso: Option<&str>, now_ms: i64) -> TaskStatus {
    let trimmed = raw_status.trim();
    if trimmed.contains("已完成") || trimmed.contains("待批阅") || trimmed.contains("已交") {
        return TaskStatus::Completed;
    }
    if let Some(due_ms) = due_at_iso.and_then(parse_iso_to_ms) {
        if due_ms <= now_ms {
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

/// 合并、去重（实时条目优先覆盖聚合缓存）、排序并生成严格拆分的统计摘要。
pub fn merge_sort_and_build_list(
    near_items: Vec<TaskItem>,
    realtime_items: Vec<TaskItem>,
    sync_scope: TaskSyncScope,
    cache_generate_time: Option<String>,
    last_synced_at: String,
    now_ms: i64,
) -> TasksListResponse {
    let mut map: HashMap<String, TaskItem> = HashMap::new();
    for item in near_items {
        map.insert(item.id.clone(), item);
    }
    for mut rt in realtime_items {
        if let Some(prev) = map.get(&rt.id) {
            if rt.due_at.is_none() {
                rt.due_at = prev.due_at.clone();
            }
            if rt.action_url.is_none() {
                rt.action_url = prev.action_url.clone();
            }
            if rt.question_num.is_none() {
                rt.question_num = prev.question_num;
            }
            if rt.time_range.is_none() {
                rt.time_range = prev.time_range.clone();
            }
        }
        map.insert(rt.id.clone(), rt);
    }

    let mut items: Vec<TaskItem> = map.into_values().collect();
    refresh_overdue_statuses(&mut items, now_ms);
    sort_tasks(&mut items);

    let pending_count = items
        .iter()
        .filter(|i| matches!(i.status, TaskStatus::Pending))
        .count() as u32;
    let overdue_count = items
        .iter()
        .filter(|i| matches!(i.status, TaskStatus::Overdue))
        .count() as u32;

    // 4 小时缓存提示仅对聚合口径（Near）生效，完整实时同步置 None
    let effective_cache_time = match sync_scope {
        TaskSyncScope::Near => cache_generate_time,
        TaskSyncScope::Full => None,
    };

    TasksListResponse {
        sync_scope: Some(sync_scope),
        items,
        pending_count: Some(pending_count),
        overdue_count: Some(overdue_count),
        cache_generate_time: effective_cache_time,
        last_synced_at: Some(last_synced_at),
    }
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

/// 从已排序的任务列表构建首页 `TasksSummary`（严格拆分 pendingCount 与 overdueCount）。
pub fn build_tasks_summary(list: &TasksListResponse) -> TasksSummary {
    let pending_items: Vec<&TaskItem> = list
        .items
        .iter()
        .filter(|i| matches!(i.status, TaskStatus::Pending))
        .collect();
    let overdue_items: Vec<&TaskItem> = list
        .items
        .iter()
        .filter(|i| matches!(i.status, TaskStatus::Overdue))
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
