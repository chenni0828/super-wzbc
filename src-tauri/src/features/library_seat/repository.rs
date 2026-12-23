use crate::features::library_seat::models::{
    MySeatSnapshot, SeatDeskGroup, SeatItem, SeatStatus, SeatSubareaGroup,
    ZoneSeatsSnapshot, ZoneSummary, SEAT_ATTENDANCE_TARGET_DAYS, SEAT_CYCLE_TOTAL_DAYS,
};
use crate::features::library_seat::parser::{
    compare_numeric_str, empty_my_seat, is_excluded_test_area, is_valid_library_zone,
    VALID_LIBRARY_ZONES,
};
use crate::shared::db::{active_owner_space_id, Database};
use crate::shared::time::now_iso_shanghai;
use rusqlite::{params, Connection, OptionalExtension, Transaction};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

/// Layer B 云端可同步的脱敏图书馆座位摘要（严禁包含 `seat_id` 预约接口参数或会话凭证）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SanitizedLibrarySeatSnapshot {
    pub has_seat: bool,
    pub zone: Option<String>,
    pub subarea: Option<String>,
    pub days_since_start: Option<u32>,
    pub total_attendance_days: Option<u32>,
    pub absence_days: Option<u32>,
    pub remaining_absence_quota: Option<u32>,
    pub attendance_target_days: u32,
    pub cycle_total_days: u32,
    pub checked_in_today: bool,
    pub last_synced_at: Option<String>,
}

fn status_to_str(status: SeatStatus) -> &'static str {
    match status {
        SeatStatus::Unavailable => "unavailable",
        SeatStatus::Available => "available",
        SeatStatus::Occupied => "occupied",
        SeatStatus::Mine => "mine",
        SeatStatus::Unknown => "unknown",
    }
}

fn status_from_str(raw: &str) -> SeatStatus {
    match raw {
        "unavailable" => SeatStatus::Unavailable,
        "available" => SeatStatus::Available,
        "occupied" => SeatStatus::Occupied,
        "mine" => SeatStatus::Mine,
        _ => SeatStatus::Unknown,
    }
}

/// 图书馆模块单次增量提交载体：仅替换实际拉取到的区域，绝不覆写其他未刷新区域。
#[derive(Debug, Default)]
pub struct LibrarySeatMutation {
    pub my_seat: Option<MySeatSnapshot>,
    pub zones: Vec<ZoneSeatsSnapshot>,
    pub last_selected_zone: Option<String>,
    pub set_selected_if_none: bool,
    pub last_synced_at: Option<String>,
}

/// 仓储层返回的轻量页面装配数据（仅加载当前选中区域的座位树，其余楼层仅加载汇总计数）。
#[derive(Debug, Clone)]
pub struct LoadedLibrarySeatState {
    pub my_seat: MySeatSnapshot,
    pub zones: Vec<ZoneSummary>,
    pub active_zone: Option<ZoneSeatsSnapshot>,
    pub last_synced_at: Option<String>,
    pub has_any: bool,
}

#[derive(Debug, Clone)]
struct MySeatMetaRow {
    my_seat: MySeatSnapshot,
    last_selected_zone: Option<String>,
    cache_last_synced_at: Option<String>,
}

