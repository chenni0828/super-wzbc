use crate::features::electricity::models::{
    ElectricityDetail, ElectricityPreferencesInput, ElectricityRechargeRecord, ElectricitySummary,
    ElectricityUsageRecord,
};
use crate::shared::db::Database;
use crate::shared::time::now_iso_shanghai;
use rusqlite::{params, Connection, OptionalExtension, Transaction};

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
    conn.query_row(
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
    .map_err(|e| format!("读取电费摘要缓存失败：{}", e))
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

/// 仅清空电费缓存表，保留用户本地偏好设置（备注名与参考电价）。
pub fn clear_cache_on_tx(tx: &Transaction<'_>) -> Result<(), String> {
    tx.execute("DELETE FROM electricity_summary", [])
        .map_err(|e| format!("清理电费摘要缓存失败：{}", e))?;
    tx.execute("DELETE FROM electricity_usage_records", [])
        .map_err(|e| format!("清理用电明细缓存失败：{}", e))?;
    tx.execute("DELETE FROM electricity_recharge_records", [])
        .map_err(|e| format!("清理充值记录缓存失败：{}", e))?;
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
