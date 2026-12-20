use crate::features::electricity::models::{
    ElectricityRechargeRecord, ElectricitySummary, ElectricityUsageRecord,
};
use crate::shared::time::{parse_iso_to_ms, shanghai_offset, unix_ms_to_iso_shanghai};
use chrono::{Duration, NaiveDate, TimeZone};
use serde_json::Value;

const DAY_MS_F64: f64 = 86_400_000.0;
const MAX_PREDICTION_DAYS: f64 = 3650.0;

#[derive(Debug, Clone)]
pub enum ElectricityApiOutcome<T> {
    Ok(T),
    SessionExpired,
    BusinessError(String),
}

#[derive(Debug, Clone)]
pub struct ParsedUsagePayload {
    pub summary: ElectricitySummary,
    pub usage_records: Vec<ElectricityUsageRecord>,
}

/// 解析电费用电查询接口（`act=查看用电&page=1&bh=`）响应。
pub fn parse_usage_response(
    raw: &str,
    synced_at: String,
) -> Result<ElectricityApiOutcome<ParsedUsagePayload>, String> {
    let root: Value = serde_json::from_str(raw)
        .map_err(|e| format!("解析电费用电 JSON 失败：{}", e))?;

    if let Some(err_outcome) = check_elec_status(&root) {
        return Ok(err_outcome);
    }

    let mut day_entries: Vec<(String, &Value)> = Vec::new();
    if let Some(map) = root.get("data").and_then(Value::as_object) {
        for (key_date, val) in map {
            let pdate = val
                .get("pdate")
                .and_then(val_str)
                .unwrap_or_else(|| key_date.clone());
            day_entries.push((pdate, val));
        }
    }

    // 按日期降序排列，第 0 条为最新结算日
    day_entries.sort_by(|a, b| b.0.cmp(&a.0));

    let mut usage_records = Vec::new();
    let mut recent_out_values: Vec<f64> = Vec::new();

    for (pdate, item) in &day_entries {
        let outelec = item.get("outelec").and_then(val_f64).unwrap_or(0.0);
        let inelec = item.get("inelec").and_then(val_f64).unwrap_or(0.0);
        let nowelec = item.get("nowelec").and_then(val_f64).unwrap_or(0.0);

        if recent_out_values.len() < 7 {
            recent_out_values.push(outelec);
        }

        if inelec > 0.0 {
            usage_records.push(ElectricityUsageRecord {
                id: format!("recharge-{}", pdate),
                date: pdate.clone(),
                kind: "recharge".to_string(),
                delta_kwh: round2(inelec),
                balance_after_kwh: round2(nowelec),
            });
        }

        usage_records.push(ElectricityUsageRecord {
            id: format!("usage-{}", pdate),
            date: pdate.clone(),
            kind: "usage".to_string(),
            delta_kwh: round2(-outelec),
            balance_after_kwh: round2(nowelec),
        });
    }

    let latest = day_entries.first();
    let room_label = latest.and_then(|(_, v)| v.get("dorm").and_then(val_str));
    let remaining_kwh = latest.and_then(|(_, v)| v.get("nowelec").and_then(val_f64));
    let total_used_kwh = latest.and_then(|(_, v)| v.get("allused").and_then(val_f64));
    let total_recharged_kwh = latest.and_then(|(_, v)| v.get("allin").and_then(val_f64));
    let latest_reading_date = latest.map(|(d, _)| d.clone());

    let avg_daily_kwh = if !recent_out_values.is_empty() {
        let sum: f64 = recent_out_values.iter().sum();
        Some(round2(sum / (recent_out_values.len() as f64)))
    } else {
        None
    };

    let estimated_days_left = match (remaining_kwh, avg_daily_kwh) {
        (Some(rem), Some(avg)) if avg > 0.0 && rem >= 0.0 => Some((rem / avg).floor() as u32),
        _ => None,
    };

    let rounded_remaining = remaining_kwh.map(round2);
    let predicted_depletion_at = compute_predicted_depletion_at(
        rounded_remaining,
        avg_daily_kwh,
        latest_reading_date.as_deref(),
        Some(synced_at.as_str()),
    );

    Ok(ElectricityApiOutcome::Ok(ParsedUsagePayload {
        summary: ElectricitySummary {
            room_label,
            custom_room_alias: None,
            remaining_kwh: rounded_remaining,
            avg_daily_kwh,
            estimated_days_left,
            predicted_depletion_at,
            total_used_kwh: total_used_kwh.map(round2),
            total_recharged_kwh: total_recharged_kwh.map(round2),
            latest_reading_date,
            tariff_cny_per_kwh: None,
            last_synced_at: Some(synced_at),
        },
        usage_records,
    }))
}