fn load_my_seat_meta_on_conn(conn: &Connection) -> Result<Option<MySeatMetaRow>, String> {
    let local = conn
        .query_row(
            "SELECT has_seat, zone, subarea, seat_number, seat_label, seat_id,
                    start_time, days_since_start, total_attendance_days, absence_days,
                    remaining_absence_quota, attendance_target_days, cycle_total_days,
                    check_in_time, checked_in_today, my_seat_synced_at,
                    last_selected_zone, cache_last_synced_at
             FROM library_my_seat
             WHERE id = 1",
            [],
            |row| {
                let has_seat: i64 = row.get(0)?;
                let days_since: Option<i64> = row.get(7)?;
                let total_att: Option<i64> = row.get(8)?;
                let absence: Option<i64> = row.get(9)?;
                let rem_quota: Option<i64> = row.get(10)?;
                let target_days: i64 = row.get(11)?;
                let cycle_days: i64 = row.get(12)?;
                let checked_in: i64 = row.get(14)?;

                Ok(MySeatMetaRow {
                    my_seat: MySeatSnapshot {
                        has_seat: has_seat != 0,
                        zone: row.get(1)?,
                        subarea: row.get(2)?,
                        seat_number: row.get(3)?,
                        seat_label: row.get(4)?,
                        seat_id: row.get(5)?,
                        start_time: row.get(6)?,
                        days_since_start: days_since.map(|v| v.clamp(0, u32::MAX as i64) as u32),
                        total_attendance_days: total_att
                            .map(|v| v.clamp(0, u32::MAX as i64) as u32),
                        absence_days: absence.map(|v| v.clamp(0, u32::MAX as i64) as u32),
                        remaining_absence_quota: rem_quota
                            .map(|v| v.clamp(0, u32::MAX as i64) as u32),
                        attendance_target_days: target_days
                            .clamp(1, u32::MAX as i64)
                            .try_into()
                            .unwrap_or(SEAT_ATTENDANCE_TARGET_DAYS),
                        cycle_total_days: cycle_days
                            .clamp(1, u32::MAX as i64)
                            .try_into()
                            .unwrap_or(SEAT_CYCLE_TOTAL_DAYS),
                        check_in_time: row.get(13)?,
                        checked_in_today: checked_in != 0,
                        last_synced_at: row.get(15)?,
                    },
                    last_selected_zone: row.get(16)?,
                    cache_last_synced_at: row.get(17)?,
                })
            },
        )
        .optional()
        .map_err(|e| format!("读取我的座位缓存失败：{}", e))?;
    if local.is_some() {
        return Ok(local);
    }

    // 回退读取云端脱敏座位摘要副本（不包含 seat_id 操作参数）
    let space = active_owner_space_id(conn)?;
    let cloud_raw: Option<String> = conn
        .query_row(
            "SELECT payload_json FROM campus_snapshots
             WHERE owner_space_id = ?1 AND snapshot_type = 'library_seat_summary'",
            [&space],
            |row| row.get(0),
        )
        .optional()
        .map_err(|e| format!("读取云端座位摘要副本失败：{}", e))?;
    let Some(raw) = cloud_raw else {
        return Ok(None);
    };
    let Ok(snap) = serde_json::from_str::<SanitizedLibrarySeatSnapshot>(&raw) else {
        return Ok(None);
    };
    Ok(Some(MySeatMetaRow {
        my_seat: MySeatSnapshot {
            has_seat: snap.has_seat,
            zone: snap.zone.clone(),
            subarea: snap.subarea,
            seat_number: None,
            seat_label: None,
            seat_id: None,
            start_time: None,
            days_since_start: snap.days_since_start,
            total_attendance_days: snap.total_attendance_days,
            absence_days: snap.absence_days,
            remaining_absence_quota: snap.remaining_absence_quota,
            attendance_target_days: snap.attendance_target_days,
            cycle_total_days: snap.cycle_total_days,
            check_in_time: None,
            checked_in_today: snap.checked_in_today,
            last_synced_at: snap.last_synced_at.clone(),
        },
        last_selected_zone: snap.zone,
        cache_last_synced_at: snap.last_synced_at,
    }))
}

