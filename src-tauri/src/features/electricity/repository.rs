use crate::features::electricity::models::{
    ElectricityDetail, ElectricityPreferencesInput, ElectricityRechargeRecord, ElectricitySummary,
    ElectricityUsageRecord,
};
use crate::shared::db::{active_owner_space_id, Database};
use crate::shared::time::now_iso_shanghai;
use rusqlite::{params, Connection, OptionalExtension, Transaction};
use serde::{Deserialize, Serialize};

/// Layer B 云端可同步的脱敏电费摘要（严禁包含 `room_label` 寝室房间号或人民币充值记录）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SanitizedElectricitySnapshot {
    pub remaining_kwh: Option<f64>,
    pub avg_daily_kwh: Option<f64>,
    pub estimated_days_left: Option<u32>,
    pub predicted_depletion_at: Option<String>,
    pub total_used_kwh: Option<f64>,
    pub latest_reading_date: Option<String>,
    pub last_synced_at: Option<String>,
}

pub fn load_preferences_on_conn(
    conn: &Connection,
) -> Result<Option<ElectricityPreferencesInput>, String> {
    conn.query_row(
        "SELECT custom_room_alias, tariff_cny_per_kwh
         FROM electricity_preferences
         WHERE id = 1",
        [],
        |row| {
            Ok(ElectricityPreferencesInput {
                custom_room_alias: row.get(0)?,
                tariff_cny_per_kwh: row.get(1)?,
            })
        },
    )
    .optional()
    .map_err(|e| format!("读取电费偏好设置失败：{}", e))
}

pub fn save_preferences_on_tx(
    tx: &Transaction<'_>,
    prefs: &ElectricityPreferencesInput,
) -> Result<(), String> {
    let now = now_iso_shanghai();
    tx.execute(
        "INSERT INTO electricity_preferences (id, custom_room_alias, tariff_cny_per_kwh, updated_at)
         VALUES (1, ?1, ?2, ?3)
         ON CONFLICT(id) DO UPDATE SET
             custom_room_alias = excluded.custom_room_alias,
             tariff_cny_per_kwh = excluded.tariff_cny_per_kwh,
             updated_at = excluded.updated_at",
        params![prefs.custom_room_alias, prefs.tariff_cny_per_kwh, now],
    )
    .map_err(|e| format!("保存电费偏好设置失败：{}", e))?;
    Ok(())
}

pub fn load_summary_on_conn(conn: &Connection) -> Result<Option<ElectricitySummary>, String> {
    let local = conn
        .query_row(
            "SELECT room_label, remaining_kwh, avg_daily_kwh, estimated_days_left,
                    predicted_depletion_at, total_used_kwh, total_recharged_kwh,
                    latest_reading_date, last_synced_at
             FROM electricity_summary
             WHERE id = 1",
            [],
            |row| {
                let estimated: Option<i64> = row.get(3)?;
                Ok(ElectricitySummary {
                    room_label: row.get(0)?,
                    custom_room_alias: None,
                    remaining_kwh: row.get(1)?,
                    avg_daily_kwh: row.get(2)?,
                    estimated_days_left: estimated.map(|v| v.clamp(0, u32::MAX as i64) as u32),
                    predicted_depletion_at: row.get(4)?,
                    total_used_kwh: row.get(5)?,
                    total_recharged_kwh: row.get(6)?,
                    latest_reading_date: row.get(7)?,
                    tariff_cny_per_kwh: None,
                    last_synced_at: row.get(8)?,
                })
            },
        )
        .optional()
        .map_err(|e| format!("读取电费摘要缓存失败：{}", e))?;
    if local.is_some() {
        return Ok(local);
    }

    // 本机无实时缓存时，自动回退读取 Layer B `campus_snapshots` 中的脱敏云端副本
    let space = active_owner_space_id(conn)?;
    let cloud_raw: Option<String> = conn
        .query_row(
            "SELECT payload_json FROM campus_snapshots
             WHERE owner_space_id = ?1 AND snapshot_type = 'electricity_summary'",
            [&space],
            |row| row.get(0),
        )
        .optional()
        .map_err(|e| format!("读取云端电费摘要副本失败：{}", e))?;
    let Some(raw) = cloud_raw else {
        return Ok(None);
    };
    let Ok(snap) = serde_json::from_str::<SanitizedElectricitySnapshot>(&raw) else {
        return Ok(None);
    };
    Ok(Some(ElectricitySummary {
        room_label: None,
        custom_room_alias: None,
        remaining_kwh: snap.remaining_kwh,
        avg_daily_kwh: snap.avg_daily_kwh,
        estimated_days_left: snap.estimated_days_left,
        predicted_depletion_at: snap.predicted_depletion_at,
        total_used_kwh: snap.total_used_kwh,
        total_recharged_kwh: None,
        latest_reading_date: snap.latest_reading_date,
        tariff_cny_per_kwh: None,
        last_synced_at: snap.last_synced_at,
    }))
}

