use crate::features::schedule::models::{CourseItem, ScheduleSettings, UnscheduledCourseItem};
use chrono::NaiveDate;
use regex::Regex;
use scraper::{Html, Selector};
use serde_json::Value;
use std::collections::{BTreeSet, HashMap};
use std::sync::OnceLock;

#[derive(Debug, Clone)]
pub struct StudentProfileInfo {
    pub student_id: Option<String>,
    pub name: Option<String>,
    pub class_name: Option<String>,
    pub major_name: Option<String>,
    pub academic_year: Option<String>,
    pub academic_year_name: Option<String>,
    pub term_code: Option<String>,
    pub term_name: Option<String>,
}

#[derive(Debug, Clone)]
pub struct ParsedJwxtSchedule {
    pub profile: StudentProfileInfo,
    pub semester_label: Option<String>,
    pub courses: Vec<CourseItem>,
    pub unscheduled_courses: Vec<UnscheduledCourseItem>,
}

/// 解析正方教务 `zcd` 周数表达式，如：
/// `2-9周`、`2-5周,7-12周`、`2-16周(双)`、`3-11周(单)`、`第7周`、`10周`。
/// 解析失败返回空 Vec，不静默丢弃整条课程。
pub fn parse_zcd_weeks(raw: &str) -> Vec<u8> {
    static RE_RANGE: OnceLock<Regex> = OnceLock::new();
    static RE_SINGLE: OnceLock<Regex> = OnceLock::new();

    let re_range = RE_RANGE.get_or_init(|| {
        Regex::new(r"^(\d+)\s*-\s*(\d+)\s*周?(?:\((单|双)\)|（(单|双)）)?$")
            .expect("valid zcd range regex")
    });
    let re_single =
        RE_SINGLE.get_or_init(|| Regex::new(r"^第?(\d+)周?$").expect("valid zcd single regex"));

    let normalized = raw
        .replace('，', ",")
        .replace('、', ",")
        .replace('；', ",")
        .replace(';', ",");

    let mut weeks = BTreeSet::new();
    for segment in normalized.split(',') {
        let token = segment.trim();
        if token.is_empty() {
            continue;
        }
        if let Some(caps) = re_range.captures(token) {
            let start: u8 = match caps.get(1).and_then(|m| m.as_str().parse().ok()) {
                Some(v) if v >= 1 && v <= 30 => v,
                _ => continue,
            };
            let end: u8 = match caps.get(2).and_then(|m| m.as_str().parse().ok()) {
                Some(v) if v >= start && v <= 30 => v,
                _ => continue,
            };
            let parity = caps.get(3).or_else(|| caps.get(4)).map(|m| m.as_str());
            for week in start..=end {
                match parity {
                    Some("单") if week % 2 == 0 => continue,
                    Some("双") if week % 2 == 1 => continue,
                    _ => {
                        weeks.insert(week);
                    }
                }
            }
        } else if let Some(caps) = re_single.captures(token) {
            if let Some(week) = caps.get(1).and_then(|m| m.as_str().parse::<u8>().ok()) {
                if (1..=30).contains(&week) {
                    weeks.insert(week);
                }
            }
        }
    }

    weeks.into_iter().collect()
}

/// 解析节次范围，如 `1-4`、`5-6`、`1-4节` 或单数字 `3`。
pub fn parse_jcs_range(
    jcs: Option<&str>,
    jcor: Option<&str>,
    jc: Option<&str>,
) -> Option<(u8, u8)> {
    static RE_JCS: OnceLock<Regex> = OnceLock::new();
    let re = RE_JCS.get_or_init(|| Regex::new(r"(\d+)(?:\s*-\s*(\d+))?").expect("valid jcs regex"));

    for candidate in [jcs, jcor, jc].into_iter().flatten() {
        let trimmed = candidate.trim();
        if trimmed.is_empty() {
            continue;
        }
        if let Some(caps) = re.captures(trimmed) {
            let start: u8 = caps.get(1)?.as_str().parse().ok()?;
            let end: u8 = caps
                .get(2)
                .and_then(|m| m.as_str().parse().ok())
                .unwrap_or(start);
            if start >= 1 && end >= start && end <= 20 {
                return Some((start, end));
            }
        }
    }
    None
}

/// 按文档 §5.3 构造稳定课程 ID，保证刷新前后同一排课记录 ID 一致。
pub fn build_course_id(
    jxb_id: Option<&str>,
    kch: Option<&str>,
    jxbmc: Option<&str>,
    weekday: u8,
    jcs_raw: &str,
    zcd_raw: &str,
) -> String {
    let jxb = jxb_id.map(str::trim).unwrap_or("");
    if !jxb.is_empty() {
        format!("{}:{}:{}:{}", jxb, weekday, jcs_raw.trim(), zcd_raw.trim())
    } else {
        format!(
            "{}:{}:{}:{}:{}",
            kch.map(str::trim).unwrap_or("unknown"),
            jxbmc.map(str::trim).unwrap_or("unknown"),
            weekday,
            jcs_raw.trim(),
            zcd_raw.trim()
        )
    }
}