fn save_my_seat_meta_on_tx(tx: &Transaction<'_>, row: &MySeatMetaRow) -> Result<(), String> {
    let m = &row.my_seat;
    tx.execute(
        "INSERT INTO library_my_seat (
             id, has_seat, zone, subarea, seat_number, seat_label, seat_id,
             start_time, days_since_start, total_attendance_days, absence_days,
             remaining_absence_quota, attendance_target_days, cycle_total_days,
             check_in_time, checked_in_today, my_seat_synced_at,
             last_selected_zone, cache_last_synced_at
         )
         VALUES (1, ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18)
         ON CONFLICT(id) DO UPDATE SET
             has_seat = excluded.has_seat,
             zone = excluded.zone,
             subarea = excluded.subarea,
             seat_number = excluded.seat_number,
             seat_label = excluded.seat_label,
             seat_id = excluded.seat_id,
             start_time = excluded.start_time,
             days_since_start = excluded.days_since_start,
             total_attendance_days = excluded.total_attendance_days,
             absence_days = excluded.absence_days,
             remaining_absence_quota = excluded.remaining_absence_quota,
             attendance_target_days = excluded.attendance_target_days,
             cycle_total_days = excluded.cycle_total_days,
             check_in_time = excluded.check_in_time,
             checked_in_today = excluded.checked_in_today,
             my_seat_synced_at = excluded.my_seat_synced_at,
             last_selected_zone = excluded.last_selected_zone,
             cache_last_synced_at = excluded.cache_last_synced_at",
        params![
            if m.has_seat { 1i64 } else { 0i64 },
            m.zone,
            m.subarea,
            m.seat_number,
            m.seat_label,
            m.seat_id,
            m.start_time,
            m.days_since_start.map(|v| v as i64),
            m.total_attendance_days.map(|v| v as i64),
            m.absence_days.map(|v| v as i64),
            m.remaining_absence_quota.map(|v| v as i64),
            m.attendance_target_days as i64,
            m.cycle_total_days as i64,
            m.check_in_time,
            if m.checked_in_today { 1i64 } else { 0i64 },
            m.last_synced_at,
            row.last_selected_zone,
            row.cache_last_synced_at,
        ],
    )
    .map_err(|e| format!("保存我的座位缓存失败：{}", e))?;

    // 同步脱敏座位状态摘要到 Layer B `campus_snapshots`（绝不含 seat_id 操作参数）
    let space = active_owner_space_id(tx)?;
    let sanitized = SanitizedLibrarySeatSnapshot {
        has_seat: m.has_seat,
        zone: m.zone.clone(),
        subarea: m.subarea.clone(),
        days_since_start: m.days_since_start,
        total_attendance_days: m.total_attendance_days,
        absence_days: m.absence_days,
        remaining_absence_quota: m.remaining_absence_quota,
        attendance_target_days: m.attendance_target_days,
        cycle_total_days: m.cycle_total_days,
        checked_in_today: m.checked_in_today,
        last_synced_at: m
            .last_synced_at
            .clone()
            .or_else(|| row.cache_last_synced_at.clone()),
    };
    let payload_json =
        serde_json::to_string(&sanitized).map_err(|e| format!("序列化脱敏座位摘要失败：{}", e))?;
    let now = now_iso_shanghai();
    tx.execute(
        "INSERT INTO campus_snapshots (
             owner_space_id, snapshot_type, origin, payload_json, synced_at, revision, updated_at
         )
         VALUES (?1, 'library_seat_summary', 'live', ?2, ?3, 1, ?4)
         ON CONFLICT(owner_space_id, snapshot_type) DO UPDATE SET
             origin = 'live',
             payload_json = excluded.payload_json,
             synced_at = excluded.synced_at,
             revision = campus_snapshots.revision + 1,
             updated_at = excluded.updated_at",
        params![&space, payload_json, sanitized.last_synced_at, now],
    )
    .map_err(|e| format!("保存脱敏座位快照失败：{}", e))?;
    Ok(())
}

pub fn upsert_zone_on_tx(
    tx: &Transaction<'_>,
    snapshot: &ZoneSeatsSnapshot,
) -> Result<(), String> {
    if is_excluded_test_area(&snapshot.zone, None) || !is_valid_library_zone(&snapshot.zone) {
        return Ok(());
    }

    tx.execute(
        "INSERT INTO library_zones (zone, building, available_count, total_count, fetched_at)
         VALUES (?1, ?2, ?3, ?4, ?5)
         ON CONFLICT(zone) DO UPDATE SET
             building = excluded.building,
             available_count = excluded.available_count,
             total_count = excluded.total_count,
             fetched_at = excluded.fetched_at",
        params![
            snapshot.zone,
            snapshot.building,
            snapshot.available_count as i64,
            snapshot.total_count as i64,
            snapshot.fetched_at,
        ],
    )
    .map_err(|e| format!("保存区域汇总（{}）失败：{}", snapshot.zone, e))?;

    tx.execute(
        "DELETE FROM library_seats WHERE zone = ?1",
        [snapshot.zone.as_str()],
    )
    .map_err(|e| format!("清理区域旧座位（{}）失败：{}", snapshot.zone, e))?;

    let mut stmt = tx
        .prepare_cached(
            "INSERT OR REPLACE INTO library_seats (
                 zone, seat_id, building, subarea, desk, seat_number, status
             )
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
        )
        .map_err(|e| format!("准备写入座位明细语句失败：{}", e))?;

    for sub in &snapshot.subareas {
        for desk in &sub.desks {
            for seat in &desk.seats {
                if is_excluded_test_area(&seat.zone, Some(&seat.subarea)) {
                    continue;
                }
                stmt.execute(params![
                    snapshot.zone,
                    seat.seat_id,
                    seat.building,
                    seat.subarea,
                    seat.desk,
                    seat.seat_number,
                    status_to_str(seat.status),
                ])
                .map_err(|e| format!("写入座位（{}）失败：{}", seat.seat_id, e))?;
            }
        }
    }

    Ok(())
}