pub fn load_detail_on_conn(conn: &Connection) -> Result<Option<ElectricityDetail>, String> {
    let Some(summary) = load_summary_on_conn(conn)? else {
        return Ok(None);
    };

    let mut usage_stmt = conn
        .prepare_cached(
            "SELECT record_id, date, kind, delta_kwh, balance_after_kwh
             FROM electricity_usage_records
             ORDER BY sort_order ASC, date DESC, record_id ASC",
        )
        .map_err(|e| format!("准备查询用电明细语句失败：{}", e))?;

    let usage_iter = usage_stmt
        .query_map([], |row| {
            Ok(ElectricityUsageRecord {
                id: row.get(0)?,
                date: row.get(1)?,
                kind: row.get(2)?,
                delta_kwh: row.get(3)?,
                balance_after_kwh: row.get(4)?,
            })
        })
        .map_err(|e| format!("查询用电明细失败：{}", e))?;

    let mut usage_records = Vec::new();
    for item in usage_iter {
        usage_records.push(item.map_err(|e| format!("解析用电明细行失败：{}", e))?);
    }

    let mut recharge_stmt = conn
        .prepare_cached(
            "SELECT record_id, timestamp, amount_cny, room, status
             FROM electricity_recharge_records
             ORDER BY sort_order ASC, timestamp DESC, record_id ASC",
        )
        .map_err(|e| format!("准备查询充值记录语句失败：{}", e))?;

    let recharge_iter = recharge_stmt
        .query_map([], |row| {
            Ok(ElectricityRechargeRecord {
                id: row.get(0)?,
                timestamp: row.get(1)?,
                amount_cny: row.get(2)?,
                room: row.get(3)?,
                status: row.get(4)?,
            })
        })
        .map_err(|e| format!("查询充值记录失败：{}", e))?;

    let mut recharge_records = Vec::new();
    for item in recharge_iter {
        recharge_records.push(item.map_err(|e| format!("解析充值记录行失败：{}", e))?);
    }

    Ok(Some(ElectricityDetail {
        summary,
        usage_records,
        recharge_records,
    }))
}

pub fn save_detail_on_tx(tx: &Transaction<'_>, detail: &ElectricityDetail) -> Result<(), String> {
    tx.execute(
        "INSERT INTO electricity_summary (
             id, room_label, remaining_kwh, avg_daily_kwh, estimated_days_left,
             predicted_depletion_at, total_used_kwh, total_recharged_kwh,
             latest_reading_date, last_synced_at
         )
         VALUES (1, ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
         ON CONFLICT(id) DO UPDATE SET
             room_label = excluded.room_label,
             remaining_kwh = excluded.remaining_kwh,
             avg_daily_kwh = excluded.avg_daily_kwh,
             estimated_days_left = excluded.estimated_days_left,
             predicted_depletion_at = excluded.predicted_depletion_at,
             total_used_kwh = excluded.total_used_kwh,
             total_recharged_kwh = excluded.total_recharged_kwh,
             latest_reading_date = excluded.latest_reading_date,
             last_synced_at = excluded.last_synced_at",
        params![
            detail.summary.room_label,
            detail.summary.remaining_kwh,
            detail.summary.avg_daily_kwh,
            detail.summary.estimated_days_left.map(|v| v as i64),
            detail.summary.predicted_depletion_at,
            detail.summary.total_used_kwh,
            detail.summary.total_recharged_kwh,
            detail.summary.latest_reading_date,
            detail.summary.last_synced_at,
        ],
    )
    .map_err(|e| format!("保存电费摘要缓存失败：{}", e))?;

    // 同步生成脱敏摘要至 Layer B `campus_snapshots`（严禁写入房间号和充值金额流水）
    let space = active_owner_space_id(tx)?;
    let sanitized = SanitizedElectricitySnapshot {
        remaining_kwh: detail.summary.remaining_kwh,
        avg_daily_kwh: detail.summary.avg_daily_kwh,
        estimated_days_left: detail.summary.estimated_days_left,
        predicted_depletion_at: detail.summary.predicted_depletion_at.clone(),
        total_used_kwh: detail.summary.total_used_kwh,
        latest_reading_date: detail.summary.latest_reading_date.clone(),
        last_synced_at: detail.summary.last_synced_at.clone(),
    };
    let payload_json =
        serde_json::to_string(&sanitized).map_err(|e| format!("序列化脱敏电费摘要失败：{}", e))?;
    let now = now_iso_shanghai();
    tx.execute(
        "INSERT INTO campus_snapshots (
             owner_space_id, snapshot_type, origin, payload_json, synced_at, revision, updated_at
         )
         VALUES (?1, 'electricity_summary', 'live', ?2, ?3, 1, ?4)
         ON CONFLICT(owner_space_id, snapshot_type) DO UPDATE SET
             origin = 'live',
             payload_json = excluded.payload_json,
             synced_at = excluded.synced_at,
             revision = campus_snapshots.revision + 1,
             updated_at = excluded.updated_at",
        params![&space, payload_json, detail.summary.last_synced_at, now],
    )
    .map_err(|e| format!("保存脱敏电费快照失败：{}", e))?;

    tx.execute("DELETE FROM electricity_usage_records", [])
        .map_err(|e| format!("清理旧用电明细失败：{}", e))?;

    if !detail.usage_records.is_empty() {
        let mut stmt = tx
            .prepare_cached(
                "INSERT OR REPLACE INTO electricity_usage_records (
                     record_id, date, kind, delta_kwh, balance_after_kwh, sort_order
                 ) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            )
            .map_err(|e| format!("准备写入用电明细语句失败：{}", e))?;

        for (idx, rec) in detail.usage_records.iter().enumerate() {
            stmt.execute(params![
                rec.id,
                rec.date,
                rec.kind,
                rec.delta_kwh,
                rec.balance_after_kwh,
                idx as i64,
            ])
            .map_err(|e| format!("写入用电明细（{}）失败：{}", rec.id, e))?;
        }
    }

    tx.execute("DELETE FROM electricity_recharge_records", [])
        .map_err(|e| format!("清理旧充值记录失败：{}", e))?;

    if !detail.recharge_records.is_empty() {
        let mut stmt = tx
            .prepare_cached(
                "INSERT OR REPLACE INTO electricity_recharge_records (
                     record_id, timestamp, amount_cny, room, status, sort_order
                 ) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            )
            .map_err(|e| format!("准备写入充值记录语句失败：{}", e))?;

        for (idx, rec) in detail.recharge_records.iter().enumerate() {
            stmt.execute(params![
                rec.id,
                rec.timestamp,
                rec.amount_cny,
                rec.room,
                rec.status,
                idx as i64,
            ])
            .map_err(|e| format!("写入充值记录（{}）失败：{}", rec.id, e))?;
        }
    }

    Ok(())
}