/// 根据用户初始化的学期时间轴计算当前周次（教务系统不提供开学日期与当前周）。
/// 支持按每周起始日（周一=1 / 周日=7）将开始上课日期与今天对齐到自然周起始后计算周差。
pub fn compute_current_week(settings: &ScheduleSettings, today: NaiveDate) -> Option<u8> {
    use chrono::{Datelike, Duration};

    if let Some(override_week) = settings.current_week_override {
        return Some(override_week);
    }
    let start_str = settings.semester_start_date.as_deref()?;
    let start = NaiveDate::parse_from_str(start_str.trim(), "%Y-%m-%d").ok()?;

    let week_start = |date: NaiveDate| -> NaiveDate {
        let offset = if settings.week_start_day == 7 {
            i64::from(date.weekday().num_days_from_sunday())
        } else {
            i64::from(date.weekday().num_days_from_monday())
        };
        date - Duration::days(offset)
    };

    let start_week_begin = week_start(start);
    let today_week_begin = week_start(today);
    let diff_days = (today_week_begin - start_week_begin).num_days();
    if diff_days < 0 {
        return Some(0);
    }
    let week = (diff_days / 7) + 1;
    Some(u8::try_from(week.min(255)).unwrap_or(255))
}

/// 从教务课表入口页 HTML 解析默认选中的 `#xnm`（学年）和 `#xqm`（学期代码）。
pub fn parse_default_term_from_html(html: &str) -> Option<(String, String)> {
    let doc = Html::parse_document(html);
    let sel_xnm = Selector::parse("#xnm option[selected]").ok()?;
    let sel_xqm = Selector::parse("#xqm option[selected]").ok()?;
    let xnm = doc
        .select(&sel_xnm)
        .next()
        .and_then(|el| el.value().attr("value"))
        .map(str::trim)
        .filter(|s| !s.is_empty())?
        .to_string();
    let xqm = doc
        .select(&sel_xqm)
        .next()
        .and_then(|el| el.value().attr("value"))
        .map(str::trim)
        .filter(|s| matches!(*s, "3" | "12" | "16"))?
        .to_string();
    Some((xnm, xqm))
}

/// 当未配置也无法从页面提取时，按自然日期兜底推算温州商学院当前学年与学期代码。
pub fn infer_term_by_date(today: NaiveDate) -> (String, String) {
    use chrono::Datelike;
    let year = today.year();
    let month = today.month();
    if month >= 9 {
        (year.to_string(), "3".to_string())
    } else if month == 1 {
        ((year - 1).to_string(), "3".to_string())
    } else {
        ((year - 1).to_string(), "12".to_string())
    }
}

pub const JWXT_TERM_UNAVAILABLE_MSG: &str = "教务系统提示当前学年学期不可查询课表";

