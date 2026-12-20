use crate::features::exams::models::{ExamItem, ExamsListResponse, EXAMS_PAGE_SIZE};
use chrono::{NaiveDate, NaiveTime};
use regex::Regex;
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::sync::OnceLock;

/// 解析教务考试时间 `kssj`（格式 `YYYY-MM-DD(HH:mm-HH:mm)`）为 ISO 8601 +08:00 起止时间。
/// 格式不符返回 None，按教务文档 §4.10 跳过该条，不做猜测。
pub fn parse_exam_time_range(kssj: &str) -> Option<(String, String)> {
    static RE_KSSJ: OnceLock<Regex> = OnceLock::new();
    let re = RE_KSSJ.get_or_init(|| {
        Regex::new(r"^(\d{4}-\d{2}-\d{2})\((\d{2}:\d{2})-(\d{2}:\d{2})\)$")
            .expect("valid kssj regex")
    });
    let caps = re.captures(kssj.trim())?;
    let date = caps.get(1)?.as_str();
    let start_hm = caps.get(2)?.as_str();
    let end_hm = caps.get(3)?.as_str();
    NaiveDate::parse_from_str(date, "%Y-%m-%d").ok()?;
    if NaiveTime::parse_from_str(start_hm, "%H:%M").ok()? >= NaiveTime::parse_from_str(end_hm, "%H:%M").ok()? {
        return None;
    }
    Some((
        format!("{}T{}:00+08:00", date, start_hm),
        format!("{}T{}:00+08:00", date, end_hm),
    ))
}

/// 解析教务 `POST kscx_cxXsksxxIndex.html?doType=query` 返回的 JSON。
pub fn parse_exams_json(raw: &str, synced_at: String) -> Result<ExamsListResponse, String> {
    let root: Value =
        serde_json::from_str(raw).map_err(|e| format!("解析教务考试安排 JSON 失败：{}", e))?;
    if let Some(unavailable) = root.get("xnxqsfkz") {
        if unavailable.as_bool() == Some(true) || unavailable.as_str() == Some("true") {
            return Err("当前学期的考试安排暂不可查".to_string());
        }
    }
    let source_items = root
        .get("items")
        .and_then(Value::as_array)
        .ok_or_else(|| "教务未返回考试安排列表".to_string())?;

    let mut items = Vec::new();
    let mut semester_label: Option<String> = None;

    for item in source_items {
        let course_name = match item.get("kcmc").and_then(val_str) {
            Some(v) => v,
            None => continue,
        };
        let kssj = match item.get("kssj").and_then(val_str) {
            Some(v) => v,
            None => continue,
        };
        let (starts_at, ends_at) = match parse_exam_time_range(&kssj) {
            Some(pair) => pair,
            None => continue,
        };

        if semester_label.is_none() {
            if let (Some(xnmc), Some(xqmmc)) = (
                item.get("xnmc").and_then(val_str),
                item.get("xqmmc").and_then(val_str),
            ) {
                semester_label = Some(format!("{}学年第{}学期", xnmc, xqmmc));
            }
        }

        let course_code = item.get("kch").and_then(val_str);
        let exam_name = item
            .get("ksmc")
            .and_then(val_str)
            .unwrap_or_else(|| "期末考试".to_string());
        let campus = item
            .get("cdxqmc")
            .and_then(val_str)
            .or_else(|| item.get("xqmc").and_then(val_str));
        let exam_number = item.get("sjbh").and_then(val_str);

        let mut notes = Vec::new();
        if let Some(cdjc) = item.get("cdjc").and_then(val_str) {
            if cdjc != "无简称" {
                notes.push(format!("场地简称 {}", cdjc));
            }
        }
        if let Some(sjbh) = exam_number.as_deref() {
            notes.push(format!("考试编号 {}", sjbh));
        }
        let note = if notes.is_empty() {
            None
        } else {
            Some(notes.join(" "))
        };

        let id = format!(
            "jwxt-exam-{}-{}",
            course_code.as_deref().unwrap_or(&course_name),
            kssj
        );

        items.push(ExamItem {
            id,
            course_name,
            exam_name,
            starts_at,
            ends_at,
            location: item.get("cdmc").and_then(val_str),
            campus,
            exam_method: item.get("ksfs").and_then(val_str),
            retake_flag: item.get("cxbj").and_then(val_str),
            course_code,
            teaching_class: item.get("jxbmc").and_then(val_str),
            college: item
                .get("kkxy")
                .and_then(val_str)
                .or_else(|| item.get("jgmc").and_then(val_str)),
            note,
            exam_number,
        });
    }

    if source_items.len() != items.len() {
        return Err(format!(
            "{} 条考试记录无法解析，已保留上次安排",
            source_items.len() - items.len()
        ));
    }
    let mut id_counts = HashMap::new();
    for item in &items {
        *id_counts.entry(item.id.clone()).or_insert(0u32) += 1;
    }
    for item in &mut items {
        if id_counts[&item.id] > 1 {
            // 同课程同时段仍可能有不同场次，不能在同步写入时相互覆盖。
            let fields = [
                item.exam_name.as_str(),
                item.exam_number.as_deref().unwrap_or_default(),
                item.teaching_class.as_deref().unwrap_or_default(),
                item.retake_flag.as_deref().unwrap_or_default(),
                item.campus.as_deref().unwrap_or_default(),
                item.location.as_deref().unwrap_or_default(),
            ];
            let digest = Sha256::digest(fields.join("\0"));
            item.id.push('-');
            for byte in &digest[..8] {
                item.id.push_str(&format!("{:02x}", byte));
            }
        }
    }
    items.sort_by(|a, b| a.starts_at.cmp(&b.starts_at));

    let mut ids = std::collections::HashSet::new();
    if items.iter().any(|i| !ids.insert(&i.id)) {
        return Err("考试记录重复，已保留上次安排".into());
    }
    Ok(ExamsListResponse {
        semester_label,
        items,
        last_synced_at: Some(synced_at),
        can_match_rescheduled: true,
    })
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

#[derive(Default)]
pub(super) struct ExamPages {
    rows: Vec<Value>,
    total: Option<usize>,
    seen: std::collections::HashSet<String>,
}

impl ExamPages {
    pub(super) fn push(
        &mut self,
        raw: &str,
        synced_at: String,
    ) -> Result<Option<ExamsListResponse>, String> {
        parse_exams_json(raw, synced_at.clone())?;
        let root: Value = serde_json::from_str(raw).map_err(|e| e.to_string())?;
        let page = root["items"].as_array().ok_or("缺少考试列表")?;
        if let Some(value) = root.get("totalCount") {
            let count = val_str(value)
                .and_then(|s| s.parse::<usize>().ok())
                .ok_or("考试总数异常")?;
            if self.total.is_some_and(|old| old != count) {
                return Err("考试总数已变化，请重试".into());
            }
            self.total = Some(count);
        }
        for row in page {
            if !self.seen.insert(row.to_string()) {
                return Err("考试分页重复，已保留原数据".into());
            }
            self.rows.push(row.clone());
        }
        if let Some(total) = self.total {
            if self.rows.len() > total || (page.is_empty() && self.rows.len() != total) {
                return Err("考试总数不符，已保留原数据".into());
            }
            if self.rows.len() < total {
                return Ok(None);
            }
        } else if page.len() >= EXAMS_PAGE_SIZE {
            return Ok(None);
        }
        let all = serde_json::json!({"items": self.rows});
        parse_exams_json(&all.to_string(), synced_at).map(Some)
    }
}
