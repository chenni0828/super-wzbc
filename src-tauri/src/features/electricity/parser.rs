use crate::features::electricity::models::{
    ElectricityRechargeRecord, ElectricitySummary, ElectricityUsageRecord,
};
use serde_json::Value;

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

    Ok(ElectricityApiOutcome::Ok(ParsedUsagePayload {
        summary: ElectricitySummary {
            room_label,
            custom_room_alias: None,
            remaining_kwh: remaining_kwh.map(round2),
            avg_daily_kwh,
            estimated_days_left,
            total_used_kwh: total_used_kwh.map(round2),
            total_recharged_kwh: total_recharged_kwh.map(round2),
            latest_reading_date,
            tariff_cny_per_kwh: None,
            last_synced_at: Some(synced_at),
        },
        usage_records,
    }))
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

    let mut records = Vec::new();
    if let Some(date_map) = root.get("data").and_then(Value::as_object) {
        for (date_key, inner) in date_map {
            if let Some(rec_map) = inner.as_object() {
                for (rec_key, rec) in rec_map {
                    let id = rec
                        .get("RECID")
                        .and_then(val_str)
                        .unwrap_or_else(|| rec_key.clone());
                    let amount_cny = match rec.get("MONDEAL").and_then(val_f64) {
                        Some(v) => round2(v),
                        None => continue,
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