/// 解析正方教务 `POST xskbcx_cxXsgrkb.html` 返回的完整课表 JSON。
pub fn parse_jwxt_schedule_json(raw: &str) -> Result<ParsedJwxtSchedule, String> {
    let root: Value =
        serde_json::from_str(raw).map_err(|e| format!("解析教务课表 JSON 失败：{}", e))?;

    if !root.is_object() {
        return Err("教务返回空值或异常结构，请检查学年学期".into());
    }
    if root.get("xnxqsfkz").and_then(val_to_string).as_deref() == Some("true") {
        return Err(JWXT_TERM_UNAVAILABLE_MSG.to_string());
    }

    let xsxx = root
        .get("xsxx")
        .filter(|v| v.is_object())
        .ok_or_else(|| "教务响应缺少 xsxx 学生信息".to_string())?;

    let profile = StudentProfileInfo {
        student_id: xsxx.get("XH").and_then(val_to_string),
        name: xsxx.get("XM").and_then(val_to_string),
        class_name: xsxx.get("BJMC").and_then(val_to_string),
        major_name: xsxx.get("ZYMC").and_then(val_to_string),
        academic_year: xsxx.get("XNM").and_then(val_to_string),
        academic_year_name: xsxx.get("XNMC").and_then(val_to_string),
        term_code: xsxx.get("XQM").and_then(val_to_string),
        term_name: xsxx.get("XQMMC").and_then(val_to_string),
    };

    let semester_label = match (&profile.academic_year_name, &profile.term_name) {
        (Some(xnmc), Some(xqmmc)) => Some(format!("{}学年第{}学期", xnmc, xqmmc)),
        _ => None,
    };

    // 构建课程类型标记图例映射（xsbjList：★->讲课、☆->实验 等）
    let mut legend: HashMap<String, String> = HashMap::new();
    if let Some(arr) = root.get("xsbjList").and_then(Value::as_array) {
        for item in arr {
            if let (Some(symbol), Some(label)) = (
                item.get("xslxbj").and_then(val_to_string),
                item.get("xsmc").and_then(val_to_string),
            ) {
                legend.insert(symbol, label);
            }
        }
    }

    if !root["kbList"].is_array() || !root["sjkList"].is_array() {
        return Err("教务课表列表不完整".into());
    }
    let mut courses = Vec::new();
    if let Some(kb_list) = root.get("kbList").and_then(Value::as_array) {
        for item in kb_list {
            let name = match item.get("kcmc").and_then(val_to_string) {
                Some(n) => n,
                None => continue,
            };
            let weekday: u8 = match item
                .get("xqj")
                .and_then(val_to_string)
                .and_then(|s| s.parse::<u8>().ok())
            {
                Some(d) if (1..=7).contains(&d) => d,
                _ => continue,
            };

            let jcs_str = item.get("jcs").and_then(val_to_string);
            let jcor_str = item.get("jcor").and_then(val_to_string);
            let jc_str = item.get("jc").and_then(val_to_string);
            let (start_section, end_section) =
                match parse_jcs_range(jcs_str.as_deref(), jcor_str.as_deref(), jc_str.as_deref()) {
                    Some(range) => range,
                    None => continue,
                };

            let zcd_str = item.get("zcd").and_then(val_to_string).unwrap_or_default();
            let weeks = parse_zcd_weeks(&zcd_str);
            let jxb_id = item.get("jxb_id").and_then(val_to_string);
            let kch = item.get("kch").and_then(val_to_string);
            let jxbmc = item.get("jxbmc").and_then(val_to_string);
            let jcs_for_id = &format!("{start_section}-{end_section}");
            let id = build_course_id(
                jxb_id.as_deref(),
                kch.as_deref(),
                jxbmc.as_deref(),
                weekday,
                jcs_for_id,
                &zcd_str,
            );

            let course_mark = item.get("xslxbj").and_then(val_to_string);
            let course_mark_label = course_mark
                .as_ref()
                .and_then(|sym| legend.get(sym).cloned());

            let campus = item.get("xqmc").and_then(val_to_string);
            let course_nature = item.get("kcxz").and_then(val_to_string);
            let credits = item.get("xf").and_then(val_to_string);
            let kcxszc = item.get("kcxszc").and_then(val_to_string);

            courses.push(CourseItem {
                id,
                name,
                teacher: item.get("xm").and_then(val_to_string),
                location: item.get("cdmc").and_then(val_to_string),
                campus,
                course_code: kch,
                course_mark,
                course_mark_label,
                credits,
                course_nature,
                teaching_class: jxbmc,
                weekday,
                start_section,
                end_section,
                weeks,
                weeks_text: if zcd_str.is_empty() {
                    None
                } else {
                    Some(zcd_str)
                },
                note: kcxszc,
            });
        }
    }

    let mut unscheduled_courses = Vec::new();
    if let Some(sjk_list) = root.get("sjkList").and_then(Value::as_array) {
        for (idx, item) in sjk_list.iter().enumerate() {
            let name = match item.get("kcmc").and_then(val_to_string) {
                Some(n) => n,
                None => continue,
            };
            let weeks_text = item.get("qsjsz").and_then(val_to_string);
            let teacher = item.get("jsxm").and_then(val_to_string);
            let description = item
                .get("qtkcgs")
                .and_then(val_to_string)
                .or_else(|| item.get("sjkcgs").and_then(val_to_string));
            unscheduled_courses.push(UnscheduledCourseItem {
                id: format!(
                    "sjk:{}:{}:{}",
                    idx,
                    name,
                    weeks_text.as_deref().unwrap_or("")
                ),
                name,
                teacher,
                weeks_text,
                credits: item.get("xf").and_then(val_to_string),
                campus: item.get("xqmc").and_then(val_to_string),
                category: item.get("kclb").and_then(val_to_string),
                description,
            });
        }
    }

    if courses.len() != root["kbList"].as_array().unwrap().len()
        || unscheduled_courses.len() != root["sjkList"].as_array().unwrap().len()
    {
        return Err("课表部分记录无法识别，已保留原数据".into());
    }
    Ok(ParsedJwxtSchedule {
        profile,
        semester_label,
        courses,
        unscheduled_courses,
    })
}

fn val_to_string(v: &Value) -> Option<String> {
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
        Value::Bool(b) => Some(b.to_string()),
        _ => None,
    }
}
