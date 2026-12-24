use crate::features::library_seat::models::{
    MySeatSnapshot, SeatDeskGroup, SeatItem, SeatStatus, SeatSubareaGroup, ServiceWindowStatus,
    ZoneSeatsSnapshot, SEAT_ATTENDANCE_TARGET_DAYS, SEAT_CYCLE_TOTAL_DAYS,
    SEAT_MAX_SAFE_ABSENCE_DAYS, SEAT_OPEN_WINDOW_LABEL,
};
use chrono::{DateTime, FixedOffset, Timelike};
use serde_json::Value;
use std::cmp::Ordering;

/// 有效楼层区域静态目录（严格排除 `测试区1楼` / `测试用勿选`）。
pub const VALID_LIBRARY_ZONES: &[(&str, &str)] = &[
    ("图书馆4楼", "图书馆"),
    ("图书馆3楼", "图书馆"),
    ("博闻楼4楼", "博闻楼"),
    ("博闻楼3楼", "博闻楼"),
    ("经世楼211", "经世楼"),
    ("经世楼212", "经世楼"),
];

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LibrarySeatApiOutcome<T> {
    Ok(T),
    /// `code == "2001"`：未登录或 `PHPSESSID` 失效
    SessionExpired,
    /// `code == "10003"`：目标座位已被他人预约
    SeatTaken(String),
    /// `code == "10007"`：目标座位已停用/不可用
    SeatUnavailable(String),
    /// HTTP 200 但返回 HTML 错误页（如 `1008 模块子操作缺失`）
    HtmlErrorPage(String),
    /// 其余服务端业务错误（保留原始 code + msg）
    BusinessError { code: String, msg: String },
}

/// 判断给定区域名或分区名是否属于校方测试区（必须显式排除，避免误选或无效轮询）。
pub fn is_excluded_test_area(zone: &str, subarea: Option<&str>) -> bool {
    let z = zone.trim();
    if z.is_empty() || z.contains("测试区") || z.contains("测试用") || z.contains("勿选") {
        return true;
    }
    if let Some(sub) = subarea {
        let s = sub.trim();
        if s.contains("测试用") || s.contains("勿选") || s.contains("测试区") {
            return true;
        }
    }
    false
}

/// 校验区域是否在允许的有效区域白名单内。
pub fn is_valid_library_zone(zone: &str) -> bool {
    let trimmed = zone.trim();
    !is_excluded_test_area(trimmed, None)
        && VALID_LIBRARY_ZONES
            .iter()
            .any(|(valid_zone, _)| *valid_zone == trimmed)
}

/// 根据区域名推断所属楼栋。
pub fn building_for_zone(zone: &str) -> &'static str {
    let trimmed = zone.trim();
    VALID_LIBRARY_ZONES
        .iter()
        .find(|(z, _)| *z == trimmed)
        .map(|(_, b)| *b)
        .unwrap_or("图书馆")
}

/// 按 Asia/Shanghai 本地时间精确到秒计算是否处于 07:00:00 ~ 21:00:00 预约与考勤开放窗口。
pub fn compute_service_window(now: DateTime<FixedOffset>) -> ServiceWindowStatus {
    let secs = now.hour() * 3600 + now.minute() * 60 + now.second();
    let is_open = (7 * 3600..=21 * 3600).contains(&secs);
    let current_time_shanghai = now.format("%H:%M").to_string();
    let hint = if is_open {
        "每日 07:00 ~ 21:00 开放预约与现场扫码考勤".to_string()
    } else if secs < 7 * 3600 {
        "当前尚未开放，每日 07:00 起开放预约与现场扫码考勤".to_string()
    } else {
        "今日 21:00 已结束预约与考勤，次日 07:00 恢复开放".to_string()
    };

    ServiceWindowStatus {
        is_open,
        window_label: SEAT_OPEN_WINDOW_LABEL.to_string(),
        current_time_shanghai,
        hint,
    }
}