/// 解析电费离线推算的基准锚点（Unix 毫秒，Asia/Shanghai）：
/// - 电控接口 `pdate` 为已结算日，其日终结算边界为次日 `00:00:00+08:00`；
/// - 若同时存在 `last_synced_at`，取两者较小值，确保重复刷新旧账单不顺延、当日盘中读数不落到未来；
/// - 若缺失 `latest_reading_date`，回退使用 `last_synced_at`。
pub fn resolve_electricity_anchor_ms(
    latest_reading_date: Option<&str>,
    last_synced_at: Option<&str>,
) -> Option<i64> {
    let reading_end_ms = latest_reading_date.and_then(|raw| {
        let date = NaiveDate::parse_from_str(raw.trim(), "%Y-%m-%d").ok()?;
        let next_day = date.checked_add_signed(Duration::days(1))?;
        let naive = next_day.and_hms_opt(0, 0, 0)?;
        shanghai_offset()
            .from_local_datetime(&naive)
            .single()
            .map(|dt| dt.timestamp_millis())
    });
    let synced_ms = last_synced_at.and_then(parse_iso_to_ms);

    match (reading_end_ms, synced_ms) {
        (Some(r), Some(s)) => Some(r.min(s)),
        (Some(r), None) => Some(r),
        (None, Some(s)) => Some(s),
        (None, None) => None,
    }
}

/// 基于最新剩余电量、近 7 日均耗与结算锚点推算预计耗尽时间戳（Unix 毫秒）。
pub fn compute_predicted_depletion_ms(
    remaining_kwh: Option<f64>,
    avg_daily_kwh: Option<f64>,
    latest_reading_date: Option<&str>,
    last_synced_at: Option<&str>,
) -> Option<i64> {
    let rem = remaining_kwh?;
    let avg = avg_daily_kwh?;
    if !rem.is_finite() || !avg.is_finite() || avg <= 0.0 {
        return None;
    }
    let anchor_ms = resolve_electricity_anchor_ms(latest_reading_date, last_synced_at)?;
    if rem <= 0.0 {
        return Some(anchor_ms);
    }
    let days = (rem / avg).min(MAX_PREDICTION_DAYS);
    let duration_ms = (days * DAY_MS_F64).round() as i64;
    Some(anchor_ms.saturating_add(duration_ms))
}

/// 推算预计耗尽的绝对 ISO 8601 字符串（`+08:00`）。
pub fn compute_predicted_depletion_at(
    remaining_kwh: Option<f64>,
    avg_daily_kwh: Option<f64>,
    latest_reading_date: Option<&str>,
    last_synced_at: Option<&str>,
) -> Option<String> {
    compute_predicted_depletion_ms(
        remaining_kwh,
        avg_daily_kwh,
        latest_reading_date,
        last_synced_at,
    )
    .and_then(unix_ms_to_iso_shanghai)
}

/// 基于指定时钟 `now_ms` 实时计算离线剩余整天数（耗尽返回 `Some(0)`）。
pub fn compute_live_estimated_days_left(summary: &ElectricitySummary, now_ms: i64) -> Option<u32> {
    let depletion_ms = summary
        .predicted_depletion_at
        .as_deref()
        .and_then(parse_iso_to_ms)
        .or_else(|| {
            compute_predicted_depletion_ms(
                summary.remaining_kwh,
                summary.avg_daily_kwh,
                summary.latest_reading_date.as_deref(),
                summary.last_synced_at.as_deref(),
            )
        })?;

    let anchor_ms = resolve_electricity_anchor_ms(
        summary.latest_reading_date.as_deref(),
        summary.last_synced_at.as_deref(),
    );
    let effective_now_ms = match anchor_ms {
        Some(a) => now_ms.max(a),
        None => now_ms,
    };

    let diff_ms = depletion_ms.saturating_sub(effective_now_ms);
    if diff_ms <= 0 {
        Some(0)
    } else {
        Some(((diff_ms as f64) / DAY_MS_F64).floor() as u32)
    }
}