fn find_my_seat_id_on_conn(
    conn: &Connection,
    my_seat: &MySeatSnapshot,
) -> Result<Option<String>, String> {
    if !my_seat.has_seat {
        return Ok(None);
    }
    if let Some(ref existing) = my_seat.seat_id {
        return Ok(Some(existing.clone()));
    }

    let by_status = conn
        .query_row(
            "SELECT seat_id FROM library_seats WHERE status = 'mine' LIMIT 1",
            [],
            |row| row.get::<_, String>(0),
        )
        .optional()
        .map_err(|e| format!("按状态查询我的座位编号失败：{}", e))?;
    if by_status.is_some() {
        return Ok(by_status);
    }

    if let (Some(zone), Some(subarea), Some(seat_number)) = (
        my_seat.zone.as_deref(),
        my_seat.subarea.as_deref(),
        my_seat.seat_number.as_deref(),
    ) {
        let by_tuple = conn
            .query_row(
                "SELECT seat_id FROM library_seats
                 WHERE zone = ?1 AND subarea = ?2 AND seat_number = ?3
                 LIMIT 1",
                params![zone, subarea, seat_number],
                |row| row.get::<_, String>(0),
            )
            .optional()
            .map_err(|e| format!("按位置三元组查询我的座位编号失败：{}", e))?;
        return Ok(by_tuple);
    }

    Ok(None)
}

fn load_cached_zone_summaries_on_conn(conn: &Connection) -> Result<Vec<ZoneSummary>, String> {
    let mut stmt = conn
        .prepare_cached(
            "SELECT zone, building, available_count, total_count, fetched_at
             FROM library_zones",
        )
        .map_err(|e| format!("准备查询区域汇总语句失败：{}", e))?;

    let iter = stmt
        .query_map([], |row| {
            let avail: i64 = row.get(2)?;
            let total: i64 = row.get(3)?;
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                avail.clamp(0, u32::MAX as i64) as u32,
                total.clamp(0, u32::MAX as i64) as u32,
                row.get::<_, String>(4)?,
            ))
        })
        .map_err(|e| format!("查询区域汇总失败：{}", e))?;

    let mut by_zone: BTreeMap<String, (String, u32, u32, String)> = BTreeMap::new();
    for item in iter {
        let (zone, building, avail, total, fetched_at) =
            item.map_err(|e| format!("解析区域汇总行失败：{}", e))?;
        if !is_excluded_test_area(&zone, None) && is_valid_library_zone(&zone) {
            by_zone.insert(zone, (building, avail, total, fetched_at));
        }
    }

    Ok(VALID_LIBRARY_ZONES
        .iter()
        .map(|(zone, default_building)| {
            if let Some((building, avail, total, fetched_at)) = by_zone.get(*zone) {
                ZoneSummary {
                    zone: (*zone).to_string(),
                    building: building.clone(),
                    available_count: Some(*avail),
                    total_count: Some(*total),
                    fetched_at: Some(fetched_at.clone()),
                }
            } else {
                ZoneSummary {
                    zone: (*zone).to_string(),
                    building: (*default_building).to_string(),
                    available_count: None,
                    total_count: None,
                    fetched_at: None,
                }
            }
        })
        .collect())
}