/// 严格归一化并校验 `check_in_time`（防止 PHP/MySQL 返回 `"0"`、`"0000-00-00 00:00:00"`、`"null"` 等未签到占位被误判为已签到）。
pub fn normalize_check_in_time(raw: Option<String>) -> Option<String> {
    let text = raw?.trim().to_string();
    if text.is_empty() {
        return None;
    }

    let lower = text.to_ascii_lowercase();
    if matches!(
        lower.as_str(),
        "0" | "-1"
            | "null"
            | "none"
            | "nil"
            | "false"
            | "nan"
            | "-"
            | "--"
            | "00:00"
            | "00:00:00"
            | "未签到"
            | "暂无"
            | "无"
    ) {
        return None;
    }

    if lower.starts_with("0000-00-00") || lower.starts_with("1970-01-01") {
        return None;
    }

    // 正向校验形态 A：包含冒号的时间串（如 08:15、2026-12-14 08:15:20），且至少含有一位非零数字
    if text.contains(':') {
        let has_nonzero_digit = text.chars().any(|c| matches!(c, '1'..='9'));
        if has_nonzero_digit {
            return Some(text);
        }
        return None;
    }

    // 正向校验形态 B：有效 Unix 秒级/毫秒级时间戳（>= 1_000_000_000）
    if let Ok(ts) = text.parse::<u64>() {
        if ts >= 1_000_000_000 {
            return Some(text);
        }
    }

    None
}

fn compare_check_in_day(stamp: &str, synced_at: &str) -> Option<Ordering> {
    let zone = FixedOffset::east_opt(8 * 3600).unwrap();
    let sync = DateTime::parse_from_rfc3339(synced_at).ok()?;
    let day = sync.with_timezone(&zone).date_naive();
    if let Ok(dt) = DateTime::parse_from_rfc3339(stamp) {
        return Some(dt.with_timezone(&zone).date_naive().cmp(&day));
    }
    if let Ok(n) = stamp.parse::<i64>() {
        let ms = match stamp.len() {
            10 => n * 1000,
            13 => n,
            _ => return None,
        };
        return DateTime::from_timestamp_millis(ms)
            .map(|dt| dt.with_timezone(&zone).date_naive().cmp(&day));
    }
    for fmt in ["%H:%M", "%H:%M:%S"] {
        if chrono::NaiveTime::parse_from_str(stamp, fmt).is_ok() {
            return Some(Ordering::Equal);
        }
        if let Ok(dt) = chrono::NaiveDateTime::parse_from_str(stamp, &format!("%Y-%m-%d {fmt}")) {
            return Some(dt.date().cmp(&day));
        }
    }
    None
}

pub fn empty_my_seat(last_synced_at: Option<String>) -> MySeatSnapshot {
    MySeatSnapshot {
        has_seat: false,
        zone: None,
        subarea: None,
        seat_number: None,
        seat_label: None,
        seat_id: None,
        start_time: None,
        days_since_start: None,
        total_attendance_days: None,
        absence_days: None,
        remaining_absence_quota: None,
        attendance_target_days: SEAT_ATTENDANCE_TARGET_DAYS,
        cycle_total_days: SEAT_CYCLE_TOTAL_DAYS,
        check_in_time: None,
        checked_in_today: false,
        last_synced_at,
    }
}

/// JSON 响应前置守卫：服务端在 `act` 缺失或异常时返回 HTTP 200 + HTML 错误页（`1008 模块子操作缺失`），
/// 必须先校验首字符是否为 `{` 再解析 JSON。
fn parse_json_envelope(raw: &str) -> Result<Result<Value, LibrarySeatApiOutcome<()>>, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("图书馆座位接口返回空响应".to_string());
    }
    if !trimmed.starts_with('{') {
        let compact = trimmed.replace('\r', " ").replace('\n', " ");
        if compact.contains("1008") || compact.contains("模块子操作缺失") {
            return Ok(Err(LibrarySeatApiOutcome::HtmlErrorPage(
                "座位服务返回 1008（模块子操作缺失），请勿重试并检查请求参数".to_string(),
            )));
        }
        if crate::shared::school::active_school_manifest().is_cas_redirect_url(&compact)
            || compact.contains("未登录")
            || compact.contains("auth2")
        {
            return Ok(Err(LibrarySeatApiOutcome::SessionExpired));
        }
        return Ok(Err(LibrarySeatApiOutcome::HtmlErrorPage(
            "座位服务返回了非 JSON 页面（可能系统维护或接口改版）".to_string(),
        )));
    }

    let root: Value =
        serde_json::from_str(trimmed).map_err(|e| format!("解析座位接口 JSON 失败：{}", e))?;

    if let Some(err) = check_seat_status_code(&root) {
        return Ok(Err(err));
    }

    Ok(Ok(root))
}