/// 补齐旧缓存中可能缺失的 `predicted_depletion_at`，并按当前时钟动态刷新 `estimated_days_left`。
pub fn hydrate_summary_prediction(summary: &mut ElectricitySummary, now_ms: i64) {
    if summary.predicted_depletion_at.is_none() {
        summary.predicted_depletion_at = compute_predicted_depletion_at(
            summary.remaining_kwh,
            summary.avg_daily_kwh,
            summary.latest_reading_date.as_deref(),
            summary.last_synced_at.as_deref(),
        );
    }
    if let Some(live_days) = compute_live_estimated_days_left(summary, now_ms) {
        summary.estimated_days_left = Some(live_days);
    } else if summary.avg_daily_kwh.map(|v| v <= 0.0).unwrap_or(false) {
        summary.estimated_days_left = None;
    }
}

/// 解析电费充值查询单页响应（`act=查看更多记录&page=N`），返回独立人民币充值记录列表。
pub fn parse_recharge_page(
    raw: &str,
) -> Result<ElectricityApiOutcome<Vec<ElectricityRechargeRecord>>, String> {
    let root: Value = serde_json::from_str(raw)
        .map_err(|e| format!("解析电费充值 JSON 失败：{}", e))?;

    if let Some(err_outcome) = check_elec_status(&root) {
        return Ok(err_outcome);
    }

    let data = root.get("data").ok_or("缺少充值数据")?;
    if !data.is_object() && !data.as_array().is_some_and(Vec::is_empty) {
        return Err("充值数据格式异常".into());
    }
    let mut records = Vec::new();
    if let Some(date_map) = root.get("data").and_then(Value::as_object) {
        for (date_key, inner) in date_map {
            {
                let rec_map = inner.as_object().ok_or("充值明细格式异常")?;
                for (rec_key, rec) in rec_map {
                    let id = rec
                        .get("RECID")
                        .and_then(val_str)
                        .unwrap_or_else(|| rec_key.clone());
                    let amount_cny = match rec.get("MONDEAL").and_then(val_f64) {
                        Some(v) => round2(v),
                        None => return Err("充值金额缺失".into()),
                    };
                    let cdate = rec
                        .get("CDATE")
                        .and_then(val_str)
                        .unwrap_or_else(|| date_key.clone());
                    let ctime = rec.get("CTIME").and_then(val_str).unwrap_or_default();
                    let timestamp = if ctime.is_empty() {
                        cdate
                    } else {
                        format!("{} {}", cdate, ctime)
                    };
                    let room = rec
                        .get("ROOM")
                        .and_then(val_str)
                        .unwrap_or_else(|| "--".to_string());
                    let status_raw = rec
                        .get("STATUS")
                        .and_then(val_str)
                        .unwrap_or_default()
                        .to_ascii_lowercase();
                    let status = if status_raw == "y" {
                        "completed".to_string()
                    } else if status_raw == "n" {
                        "pending".to_string()
                    } else {
                        status_raw
                    };

                    records.push(ElectricityRechargeRecord {
                        id,
                        timestamp,
                        amount_cny,
                        room,
                        status,
                    });
                }
            }
        }
    }

    Ok(ElectricityApiOutcome::Ok(records))
}

fn check_elec_status<T>(root: &Value) -> Option<ElectricityApiOutcome<T>> {
    let code = root.get("code").and_then(val_str).unwrap_or_default();
    match code.as_str() {
        "0" => None,
        "2001" => Some(ElectricityApiOutcome::SessionExpired),
        "10000" => Some(ElectricityApiOutcome::BusinessError(
            "电控系统提示：一卡通账号不存在（10000）".to_string(),
        )),
        "10001" => Some(ElectricityApiOutcome::BusinessError(
            "电控系统提示：宿舍信息不存在（10001）".to_string(),
        )),
        "10002" => Some(ElectricityApiOutcome::BusinessError(
            "电控系统提示：没有对应的寝室信息（10002）".to_string(),
        )),
        other => {
            let msg = root
                .get("msg")
                .and_then(val_str)
                .unwrap_or_else(|| "未知错误".to_string());
            Some(ElectricityApiOutcome::BusinessError(format!(
                "电费服务返回异常（code={}）：{}",
                other, msg
            )))
        }
    }
}

fn round2(val: f64) -> f64 {
    (val * 100.0).round() / 100.0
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

fn val_f64(v: &Value) -> Option<f64> {
    match v {
        Value::Number(n) => n.as_f64(),
        Value::String(s) => s.trim().parse::<f64>().ok(),
        _ => None,
    }
}