fn load_zone_snapshot_on_conn(
    conn: &Connection,
    zone: &str,
) -> Result<Option<ZoneSeatsSnapshot>, String> {
    let header = conn
        .query_row(
            "SELECT building, available_count, total_count, fetched_at
             FROM library_zones
             WHERE zone = ?1",
            [zone],
            |row| {
                let avail: i64 = row.get(1)?;
                let total: i64 = row.get(2)?;
                Ok((
                    row.get::<_, String>(0)?,
                    avail.clamp(0, u32::MAX as i64) as u32,
                    total.clamp(0, u32::MAX as i64) as u32,
                    row.get::<_, String>(3)?,
                ))
            },
        )
        .optional()
        .map_err(|e| format!("读取区域头信息（{}）失败：{}", zone, e))?;

    let Some((building, available_count, total_count, fetched_at)) = header else {
        return Ok(None);
    };

    let mut stmt = conn
        .prepare_cached(
            "SELECT seat_id, building, zone, subarea, desk, seat_number, status
             FROM library_seats
             WHERE zone = ?1",
        )
        .map_err(|e| format!("准备查询区域座位语句（{}）失败：{}", zone, e))?;

    let iter = stmt
        .query_map([zone], |row| {
            let status_raw: String = row.get(6)?;
            Ok(SeatItem {
                seat_id: row.get(0)?,
                building: row.get(1)?,
                zone: row.get(2)?,
                subarea: row.get(3)?,
                desk: row.get(4)?,
                seat_number: row.get(5)?,
                status: status_from_str(&status_raw),
            })
        })
        .map_err(|e| format!("查询区域座位（{}）失败：{}", zone, e))?;

    let mut grouped: BTreeMap<String, BTreeMap<String, Vec<SeatItem>>> = BTreeMap::new();
    for item in iter {
        let seat = item.map_err(|e| format!("解析座位行失败：{}", e))?;
        grouped
            .entry(seat.subarea.clone())
            .or_default()
            .entry(seat.desk.clone())
            .or_default()
            .push(seat);
    }

    let mut subareas: Vec<SeatSubareaGroup> = Vec::with_capacity(grouped.len());
    for (subarea_name, desk_map) in grouped {
        let mut desks: Vec<SeatDeskGroup> = Vec::with_capacity(desk_map.len());
        let mut sub_avail = 0u32;
        let mut sub_total = 0u32;

        for (desk_name, mut seats) in desk_map {
            seats.sort_by(|a, b| {
                compare_numeric_str(&a.seat_number, &b.seat_number)
                    .then_with(|| compare_numeric_str(&a.seat_id, &b.seat_id))
            });
            let desk_avail = seats
                .iter()
                .filter(|s| s.status == SeatStatus::Available)
                .count() as u32;
            let desk_total = seats.len() as u32;
            sub_avail = sub_avail.saturating_add(desk_avail);
            sub_total = sub_total.saturating_add(desk_total);
            desks.push(SeatDeskGroup {
                desk: desk_name,
                seats,
                available_count: desk_avail,
                total_count: desk_total,
            });
        }

        desks.sort_by(|a, b| compare_numeric_str(&a.desk, &b.desk));
        subareas.push(SeatSubareaGroup {
            subarea: subarea_name,
            desks,
            available_count: sub_avail,
            total_count: sub_total,
        });
    }
    subareas.sort_by(|a, b| a.subarea.cmp(&b.subarea));

    Ok(Some(ZoneSeatsSnapshot {
        zone: zone.to_string(),
        building,
        subareas,
        available_count,
        total_count,
        fetched_at,
    }))
}

pub fn load_state_on_conn(
    conn: &Connection,
    preferred_zone: Option<&str>,
) -> Result<LoadedLibrarySeatState, String> {
    let meta = load_my_seat_meta_on_conn(conn)?;
    let zones = load_cached_zone_summaries_on_conn(conn)?;
    let has_any_zone = zones.iter().any(|z| z.fetched_at.is_some());

    let (mut my_seat, last_selected_zone, cache_last_synced_at) = match meta {
        Some(row) => (
            row.my_seat,
            row.last_selected_zone,
            row.cache_last_synced_at,
        ),
        None => (empty_my_seat(None), None, None),
    };

    if my_seat.has_seat && my_seat.seat_id.is_none() {
        my_seat.seat_id = find_my_seat_id_on_conn(conn, &my_seat)?;
    }

    let chosen_zone = preferred_zone
        .map(str::trim)
        .filter(|z| is_valid_library_zone(z))
        .map(ToOwned::to_owned)
        .or_else(|| {
            last_selected_zone
                .clone()
                .filter(|z| is_valid_library_zone(z))
        })
        .or_else(|| my_seat.zone.clone().filter(|z| is_valid_library_zone(z)))
        .or_else(|| {
            zones
                .iter()
                .find(|z| z.fetched_at.is_some())
                .map(|z| z.zone.clone())
        });

    let active_zone = match chosen_zone.as_deref() {
        Some(zone_name) => load_zone_snapshot_on_conn(conn, zone_name)?,
        None => None,
    };

    let has_any = cache_last_synced_at.is_some() || my_seat.last_synced_at.is_some() || has_any_zone;

    Ok(LoadedLibrarySeatState {
        my_seat,
        zones,
        active_zone,
        last_synced_at: cache_last_synced_at,
        has_any,
    })
}