fn check_seat_status_code(root: &Value) -> Option<LibrarySeatApiOutcome<()>> {
    let code = root.get("code").and_then(val_str).unwrap_or_default();
    let msg = root
        .get("msg")
        .and_then(val_str)
        .unwrap_or_else(|| "未知响应".to_string());

    match code.as_str() {
        "0" => None,
        "2001" => Some(LibrarySeatApiOutcome::SessionExpired),
        "10003" => Some(LibrarySeatApiOutcome::SeatTaken(msg)),
        "10007" => Some(LibrarySeatApiOutcome::SeatUnavailable(msg)),
        other => Some(LibrarySeatApiOutcome::BusinessError {
            code: other.to_string(),
            msg,
        }),
    }
}

fn map_err_outcome<T>(err: LibrarySeatApiOutcome<()>) -> LibrarySeatApiOutcome<T> {
    match err {
        LibrarySeatApiOutcome::Ok(()) => unreachable!("only maps non-ok outcome"),
        LibrarySeatApiOutcome::SessionExpired => LibrarySeatApiOutcome::SessionExpired,
        LibrarySeatApiOutcome::SeatTaken(m) => LibrarySeatApiOutcome::SeatTaken(m),
        LibrarySeatApiOutcome::SeatUnavailable(m) => LibrarySeatApiOutcome::SeatUnavailable(m),
        LibrarySeatApiOutcome::HtmlErrorPage(m) => LibrarySeatApiOutcome::HtmlErrorPage(m),
        LibrarySeatApiOutcome::BusinessError { code, msg } => {
            LibrarySeatApiOutcome::BusinessError { code, msg }
        }
    }
}

/// 解析 `act=读取我的座位`（以及写操作成功时若返回同结构 `data`）的响应。
/// 宽容兼容字符串/数字字段与空串；不落盘 `user_account` / `user_name` 敏感信息。
pub fn parse_my_seat_response(
    raw: &str,
    synced_at: String,
) -> Result<LibrarySeatApiOutcome<MySeatSnapshot>, String> {
    let root = match parse_json_envelope(raw)? {
        Ok(v) => v,
        Err(err) => return Ok(map_err_outcome(err)),
    };

    let data = root.get("data").and_then(Value::as_object);
    let Some(map) = data else {
        return Ok(LibrarySeatApiOutcome::Ok(empty_my_seat(Some(synced_at))));
    };

    let zone = map.get("zone").and_then(val_str);
    let subarea = map.get("subarea").and_then(val_str);
    let seat_number = map.get("seat_number").and_then(val_str);
    let seat_id = map.get("seat_id").and_then(val_str);
    let start_time = map.get("start_time").and_then(val_str);
    let days_since_start = map.get("days_since_start").and_then(val_u32);
    let total_attendance_days = map.get("total_attendance_days").and_then(val_u32);
    let absence_days = map.get("absence_days").and_then(val_u32);
    let check_in_time = normalize_check_in_time(
        map.get("sign_in_time")
            .and_then(val_str)
            .or_else(|| map.get("check_in_time").and_then(val_str)),
    );

    let has_seat = zone.is_some() || subarea.is_some() || seat_number.is_some();
    if !has_seat {
        return Ok(LibrarySeatApiOutcome::Ok(empty_my_seat(Some(synced_at))));
    }

    let seat_label = format_seat_label(
        zone.as_deref(),
        subarea.as_deref(),
        seat_number.as_deref(),
    );
    let remaining_absence_quota =
        absence_days.map(|abs| SEAT_MAX_SAFE_ABSENCE_DAYS.saturating_sub(abs));
    let check_in_day = check_in_time
        .as_deref()
        .and_then(|stamp| compare_check_in_day(stamp, &synced_at));
    let checked_in_today = check_in_day == Some(Ordering::Equal);
    // 日期已明确是过去时，本次同步已确认今日未签到。
    let check_in_time = check_in_time.filter(|_| check_in_day != Some(Ordering::Less));

    Ok(LibrarySeatApiOutcome::Ok(MySeatSnapshot {
        has_seat: true,
        zone,
        subarea,
        seat_number,
        seat_label,
        seat_id,
        start_time,
        days_since_start,
        total_attendance_days,
        absence_days,
        remaining_absence_quota,
        attendance_target_days: SEAT_ATTENDANCE_TARGET_DAYS,
        cycle_total_days: SEAT_CYCLE_TOTAL_DAYS,
        check_in_time,
        checked_in_today,
        last_synced_at: Some(synced_at),
    }))
}

