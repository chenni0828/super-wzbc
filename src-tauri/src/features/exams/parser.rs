use crate::features::exams::models::{ExamItem, ExamsListResponse, EXAMS_PAGE_SIZE};
use chrono::{NaiveDate, NaiveTime};
use regex::Regex;
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::cmp::Ordering;
use std::sync::OnceLock;

/// 接受半角 / 全角标点及无括号的完整时间段，不猜测缺失的日期或结束时间。
pub fn parse_exam_time_range(kssj: &str) -> Option<(String, String)> {
    static RE_KSSJ: OnceLock<Regex> = OnceLock::new();
    let re = RE_KSSJ.get_or_init(|| {
        Regex::new(r"^([0-9]{4}-[0-9]{1,2}-[0-9]{1,2})(?:\s*(\()\s*|\s+)([0-9]{1,2}:[0-9]{2})\s*[-~至]\s*([0-9]{1,2}:[0-9]{2})\s*(\))?$")
            .expect("valid kssj regex")
    });
    let normalized = kssj.trim().replace('（', "(").replace('）', ")")
        .replace('：', ":").replace(['–', '—', '－', '/'], "-").replace('～', "~");
    let caps = re.captures(&normalized)?;
    if caps.get(2).is_some() != caps.get(5).is_some() {
        return None;
    }
    let date = NaiveDate::parse_from_str(&caps[1], "%Y-%m-%d").ok()?;
    let start = NaiveTime::parse_from_str(&caps[3], "%H:%M").ok()?;
    let end = NaiveTime::parse_from_str(&caps[4], "%H:%M").ok()?;
    if start >= end {
        return None;
    }
    Some((
        format!("{date}T{start}+08:00"),
        format!("{date}T{end}+08:00"),
    ))
}

fn is_pending_exam_text(value: &str) -> bool {
    matches!(
        value,
        "待定" | "未安排" | "暂未安排" | "未公布" | "未放开不可查" | "--"
    )
}

/// 解析教务 `POST kscx_cxXsksxxIndex.html?doType=query` 返回的 JSON。
pub fn parse_exams_json(raw: &str, synced_at: String) -> Result<ExamsListResponse, String> {
    let root: Value =
        serde_json::from_str(raw).map_err(|e| format!("解析教务考试安排 JSON 失败：{}", e))?;
    parse_exam_rows(exam_rows(&root)?, synced_at)
}

fn exam_rows(root: &Value) -> Result<&[Value], String> {
    if let Some(unavailable) = root.get("xnxqsfkz") {
        if unavailable.as_bool() == Some(true) || unavailable.as_str() == Some("true") {
            return Err("当前学期的考试安排暂不可查".to_string());
        }
    }
    root.get("items")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .ok_or_else(|| "教务未返回考试安排列表".to_string())
}

fn parse_exam_rows(source_items: &[Value], synced_at: String) -> Result<ExamsListResponse, String> {
    let mut items = Vec::new();
    let mut semester_label: Option<String> = None;
    let mut unpublished = 0;

    for item in source_items {
        let course_name = match item.get("kcmc").and_then(val_str) {
            Some(v) => v,
            None => continue,
        };
        let raw_kssj = item.get("kssj").and_then(val_str);
        let parsed_time = raw_kssj.as_deref().and_then(parse_exam_time_range);
        let time_is_pending = match raw_kssj.as_deref() {
            Some(value) => is_pending_exam_text(value),
            None => true,
        };
        let (starts_at, ends_at) = match parsed_time {
            Some((start, end)) => (Some(start), Some(end)),
            None if time_is_pending => {
                unpublished += 1;
                (None, None)
            }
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
        let teaching_class = item.get("jxbmc").and_then(val_str);
        let exam_name = item
            .get("ksmc")
            .and_then(val_str)
            .unwrap_or_else(|| "期末考试".to_string());
        let campus = item
            .get("cdxqmc")
            .and_then(val_str)
            .filter(|value| !is_pending_exam_text(value))
            .or_else(|| {
                item.get("xqmc")
                    .and_then(val_str)
                    .filter(|value| !is_pending_exam_text(value))
            });
        let exam_number = item.get("sjbh").and_then(val_str);

        let mut notes = Vec::new();
        if starts_at.is_none() {
            notes.push(format!(
                "考试时间 {}",
                raw_kssj.as_deref().unwrap_or("待公布")
            ));
        }
        if let Some(cdjc) = item.get("cdjc").and_then(val_str) {
            if cdjc != "无简称" && !is_pending_exam_text(&cdjc) {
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

        let id = match (&starts_at, &ends_at) {
            (Some(start), Some(end)) => format!(
                "jwxt-exam-{}-{}({}-{})",
                course_code.as_deref().unwrap_or(&course_name),
                &start[..10],
                &start[11..16],
                &end[11..16]
            ),
            _ => {
                let identity = exam_number.clone().unwrap_or_else(|| {
                    let fields = [
                        course_code.as_deref().unwrap_or(&course_name),
                        exam_name.as_str(),
                        teaching_class.as_deref().unwrap_or_default(),
                    ];
                    let digest = Sha256::digest(fields.join("\0"));
                    digest[..8]
                        .iter()
                        .map(|byte| format!("{:02x}", byte))
                        .collect::<String>()
                });
                format!("jwxt-exam-pending-{identity}")
            }
        };

        items.push(ExamItem {
            id,
            course_name,
            exam_name,
            starts_at,
            ends_at,
            location: item
                .get("cdmc")
                .and_then(val_str)
                .filter(|value| !is_pending_exam_text(value)),
            campus,
            exam_method: item.get("ksfs").and_then(val_str),
            retake_flag: item.get("cxbj").and_then(val_str),
            course_code,
            teaching_class,
            college: item
                .get("kkxy")
                .and_then(val_str)
                .or_else(|| item.get("jgmc").and_then(val_str)),
            note,
            exam_number,
        });
    }

    if items.is_empty() && source_items.len() > unpublished {
        return Err("未能识别考试时间或课程，已保留上次安排，请核对教务系统".into());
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
    items.sort_by(|a, b| match (&a.starts_at, &b.starts_at) {
        (Some(left), Some(right)) => left.cmp(right),
        (Some(_), None) => Ordering::Less,
        (None, Some(_)) => Ordering::Greater,
        (None, None) => a.id.cmp(&b.id),
    });

    let mut ids = std::collections::HashSet::new();
    if items.iter().any(|i| !ids.insert(&i.id)) {
        return Err("考试记录重复，已保留上次安排".into());
    }
    let complete = source_items.len() == items.len() && unpublished == 0;
    Ok(ExamsListResponse {
        semester_label,
        items,
        last_synced_at: Some(synced_at),
        can_match_rescheduled: complete,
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
    pub(super) fn row_count(&self) -> usize {
        self.rows.len()
    }

    pub(super) fn push(
        &mut self,
        raw: &str,
        synced_at: String,
    ) -> Result<Option<ExamsListResponse>, String> {
        let root: Value = serde_json::from_str(raw)
            .map_err(|e| format!("解析教务考试安排 JSON 失败：{}", e))?;
        let page = exam_rows(&root)?;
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
        parse_exam_rows(&self.rows, synced_at).map(Some)
    }
}