pub fn clear_all_on_tx(tx: &Transaction<'_>) -> Result<(), String> {
    let space = active_owner_space_id(tx)?;
    tx.execute("DELETE FROM library_seats", [])
        .map_err(|e| format!("清理图书馆座位明细失败：{}", e))?;
    tx.execute("DELETE FROM library_zones", [])
        .map_err(|e| format!("清理图书馆区域汇总失败：{}", e))?;
    tx.execute("DELETE FROM library_my_seat", [])
        .map_err(|e| format!("清理我的座位缓存失败：{}", e))?;
    tx.execute(
        "DELETE FROM campus_snapshots
         WHERE owner_space_id = ?1 AND snapshot_type = 'library_seat_summary' AND origin = 'live'",
        [&space],
    )
    .map_err(|e| format!("清理实时座位快照失败：{}", e))?;
    Ok(())
}

pub async fn load_state(
    db: &Database,
    preferred_zone: Option<String>,
) -> Result<LoadedLibrarySeatState, String> {
    db.read(move |conn| load_state_on_conn(conn, preferred_zone.as_deref()))
        .await
}

pub async fn load_my_seat(db: &Database) -> Result<MySeatSnapshot, String> {
    db.read(|conn| {
        let mut seat = load_my_seat_meta_on_conn(conn)?
            .map(|r| r.my_seat)
            .unwrap_or_else(|| empty_my_seat(None));
        if seat.has_seat && seat.seat_id.is_none() {
            seat.seat_id = find_my_seat_id_on_conn(conn, &seat)?;
        }
        Ok(seat)
    })
    .await
}

/// 在单个写事务内按区增量落库，自动补全 `my_seat.seat_id`，并返回最新页面装配视图。
pub async fn apply_mutation_and_load(
    db: &Database,
    mutation: LibrarySeatMutation,
    preferred_zone: Option<String>,
) -> Result<LoadedLibrarySeatState, String> {
    db.write_tx(move |tx| {
        let mut meta = load_my_seat_meta_on_conn(tx)?.unwrap_or_else(|| MySeatMetaRow {
            my_seat: empty_my_seat(None),
            last_selected_zone: None,
            cache_last_synced_at: None,
        });

        for zone_snap in &mutation.zones {
            upsert_zone_on_tx(tx, zone_snap)?;
        }

        if let Some(my_seat) = mutation.my_seat {
            meta.my_seat = my_seat;
        }
        if meta.my_seat.has_seat && meta.my_seat.seat_id.is_none() {
            meta.my_seat.seat_id = find_my_seat_id_on_conn(tx, &meta.my_seat)?;
        }

        if let Some(selected) = mutation.last_selected_zone {
            meta.last_selected_zone = Some(selected);
        } else if mutation.set_selected_if_none && meta.last_selected_zone.is_none() {
            meta.last_selected_zone = meta
                .my_seat
                .zone
                .clone()
                .filter(|z| is_valid_library_zone(z))
                .or_else(|| Some(VALID_LIBRARY_ZONES[0].0.to_string()));
        }

        if let Some(synced_at) = mutation.last_synced_at {
            meta.cache_last_synced_at = Some(synced_at);
        }

        save_my_seat_meta_on_tx(tx, &meta)?;
        load_state_on_conn(tx, preferred_zone.as_deref())
    })
    .await
}

pub async fn clear_all(db: &Database) -> Result<(), String> {
    db.write_tx(clear_all_on_tx).await
}