/// 解析 `act=读取座位信息&zone=<区域>` 的三级嵌套响应：`分区 -> 桌号 -> 座位数组`。
/// - 自动过滤 `测试区1楼` / `测试用勿选`；
/// - 桌号按数值升序，桌内座位按座位号数值升序（修正服务端 `004,003,002,001` 倒序）。
pub fn parse_zone_seats_response(
    raw: &str,
    requested_zone: &str,
    fetched_at: String,
) -> Result<LibrarySeatApiOutcome<ZoneSeatsSnapshot>, String> {
    let root = match parse_json_envelope(raw)? {
        Ok(v) => v,
        Err(err) => return Ok(map_err_outcome(err)),
    };

    let zone_name = requested_zone.trim().to_string();
    let mut building = building_for_zone(&zone_name).to_string();
    let mut subareas: Vec<SeatSubareaGroup> = Vec::new();
    let mut zone_available: u32 = 0;
    let mut zone_total: u32 = 0;

    if let Some(subarea_map) = root.get("data").and_then(Value::as_object) {
        for (subarea_key, desks_val) in subarea_map {
            if is_excluded_test_area(&zone_name, Some(subarea_key)) {
                continue;
            }
            let Some(desk_map) = desks_val.as_object() else {
                continue;
            };

            let mut desks: Vec<SeatDeskGroup> = Vec::new();
            let mut sub_available: u32 = 0;
            let mut sub_total: u32 = 0;

            for (desk_key, seats_val) in desk_map {
                let Some(arr) = seats_val.as_array() else {
                    continue;
                };
                let mut seats: Vec<SeatItem> = Vec::with_capacity(arr.len());
                for item in arr {
                    let Some(seat_id) = item.get("seat_id").and_then(val_str) else {
                        continue;
                    };
                    let item_zone = item
                        .get("zone")
                        .and_then(val_str)
                        .unwrap_or_else(|| zone_name.clone());
                    let item_subarea = item
                        .get("subarea")
                        .and_then(val_str)
                        .unwrap_or_else(|| subarea_key.clone());
                    if is_excluded_test_area(&item_zone, Some(&item_subarea)) {
                        continue;
                    }
                    let item_building = item
                        .get("building")
                        .and_then(val_str)
                        .unwrap_or_else(|| building.clone());
                    if !item_building.is_empty() {
                        building = item_building.clone();
                    }
                    let desk = item
                        .get("desk")
                        .and_then(val_str)
                        .unwrap_or_else(|| desk_key.clone());
                    let seat_number = item
                        .get("seat_number")
                        .and_then(val_str)
                        .unwrap_or_default();
                    let status = parse_seat_status(item.get("seat_status").and_then(val_str));

                    seats.push(SeatItem {
                        seat_id,
                        building: item_building,
                        zone: item_zone,
                        subarea: item_subarea,
                        desk,
                        seat_number,
                        status,
                    });
                }

                if seats.is_empty() {
                    continue;
                }

                seats.sort_by(|a, b| {
                    compare_numeric_str(&a.seat_number, &b.seat_number)
                        .then_with(|| compare_numeric_str(&a.seat_id, &b.seat_id))
                });

                let desk_available = seats
                    .iter()
                    .filter(|s| s.status == SeatStatus::Available)
                    .count() as u32;
                let desk_total = seats.len() as u32;
                sub_available = sub_available.saturating_add(desk_available);
                sub_total = sub_total.saturating_add(desk_total);

                desks.push(SeatDeskGroup {
                    desk: desk_key.clone(),
                    seats,
                    available_count: desk_available,
                    total_count: desk_total,
                });
            }

            desks.sort_by(|a, b| compare_numeric_str(&a.desk, &b.desk));

            if !desks.is_empty() {
                zone_available = zone_available.saturating_add(sub_available);
                zone_total = zone_total.saturating_add(sub_total);
                subareas.push(SeatSubareaGroup {
                    subarea: subarea_key.clone(),
                    desks,
                    available_count: sub_available,
                    total_count: sub_total,
                });
            }
        }
    }

    subareas.sort_by(|a, b| a.subarea.cmp(&b.subarea));

    Ok(LibrarySeatApiOutcome::Ok(ZoneSeatsSnapshot {
        zone: zone_name,
        building,
        subareas,
        available_count: zone_available,
        total_count: zone_total,
        fetched_at,
    }))
}