/// 仅清空本机实时电费缓存表，保留云端副本（`origin = 'cloud_replica'`）与本地偏好。
pub fn clear_cache_on_tx(tx: &Transaction<'_>) -> Result<(), String> {
    let space = active_owner_space_id(tx)?;
    tx.execute("DELETE FROM electricity_summary", [])
        .map_err(|e| format!("清理电费摘要缓存失败：{}", e))?;
    tx.execute("DELETE FROM electricity_usage_records", [])
        .map_err(|e| format!("清理用电明细缓存失败：{}", e))?;
    tx.execute("DELETE FROM electricity_recharge_records", [])
        .map_err(|e| format!("清理充值记录缓存失败：{}", e))?;
    tx.execute(
        "DELETE FROM campus_snapshots
         WHERE owner_space_id = ?1 AND snapshot_type = 'electricity_summary' AND origin = 'live'",
        [&space],
    )
    .map_err(|e| format!("清理实时电费快照失败：{}", e))?;
    Ok(())
}

pub async fn load_preferences(db: &Database) -> Result<Option<ElectricityPreferencesInput>, String> {
    db.read(load_preferences_on_conn).await
}

pub async fn save_preferences_and_load_summary(
    db: &Database,
    prefs: ElectricityPreferencesInput,
) -> Result<Option<ElectricitySummary>, String> {
    db.write_tx(move |tx| {
        save_preferences_on_tx(tx, &prefs)?;
        load_summary_on_conn(tx)
    })
    .await
}

pub async fn load_summary_with_preferences(
    db: &Database,
) -> Result<(Option<ElectricitySummary>, Option<ElectricityPreferencesInput>), String> {
    db.read(|conn| {
        let prefs = load_preferences_on_conn(conn)?;
        let summary = load_summary_on_conn(conn)?;
        Ok((summary, prefs))
    })
    .await
}

pub async fn load_detail_with_preferences(
    db: &Database,
) -> Result<(Option<ElectricityDetail>, Option<ElectricityPreferencesInput>), String> {
    db.read(|conn| {
        let prefs = load_preferences_on_conn(conn)?;
        let detail = load_detail_on_conn(conn)?;
        Ok((detail, prefs))
    })
    .await
}

pub async fn save_detail(db: &Database, detail: ElectricityDetail) -> Result<(), String> {
    db.write_tx(move |tx| save_detail_on_tx(tx, &detail)).await
}

pub async fn clear_cache(db: &Database) -> Result<(), String> {
    db.write_tx(clear_cache_on_tx).await
}
