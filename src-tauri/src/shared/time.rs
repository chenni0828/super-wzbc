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

/// 毫秒级 ISO 8601 北京时间字符串，用于学习事件等需要同秒因果排序的场景。
pub fn now_iso_shanghai_ms() -> String {
    now_shanghai().to_rfc3339_opts(chrono::SecondsFormat::Millis, false)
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

/// 解析带年份的北京时间日期字符串（兼容 `YYYY-MM-DD HH:mm:ss.S`、`YYYY/MM/DD HH:mm` 等）为 ISO 8601 +08:00。
pub fn parse_shanghai_ymd_hms_to_iso(raw: &str) -> Option<String> {
    let dt = parse_shanghai_ymd_hms_dt(raw)?;
    Some(dt.format("%Y-%m-%dT%H:%M:%S+08:00").to_string())
}

fn parse_shanghai_ymd_hms_dt(raw: &str) -> Option<DateTime<FixedOffset>> {
    let normalized = raw.trim().replace('/', "-").replace('T', " ");
    let without_frac = normalized.split('.').next().unwrap_or(&normalized).trim();
    let naive = NaiveDateTime::parse_from_str(without_frac, "%Y-%m-%d %H:%M:%S")
        .or_else(|_| NaiveDateTime::parse_from_str(without_frac, "%Y-%m-%d %H:%M"))
        .ok()?;
    shanghai_offset().from_local_datetime(&naive).single()
}

fn parse_md_hms_parts(raw: &str) -> Option<(u32, u32, u32, u32, u32)> {
    let normalized = raw.trim().replace('/', "-");
    let mut parts = normalized.split_whitespace();
    let md = parts.next()?;
    let hm = parts.next()?;
    let mut md_it = md.split('-');
    let month: u32 = md_it.next()?.parse().ok()?;
    let day: u32 = md_it.next()?.parse().ok()?;
    if md_it.next().is_some() {
        return None;
    }
    let mut hm_it = hm.split(':');
    let hour: u32 = hm_it.next()?.parse().ok()?;
    let minute: u32 = hm_it.next()?.parse().ok()?;
    let second: u32 = hm_it
        .next()
        .and_then(|s| s.split('.').next())
        .and_then(|s| s.parse().ok())
        .unwrap_or(0);
    Some((month, day, hour, minute, second))
}

fn build_shanghai_dt(
    year: i32,
    month: u32,
    day: u32,
    hour: u32,
    minute: u32,
    second: u32,
) -> Option<DateTime<FixedOffset>> {
    let date = NaiveDate::from_ymd_opt(year, month, day)?;
    let naive = date.and_hms_opt(hour, minute, second)?;
    shanghai_offset().from_local_datetime(&naive).single()
}

/// 解析作业详情页时间（兼容带年份或无年份 `MM-DD HH:mm`），优先结合可选开始时间精确判断跨年，
/// 避免将上学期未交旧作业错误推算到次年未来。
pub fn parse_shanghai_md_hm_pair_end_to_iso(
    start_raw: Option<&str>,
    end_raw: &str,
    now: DateTime<FixedOffset>,
) -> Option<String> {
    if let Some(iso) = parse_shanghai_ymd_hms_to_iso(end_raw) {
        return Some(iso);
    }

    let (em, ed, eh, emin, esec) = parse_md_hms_parts(end_raw)?;

    if let Some(start_text) = start_raw.map(str::trim).filter(|s| !s.is_empty()) {
        // 情况 A：开始时间自带 4 位年份，结束时间省略年份
        if let Some(start_dt) = parse_shanghai_ymd_hms_dt(start_text) {
            let start_key = (
                start_dt.month(),
                start_dt.day(),
                chrono::Timelike::hour(&start_dt),
                chrono::Timelike::minute(&start_dt),
                chrono::Timelike::second(&start_dt),
            );
            let end_key = (em, ed, eh, emin, esec);
            let end_year = if end_key < start_key {
                start_dt.year() + 1
            } else {
                start_dt.year()
            };
            let end_dt = build_shanghai_dt(end_year, em, ed, eh, emin, esec)?;
            return Some(end_dt.format("%Y-%m-%dT%H:%M:%S+08:00").to_string());
        }

        // 情况 B：起止时间均为无年份 MM-DD HH:mm
        if let Some((sm, sd, sh, smin, ssec)) = parse_md_hms_parts(start_text) {
            let spans_year = (em, ed, eh, emin, esec) < (sm, sd, sh, smin, ssec);
            let year = now.year();

            if spans_year {
                let candidates = [year - 1, year];
                let mut best: Option<(i64, DateTime<FixedOffset>)> = None;
                for start_y in candidates {
                    let Some(s_dt) = build_shanghai_dt(start_y, sm, sd, sh, smin, ssec) else {
                        continue;
                    };
                    let Some(e_dt) = build_shanghai_dt(start_y + 1, em, ed, eh, emin, esec) else {
                        continue;
                    };
                    let dist = if now >= s_dt && now <= e_dt {
                        0
                    } else if now < s_dt {
                        s_dt.timestamp() - now.timestamp()
                    } else {
                        now.timestamp() - e_dt.timestamp()
                    };
                    if best.map(|(best_d, _)| dist < best_d).unwrap_or(true) {
                        best = Some((dist, e_dt));
                    }
                }
                if let Some((_, chosen)) = best {
                    return Some(chosen.format("%Y-%m-%dT%H:%M:%S+08:00").to_string());
                }
            } else {
                let mut chosen_year = year;
                if let Some(next_start) = build_shanghai_dt(year + 1, sm, sd, sh, smin, ssec) {
                    let delta = next_start.timestamp() - now.timestamp();
                    if (0..=60 * 86_400).contains(&delta) {
                        chosen_year = year + 1;
                    }
                }
                if chosen_year == year {
                    if let Some(curr_start) = build_shanghai_dt(year, sm, sd, sh, smin, ssec) {
                        if curr_start.timestamp() - now.timestamp() > 180 * 86_400 {
                            chosen_year = year - 1;
                        }
                    }
                }
                if let Some(end_dt) = build_shanghai_dt(chosen_year, em, ed, eh, emin, esec) {
                    return Some(end_dt.format("%Y-%m-%dT%H:%M:%S+08:00").to_string());
                }
            }
        }
    }

    parse_shanghai_md_hm_to_iso(end_raw, now)
}

/// 解析单个无年份作答/截止时间（`MM-DD HH:mm`），兼容带年份格式：
/// 仅当次年日期落在未来 90 天窗口内（典型年末看次年初）才跨年 +1；
/// 若当年日期落在未来超过 210 天（典型年初看上年末旧任务）则回退 -1 年；
/// 避免把上学期（如 5 月）未交作业在 12 月误推到明年。
pub fn parse_shanghai_md_hm_to_iso(
    raw: &str,
    now: DateTime<FixedOffset>,
) -> Option<String> {
    if let Some(iso) = parse_shanghai_ymd_hms_to_iso(raw) {
        return Some(iso);
    }

    let (month, day, hour, minute, second) = parse_md_hms_parts(raw)?;
    let year = now.year();

    if let Some(next_year_dt) = build_shanghai_dt(year + 1, month, day, hour, minute, second) {
        let delta = next_year_dt.timestamp() - now.timestamp();
        if delta > 0 && delta <= 90 * 86_400 {
            return Some(next_year_dt.format("%Y-%m-%dT%H:%M:%S+08:00").to_string());
        }
    }

    let mut candidate = build_shanghai_dt(year, month, day, hour, minute, second)?;
    if candidate.timestamp() - now.timestamp() > 210 * 86_400 {
        if let Some(prev_year_dt) = build_shanghai_dt(year - 1, month, day, hour, minute, second) {
            candidate = prev_year_dt;
        }
    }

    Some(candidate.format("%Y-%m-%dT%H:%M:%S+08:00").to_string())
}