/// 解析写操作（`预约座位` / `取消预约`）的响应；成功时附带宽容解析后的 `MySeatSnapshot`（若服务端返回 `data`）。
pub fn parse_seat_action_response(
    raw: &str,
    synced_at: String,
) -> Result<LibrarySeatApiOutcome<(String, Option<MySeatSnapshot>)>, String> {
    let root = match parse_json_envelope(raw)? {
        Ok(v) => v,
        Err(err) => return Ok(map_err_outcome(err)),
    };

    let msg = root
        .get("msg")
        .and_then(val_str)
        .unwrap_or_else(|| "操作成功".to_string());

    let parsed_seat = if root.get("data").and_then(Value::as_object).is_some() {
        match parse_my_seat_response(raw, synced_at)? {
            LibrarySeatApiOutcome::Ok(seat) => Some(seat),
            _ => None,
        }
    } else {
        None
    };

    Ok(LibrarySeatApiOutcome::Ok((msg, parsed_seat)))
}

pub fn format_seat_label(
    zone: Option<&str>,
    subarea: Option<&str>,
    seat_number: Option<&str>,
) -> Option<String> {
    let mut parts: Vec<&str> = Vec::with_capacity(3);
    if let Some(z) = zone.map(str::trim).filter(|s| !s.is_empty()) {
        parts.push(z);
    }
    if let Some(s) = subarea.map(str::trim).filter(|s| !s.is_empty()) {
        parts.push(s);
    }
    if let Some(n) = seat_number.map(str::trim).filter(|s| !s.is_empty()) {
        parts.push(n);
    }
    if parts.is_empty() {
        None
    } else {
        Some(parts.join(" · "))
    }
}

fn parse_seat_status(raw: Option<String>) -> SeatStatus {
    match raw.as_deref() {
        Some("0") => SeatStatus::Unavailable,
        Some("1") => SeatStatus::Available,
        Some("2") => SeatStatus::Occupied,
        Some("3") => SeatStatus::Mine,
        _ => SeatStatus::Unknown,
    }
}

pub(crate) fn compare_numeric_str(a: &str, b: &str) -> Ordering {
    match (a.trim().parse::<u64>(), b.trim().parse::<u64>()) {
        (Ok(na), Ok(nb)) => na.cmp(&nb).then_with(|| a.cmp(b)),
        _ => a.cmp(b),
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

fn val_u32(v: &Value) -> Option<u32> {
    match v {
        Value::Number(n) => n.as_u64().and_then(|u| u32::try_from(u).ok()),
        Value::String(s) => s.trim().parse::<u32>().ok(),
        _ => None,
    }
}
