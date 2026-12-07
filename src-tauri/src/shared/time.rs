use chrono::{DateTime, Datelike, FixedOffset, NaiveDate, NaiveDateTime, TimeZone, Utc};

const SHANGHAI_OFFSET_SECS: i32 = 8 * 3600;

pub fn shanghai_offset() -> FixedOffset {
    FixedOffset::east_opt(SHANGHAI_OFFSET_SECS).expect("valid +08:00 offset")
}

pub fn now_shanghai() -> DateTime<FixedOffset> {
    Utc::now().with_timezone(&shanghai_offset())
}

pub fn now_shanghai_ms() -> i64 {
    Utc::now().timestamp_millis()
}

pub fn now_iso_shanghai() -> String {
    now_shanghai().format("%Y-%m-%dT%H:%M:%S+08:00").to_string()
}

pub fn today_shanghai() -> NaiveDate {
    now_shanghai().date_naive()
}

pub fn unix_ms_to_iso_shanghai(ms: i64) -> Option<String> {
    let dt = DateTime::<Utc>::from_timestamp_millis(ms)?;
    Some(
        dt.with_timezone(&shanghai_offset())
            .format("%Y-%m-%dT%H:%M:%S+08:00")
            .to_string(),
    )
}

/// 解析 ISO 8601 字符串为 Unix 毫秒时间戳。
pub fn parse_iso_to_ms(iso: &str) -> Option<i64> {
    DateTime::parse_from_rfc3339(iso.trim())
        .ok()
        .map(|dt| dt.timestamp_millis())
}

/// 解析学习通考试 onclick 第 4 参数（形如 `2026-12-21 10:09:13.0` 或 `2026-12-21 10:09:13`）为 ISO 8601 +08:00。
pub fn parse_shanghai_ymd_hms_to_iso(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    let without_frac = trimmed.split('.').next().unwrap_or(trimmed).trim();
    let naive = NaiveDateTime::parse_from_str(without_frac, "%Y-%m-%d %H:%M:%S")
        .or_else(|_| NaiveDateTime::parse_from_str(without_frac, "%Y-%m-%d %H:%M"))
        .ok()?;
    let dt = shanghai_offset().from_local_datetime(&naive).single()?;
    Some(dt.format("%Y-%m-%dT%H:%M:%S+08:00").to_string())
}

/// 解析作业详情页无年份作答时间（`MM-DD HH:mm`），按学习通接口参考 §5.4 补全年份：
/// 若补全后的时间比当前时间早 6 个月以上，则按跨年处理（+1 年）。
pub fn parse_shanghai_md_hm_to_iso(
    raw: &str,
    now: DateTime<FixedOffset>,
) -> Option<String> {
    let trimmed = raw.trim();
    let mut parts = trimmed.split_whitespace();
    let md = parts.next()?;
    let hm = parts.next()?;
    let mut md_it = md.split('-');
    let month: u32 = md_it.next()?.parse().ok()?;
    let day: u32 = md_it.next()?.parse().ok()?;
    let mut hm_it = hm.split(':');
    let hour: u32 = hm_it.next()?.parse().ok()?;
    let minute: u32 = hm_it.next()?.parse().ok()?;

    let mut year = now.year();
    let build_dt = |y: i32| -> Option<DateTime<FixedOffset>> {
        let date = NaiveDate::from_ymd_opt(y, month, day)?;
        let naive = date.and_hms_opt(hour, minute, 0)?;
        shanghai_offset().from_local_datetime(&naive).single()
    };

    let mut candidate = build_dt(year)?;
    let six_months_secs = 180 * 86_400;
    if now.timestamp() - candidate.timestamp() > six_months_secs {
        year += 1;
        if let Some(next_year) = build_dt(year) {
            candidate = next_year;
        }
    }

    Some(candidate.format("%Y-%m-%dT%H:%M:%S+08:00").to_string())
}
