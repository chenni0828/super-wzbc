use crate::features::account::models::AccountConnectionStatus;
use crate::features::account::service as account_service;
use crate::features::library_seat::models::{
    LibrarySeatSnapshot, LibrarySeatSyncProgress, MySeatSnapshot, SeatItem, SeatStatus,
    StoredLibrarySeatCache, ZoneSeatsSnapshot, ZoneSummary,
};
use crate::features::library_seat::parser::{
    building_for_zone, compute_service_window, empty_my_seat, is_excluded_test_area,
    is_valid_library_zone, parse_my_seat_response, parse_seat_action_response,
    parse_zone_seats_response, LibrarySeatApiOutcome, VALID_LIBRARY_ZONES,
};
use crate::shared::storage::AppState;
use crate::shared::time::{now_iso_shanghai, now_shanghai, now_shanghai_ms};
use crate::shared::vault::StoredCookie;
use crate::shared::ApiResponse;
use std::sync::{Arc, OnceLock};
use std::time::Duration;
use tokio::sync::Mutex as AsyncMutex;

pub const LIBRARY_SEAT_SYNC_PROGRESS_EVENT: &str = "library-seat://sync-progress";

pub const LIBRARY_SEAT_SSO_URL: &str = "http://qd.wzbc.edu.cn/index.php/auth2/library/seat/index";
pub const LIBRARY_SEAT_MAIN_URL: &str = "http://qd.wzbc.edu.cn/index.php/view/library/seat/main";
pub const LIBRARY_SEAT_API_URL: &str =
    "http://qd.wzbc.edu.cn/index.php/data/library/seat/index?opt=operation_seat_reserve";
pub const LIBRARY_SEAT_CACHE_FILE: &str = "library_seat_cache.json";
pub const WRITE_DEDUP_WINDOW_MS: i64 = 5_000;
const ZONE_REFRESH_PACE_MS: u64 = 120;

/// 进程内写操作互斥与短窗去重跟踪器（防止极快连点、跨视图实例并发提交或重复扣额度）。
#[derive(Debug, Default, Clone)]
pub struct WriteDedupTracker {
    last_action: String,
    last_seat_id: String,
    last_attempt_ms: i64,
}

impl WriteDedupTracker {
    pub fn check_and_record(
        &mut self,
        action: &str,
        seat_id: &str,
        now_ms: i64,
    ) -> Result<(), String> {
        if !self.last_action.is_empty()
            && self.last_action == action
            && self.last_seat_id == seat_id
            && now_ms.saturating_sub(self.last_attempt_ms) < WRITE_DEDUP_WINDOW_MS
        {
            return Err("5 秒内请勿对同一座位重复提交操作，请先刷新确认最新状态".to_string());
        }
        self.last_action = action.to_string();
        self.last_seat_id = seat_id.to_string();
        self.last_attempt_ms = now_ms;
        Ok(())
    }
}

static SEAT_WRITE_GUARD: OnceLock<AsyncMutex<WriteDedupTracker>> = OnceLock::new();

fn seat_write_guard() -> &'static AsyncMutex<WriteDedupTracker> {
    SEAT_WRITE_GUARD.get_or_init(|| AsyncMutex::new(WriteDedupTracker::default()))
}

#[derive(Debug, Clone)]
pub enum LibrarySeatProbeStatus {
    Unauthenticated,
    Authenticated,
    Expired,
    Error(String),
}

#[derive(Debug, Clone)]
pub struct MySeatFetchResult {
    pub my_seat: MySeatSnapshot,
    pub server_date_ms: Option<i64>,
    pub local_sent_ms: i64,
    pub local_received_ms: i64,
}

#[derive(Debug, Clone)]
pub struct ZoneFetchResult {
    pub zone: ZoneSeatsSnapshot,
    pub server_date_ms: Option<i64>,
    pub local_sent_ms: i64,
    pub local_received_ms: i64,
}

fn default_zone_summaries(cached_zones: &[ZoneSeatsSnapshot]) -> Vec<ZoneSummary> {
    VALID_LIBRARY_ZONES
        .iter()
        .map(|(zone, building)| {
            if let Some(found) = cached_zones.iter().find(|z| z.zone == *zone) {
                ZoneSummary {
                    zone: (*zone).to_string(),
                    building: found.building.clone(),
                    available_count: Some(found.available_count),
                    total_count: Some(found.total_count),
                    fetched_at: Some(found.fetched_at.clone()),
                }
            } else {
                ZoneSummary {
                    zone: (*zone).to_string(),
                    building: (*building).to_string(),
                    available_count: None,
                    total_count: None,
                    fetched_at: None,
                }
            }
        })
        .collect()
}

/// 若 `my_seat` 已持座但服务端未返回 `seat_id`，尝试从已缓存的区域座位图中匹配 `SeatStatus::Mine` 或三元组补全 `seat_id`。
fn enrich_my_seat_id(my_seat: &mut MySeatSnapshot, zones: &[ZoneSeatsSnapshot]) {
    if !my_seat.has_seat || my_seat.seat_id.is_some() {
        return;
    }
    for zone in zones {
        for sub in &zone.subareas {
            for desk in &sub.desks {
                for seat in &desk.seats {
                    if seat.status == SeatStatus::Mine {
                        my_seat.seat_id = Some(seat.seat_id.clone());
                        return;
                    }
                    let same_zone = my_seat.zone.as_deref() == Some(seat.zone.as_str());
                    let same_sub = my_seat.subarea.as_deref() == Some(seat.subarea.as_str());
                    let same_num = my_seat.seat_number.as_deref() == Some(seat.seat_number.as_str());
                    if same_zone && same_sub && same_num {
                        my_seat.seat_id = Some(seat.seat_id.clone());
                        return;
                    }
                }
            }
        }
    }
}

fn upsert_zone_in_cache(cache: &mut StoredLibrarySeatCache, snapshot: ZoneSeatsSnapshot) {
    if is_excluded_test_area(&snapshot.zone, None) {
        return;
    }
    if let Some(existing) = cache.zones.iter_mut().find(|z| z.zone == snapshot.zone) {
        *existing = snapshot;
    } else {
        cache.zones.push(snapshot);
    }
}

fn build_snapshot(
    mut cache: StoredLibrarySeatCache,
    preferred_zone: Option<&str>,
) -> LibrarySeatSnapshot {
    cache
        .zones
        .retain(|z| !is_excluded_test_area(&z.zone, None) && is_valid_library_zone(&z.zone));
    enrich_my_seat_id(&mut cache.my_seat, &cache.zones);

    let chosen_zone_name = preferred_zone
        .map(str::trim)
        .filter(|z| is_valid_library_zone(z))
        .map(ToOwned::to_owned)
        .or_else(|| {
            cache
                .last_selected_zone
                .clone()
                .filter(|z| is_valid_library_zone(z))
        })
        .or_else(|| {
            cache
                .my_seat
                .zone
                .clone()
                .filter(|z| is_valid_library_zone(z))
        })
        .or_else(|| cache.zones.first().map(|z| z.zone.clone()));

    let active_zone = chosen_zone_name
        .as_deref()
        .and_then(|name| cache.zones.iter().find(|z| z.zone == name).cloned());

    let zones = default_zone_summaries(&cache.zones);

    LibrarySeatSnapshot {
        my_seat: cache.my_seat,
        zones,
        active_zone,
        open_window: compute_service_window(now_shanghai()),
        last_synced_at: cache.last_synced_at,
    }
}

pub fn empty_snapshot() -> LibrarySeatSnapshot {
    LibrarySeatSnapshot {
        my_seat: empty_my_seat(None),
        zones: default_zone_summaries(&[]),
        active_zone: None,
        open_window: compute_service_window(now_shanghai()),
        last_synced_at: None,
    }
}

async fn load_cache(state: &AppState) -> Result<Option<StoredLibrarySeatCache>, String> {
    state
        .read_json::<StoredLibrarySeatCache>(LIBRARY_SEAT_CACHE_FILE)
        .await
}

async fn save_cache(state: &AppState, cache: &StoredLibrarySeatCache) -> Result<(), String> {
    state
        .write_json_atomic(LIBRARY_SEAT_CACHE_FILE, cache)
        .await
}

/// 锁外读盘与内存合并，仅在最终原子落盘的极短临界区内复核 `sessions.portal` 版本号，
/// 既减少持锁阻塞并发账号操作，又杜绝登出清理缓存后被迟到异步请求复活旧缓存。
async fn commit_cache_if_session_matches<F>(
    state: &AppState,
    expected_version: u64,
    mutate: F,
) -> Result<StoredLibrarySeatCache, String>
where
    F: FnOnce(&mut StoredLibrarySeatCache),
{
    if state.sessions.lock().await.portal != expected_version {
        return Err("账号已切换，已丢弃旧会话的结果".to_string());
    }
    let mut cache = load_cache(state).await.ok().flatten().unwrap_or_default();
    mutate(&mut cache);
    enrich_my_seat_id(&mut cache.my_seat, &cache.zones);

    let session = state.sessions.lock().await;
    if session.portal != expected_version {
        return Err("账号已切换，已丢弃旧会话的结果".to_string());
    }
    save_cache(state, &cache).await?;
    Ok(cache)
}

fn load_qd_cookies(state: &AppState) -> Result<Vec<StoredCookie>, String> {
    // 复用既有 `qd.wzbc.edu.cn` 会话保险库（保持存量用户零迁移）。
    state.vault.load_cookies("electricity")
}

/// 供账号登录兜底验真（兼容无校内寝室导致电费返回 10001/10002 的走读生）与会话检测调用。
pub async fn probe_library_seat_cookies(
    state: &AppState,
    cookies: &[StoredCookie],
) -> Result<LibrarySeatProbeStatus, String> {
    if cookies.is_empty() {
        return Ok(LibrarySeatProbeStatus::Unauthenticated);
    }
    let resp = state
        .http
        .post_form(
            LIBRARY_SEAT_API_URL,
            cookies,
            &[("act", "读取我的座位")],
            Some(LIBRARY_SEAT_MAIN_URL),
        )
        .await?;
    if resp.status != 200 {
        return Err(format!("图书馆座位服务返回 HTTP {}", resp.status));
    }
    match parse_my_seat_response(&resp.body, now_iso_shanghai())? {
        LibrarySeatApiOutcome::Ok(_) => Ok(LibrarySeatProbeStatus::Authenticated),
        LibrarySeatApiOutcome::SessionExpired => Ok(LibrarySeatProbeStatus::Expired),
        LibrarySeatApiOutcome::HtmlErrorPage(msg) => Ok(LibrarySeatProbeStatus::Error(msg)),
        LibrarySeatApiOutcome::SeatTaken(msg) | LibrarySeatApiOutcome::SeatUnavailable(msg) => {
            Ok(LibrarySeatProbeStatus::Error(msg))
        }
        LibrarySeatApiOutcome::BusinessError { code, msg } => Ok(LibrarySeatProbeStatus::Error(
            format!("图书馆座位服务返回异常（code={}）：{}", code, msg),
        )),
    }
}

pub async fn fetch_my_seat_raw(
    state: &AppState,
    cookies: &[StoredCookie],
) -> Result<LibrarySeatApiOutcome<MySeatFetchResult>, String> {
    let local_sent_ms = now_shanghai_ms();
    let resp = state
        .http
        .post_form(
            LIBRARY_SEAT_API_URL,
            cookies,
            &[("act", "读取我的座位")],
            Some(LIBRARY_SEAT_MAIN_URL),
        )
        .await?;
    let local_received_ms = now_shanghai_ms();
    if resp.status != 200 {
        return Err(format!("图书馆座位服务返回异常状态码 HTTP {}", resp.status));
    }
    let now = now_iso_shanghai();
    match parse_my_seat_response(&resp.body, now)? {
        LibrarySeatApiOutcome::Ok(my_seat) => Ok(LibrarySeatApiOutcome::Ok(MySeatFetchResult {
            my_seat,
            server_date_ms: resp.server_date_ms,
            local_sent_ms,
            local_received_ms,
        })),
        LibrarySeatApiOutcome::SessionExpired => Ok(LibrarySeatApiOutcome::SessionExpired),
        LibrarySeatApiOutcome::SeatTaken(m) => Ok(LibrarySeatApiOutcome::SeatTaken(m)),
        LibrarySeatApiOutcome::SeatUnavailable(m) => Ok(LibrarySeatApiOutcome::SeatUnavailable(m)),
        LibrarySeatApiOutcome::HtmlErrorPage(m) => Ok(LibrarySeatApiOutcome::HtmlErrorPage(m)),
        LibrarySeatApiOutcome::BusinessError { code, msg } => {
            Ok(LibrarySeatApiOutcome::BusinessError { code, msg })
        }
    }
}

pub async fn fetch_zone_seats_raw(
    state: &AppState,
    cookies: &[StoredCookie],
    zone: &str,
) -> Result<LibrarySeatApiOutcome<ZoneFetchResult>, String> {
    let trimmed = zone.trim();
    if !is_valid_library_zone(trimmed) {
        return Err(format!("不支持查询区域「{}」（已排除测试区）", trimmed));
    }
    let local_sent_ms = now_shanghai_ms();
    let resp = state
        .http
        .post_form(
            LIBRARY_SEAT_API_URL,
            cookies,
            &[("act", "读取座位信息"), ("zone", trimmed)],
            Some(LIBRARY_SEAT_MAIN_URL),
        )
        .await?;
    let local_received_ms = now_shanghai_ms();
    if resp.status != 200 {
        return Err(format!(
            "读取区域「{}」座位信息返回异常状态码 HTTP {}",
            trimmed, resp.status
        ));
    }
    let now = now_iso_shanghai();
    match parse_zone_seats_response(&resp.body, trimmed, now)? {
        LibrarySeatApiOutcome::Ok(zone_snap) => Ok(LibrarySeatApiOutcome::Ok(ZoneFetchResult {
            zone: zone_snap,
            server_date_ms: resp.server_date_ms,
            local_sent_ms,
            local_received_ms,
        })),
        LibrarySeatApiOutcome::SessionExpired => Ok(LibrarySeatApiOutcome::SessionExpired),
        LibrarySeatApiOutcome::SeatTaken(m) => Ok(LibrarySeatApiOutcome::SeatTaken(m)),
        LibrarySeatApiOutcome::SeatUnavailable(m) => Ok(LibrarySeatApiOutcome::SeatUnavailable(m)),
        LibrarySeatApiOutcome::HtmlErrorPage(m) => Ok(LibrarySeatApiOutcome::HtmlErrorPage(m)),
        LibrarySeatApiOutcome::BusinessError { code, msg } => {
            Ok(LibrarySeatApiOutcome::BusinessError { code, msg })
        }
    }
}

pub async fn mark_qd_session_expired(state: &AppState, expected_portal_version: u64) {
    let session = state.sessions.lock().await;
    if session.portal != expected_portal_version {
        return;
    }
    drop(session);
    let _ = account_service::update_portal_subsession(
        state,
        "electricity",
        AccountConnectionStatus::Expired,
        Some("校园服务（qd.wzbc.edu.cn）返回 code=2001，会话已失效".to_string()),
        None,
    )
    .await;
}

pub async fn mark_qd_session_authenticated(state: &AppState) {
    let _ = account_service::update_portal_subsession(
        state,
        "electricity",
        AccountConnectionStatus::Authenticated,
        None,
        None,
    )
    .await;
}

/// 供监控引擎将最新拉取到的区域快照原子并入本地缓存（锁外读盘与合并）。
pub async fn persist_zone_snapshot_from_assist(
    state: &AppState,
    expected_portal_version: u64,
    zone_snap: ZoneSeatsSnapshot,
    update_selected_zone: bool,
) -> Result<(), String> {
    let fetched_at = zone_snap.fetched_at.clone();
    let zone_name = zone_snap.zone.clone();
    let _ = commit_cache_if_session_matches(state, expected_portal_version, |cache| {
        upsert_zone_in_cache(cache, zone_snap);
        if update_selected_zone {
            cache.last_selected_zone = Some(zone_name);
        }
        cache.last_synced_at = Some(fetched_at);
    })
    .await?;
    Ok(())
}

/// 供监控引擎将最新验活的「我的座位」写入本地缓存（锁外读盘与合并）。
pub async fn persist_my_seat_from_assist(
    state: &AppState,
    expected_portal_version: u64,
    my_seat: MySeatSnapshot,
) -> Result<(), String> {
    let synced_at = my_seat.last_synced_at.clone();
    let _ = commit_cache_if_session_matches(state, expected_portal_version, |cache| {
        cache.my_seat = my_seat;
        if synced_at.is_some() {
            cache.last_synced_at = synced_at;
        }
    })
    .await?;
    Ok(())
}

/// 读取本地缓存的图书馆座位快照（无缓存时返回 EMPTY，严禁模拟数据）。
pub async fn get_snapshot(
    state: &AppState,
    preferred_zone: Option<&str>,
) -> ApiResponse<LibrarySeatSnapshot> {
    match load_cache(state).await {
        Ok(Some(cache)) => {
            let has_any = cache.last_synced_at.is_some()
                || cache.my_seat.last_synced_at.is_some()
                || !cache.zones.is_empty();
            let snap = build_snapshot(cache, preferred_zone);
            if has_any {
                ApiResponse::ok(snap, "已加载本地图书馆座位缓存")
            } else {
                ApiResponse::empty(snap, "尚未同步图书馆座位数据")
            }
        }
        Ok(None) => ApiResponse::empty(empty_snapshot(), "尚未同步图书馆座位数据"),
        Err(err) => ApiResponse::internal_error(err),
    }
}

/// 轻量同步「我的座位与考勤概要」（供首页、详情页及智慧门户一键同步共用）。
pub async fn refresh_my_seat(state: &AppState) -> ApiResponse<LibrarySeatSnapshot> {
    let version = state.sessions.lock().await.portal;
    let cookies = match load_qd_cookies(state) {
        Ok(c) if !c.is_empty() => c,
        Ok(_) => {
            return ApiResponse::unauthenticated(
                "尚未获取校园服务会话（qd.wzbc.edu.cn），请在个人中心智慧门户中授权或补充授权",
            );
        }
        Err(err) => return ApiResponse::internal_error(err),
    };

    let fetched = match fetch_my_seat_raw(state, &cookies).await {
        Ok(LibrarySeatApiOutcome::Ok(res)) => res,
        Ok(LibrarySeatApiOutcome::SessionExpired) => {
            mark_qd_session_expired(state, version).await;
            return ApiResponse::session_expired(
                "校园服务会话已失效（code=2001），请在个人中心重新授权",
            );
        }
        Ok(LibrarySeatApiOutcome::HtmlErrorPage(msg))
        | Ok(LibrarySeatApiOutcome::SeatTaken(msg))
        | Ok(LibrarySeatApiOutcome::SeatUnavailable(msg)) => {
            return ApiResponse::internal_error(msg);
        }
        Ok(LibrarySeatApiOutcome::BusinessError { code, msg }) => {
            return ApiResponse::internal_error(format!(
                "图书馆座位服务返回异常（code={}）：{}",
                code, msg
            ));
        }
        Err(err) => {
            return ApiResponse::internal_error(format!(
                "无法连接图书馆座位服务，请检查校园网连接后重试：{}",
                err
            ));
        }
    };

    let synced_at = fetched.my_seat.last_synced_at.clone();
    let has_seat = fetched.my_seat.has_seat;
    let checked_in = fetched.my_seat.checked_in_today;
    let seat_label = fetched.my_seat.seat_label.clone();
    let cache = match commit_cache_if_session_matches(state, version, |cache| {
        cache.my_seat = fetched.my_seat;
        cache.last_synced_at = synced_at;
    })
    .await
    {
        Ok(c) => c,
        Err(err) => return ApiResponse::internal_error(err),
    };

    mark_qd_session_authenticated(state).await;

    let msg = if has_seat {
        let label = seat_label.unwrap_or_else(|| "已分配座位".to_string());
        if checked_in {
            format!("{} · 今日已签到", label)
        } else {
            format!("{} · 今日尚未签到", label)
        }
    } else {
        "当前暂无已预约的固定座位".to_string()
    };

    ApiResponse::ok(build_snapshot(cache, None), msg)
}

/// 刷新单个有效区域的全部座位（同步刷新我的座位概要，确保状态一致）。
pub async fn refresh_zone(state: &AppState, zone: &str) -> ApiResponse<LibrarySeatSnapshot> {
    let trimmed = zone.trim();
    if !is_valid_library_zone(trimmed) {
        return ApiResponse::validation_error(format!(
            "不支持查询区域「{}」，请选择有效的 6 个楼层区域",
            trimmed
        ));
    }

    let version = state.sessions.lock().await.portal;
    let cookies = match load_qd_cookies(state) {
        Ok(c) if !c.is_empty() => c,
        Ok(_) => {
            return ApiResponse::unauthenticated(
                "尚未获取校园服务会话（qd.wzbc.edu.cn），请在个人中心智慧门户中授权或补充授权",
            );
        }
        Err(err) => return ApiResponse::internal_error(err),
    };

    let my_seat_res = fetch_my_seat_raw(state, &cookies).await;
    let zone_res = fetch_zone_seats_raw(state, &cookies, trimmed).await;

    let my_seat_opt = match my_seat_res {
        Ok(LibrarySeatApiOutcome::Ok(r)) => Some(r.my_seat),
        Ok(LibrarySeatApiOutcome::SessionExpired) => {
            mark_qd_session_expired(state, version).await;
            return ApiResponse::session_expired(
                "校园服务会话已失效（code=2001），请在个人中心重新授权",
            );
        }
        _ => None,
    };

    let zone_fetched = match zone_res {
        Ok(LibrarySeatApiOutcome::Ok(r)) => r,
        Ok(LibrarySeatApiOutcome::SessionExpired) => {
            mark_qd_session_expired(state, version).await;
            return ApiResponse::session_expired(
                "校园服务会话已失效（code=2001），请在个人中心重新授权",
            );
        }
        Ok(LibrarySeatApiOutcome::HtmlErrorPage(msg))
        | Ok(LibrarySeatApiOutcome::SeatTaken(msg))
        | Ok(LibrarySeatApiOutcome::SeatUnavailable(msg)) => {
            return ApiResponse::internal_error(msg);
        }
        Ok(LibrarySeatApiOutcome::BusinessError { code, msg }) => {
            return ApiResponse::internal_error(format!(
                "读取区域「{}」失败（code={}）：{}",
                trimmed, code, msg
            ));
        }
        Err(err) => {
            return ApiResponse::internal_error(format!(
                "无法连接图书馆座位服务，请检查校园网连接后重试：{}",
                err
            ));
        }
    };

    let avail = zone_fetched.zone.available_count;
    let total = zone_fetched.zone.total_count;
    let synced_at = zone_fetched.zone.fetched_at.clone();
    let cache = match commit_cache_if_session_matches(state, version, |cache| {
        if let Some(my_seat) = my_seat_opt {
            cache.my_seat = my_seat;
        }
        upsert_zone_in_cache(cache, zone_fetched.zone);
        cache.last_selected_zone = Some(trimmed.to_string());
        cache.last_synced_at = Some(synced_at);
    })
    .await
    {
        Ok(c) => c,
        Err(err) => return ApiResponse::internal_error(err),
    };

    mark_qd_session_authenticated(state).await;

    ApiResponse::ok(
        build_snapshot(cache, Some(trimmed)),
        format!("{} 已更新：{} / {} 座可预约", trimmed, avail, total),
    )
}

/// 串行温和刷新全部 6 个有效区域（自动排除测试区，每区间隔 120ms，保护校方服务器）。
pub async fn refresh_all_zones(
    state: &AppState,
    preferred_zone: Option<&str>,
) -> ApiResponse<LibrarySeatSnapshot> {
    refresh_all_zones_with_progress(state, preferred_zone, Arc::new(|_| {})).await
}

/// 串行温和刷新全部 6 个有效区域，并逐区通过回调上报实时进度与单区最新余座汇总。
pub async fn refresh_all_zones_with_progress(
    state: &AppState,
    preferred_zone: Option<&str>,
    on_progress: Arc<dyn Fn(LibrarySeatSyncProgress) + Send + Sync>,
) -> ApiResponse<LibrarySeatSnapshot> {
    let total_zones = VALID_LIBRARY_ZONES.len() as u32;
    let version = state.sessions.lock().await.portal;
    let cookies = match load_qd_cookies(state) {
        Ok(c) if !c.is_empty() => c,
        Ok(_) => {
            return ApiResponse::unauthenticated(
                "尚未获取校园服务会话（qd.wzbc.edu.cn），请在个人中心智慧门户中授权或补充授权",
            );
        }
        Err(err) => return ApiResponse::internal_error(err),
    };

    on_progress(LibrarySeatSyncProgress {
        phase: "running".to_string(),
        completed_zones: 0,
        total_zones,
        current_zone: None,
        percent: 5,
        message: "正在刷新当前持座与签到状态…".to_string(),
        latest_zone: None,
    });

    let emit_failed = |msg: &str, completed: u32, current: Option<String>| {
        on_progress(LibrarySeatSyncProgress {
            phase: "failed".to_string(),
            completed_zones: completed,
            total_zones,
            current_zone: current,
            percent: 0,
            message: msg.to_string(),
            latest_zone: None,
        });
    };

    let my_seat_fetched = match fetch_my_seat_raw(state, &cookies).await {
        Ok(LibrarySeatApiOutcome::Ok(r)) => r.my_seat,
        Ok(LibrarySeatApiOutcome::SessionExpired) => {
            mark_qd_session_expired(state, version).await;
            let msg = "校园服务会话已失效（code=2001），请在个人中心重新授权";
            emit_failed(msg, 0, None);
            return ApiResponse::session_expired(msg);
        }
        Ok(LibrarySeatApiOutcome::HtmlErrorPage(msg))
        | Ok(LibrarySeatApiOutcome::SeatTaken(msg))
        | Ok(LibrarySeatApiOutcome::SeatUnavailable(msg)) => {
            emit_failed(&msg, 0, None);
            return ApiResponse::internal_error(msg);
        }
        Ok(LibrarySeatApiOutcome::BusinessError { code, msg }) => {
            let err_msg = format!("图书馆座位服务返回异常（code={}）：{}", code, msg);
            emit_failed(&err_msg, 0, None);
            return ApiResponse::internal_error(err_msg);
        }
        Err(err) => {
            let err_msg = format!("无法连接图书馆座位服务，请检查校园网连接后重试：{}", err);
            emit_failed(&err_msg, 0, None);
            return ApiResponse::internal_error(err_msg);
        }
    };

    let mut fetched_zones: Vec<ZoneSeatsSnapshot> = Vec::with_capacity(VALID_LIBRARY_ZONES.len());
    let mut failed_zones: Vec<String> = Vec::new();

    for (idx, (zone_name, _)) in VALID_LIBRARY_ZONES.iter().enumerate() {
        let completed_before = idx as u32;
        let scanning_pct = (10 + completed_before * 85 / total_zones).min(94) as u8;
        on_progress(LibrarySeatSyncProgress {
            phase: "running".to_string(),
            completed_zones: completed_before,
            total_zones,
            current_zone: Some((*zone_name).to_string()),
            percent: scanning_pct,
            message: format!("正在扫描 {}（{}/{}）…", zone_name, idx + 1, total_zones),
            latest_zone: None,
        });

        if idx > 0 {
            tokio::time::sleep(Duration::from_millis(ZONE_REFRESH_PACE_MS)).await;
        }
        match fetch_zone_seats_raw(state, &cookies, zone_name).await {
            Ok(LibrarySeatApiOutcome::Ok(res)) => {
                let completed_after = (idx + 1) as u32;
                let summary = ZoneSummary {
                    zone: res.zone.zone.clone(),
                    building: res.zone.building.clone(),
                    available_count: Some(res.zone.available_count),
                    total_count: Some(res.zone.total_count),
                    fetched_at: Some(res.zone.fetched_at.clone()),
                };
                let pct = (10 + completed_after * 85 / total_zones).min(95) as u8;
                let done_msg = format!(
                    "已更新 {}（余 {}/{}）",
                    res.zone.zone, res.zone.available_count, res.zone.total_count
                );
                fetched_zones.push(res.zone);
                on_progress(LibrarySeatSyncProgress {
                    phase: "running".to_string(),
                    completed_zones: completed_after,
                    total_zones,
                    current_zone: Some((*zone_name).to_string()),
                    percent: pct,
                    message: done_msg,
                    latest_zone: Some(summary),
                });
            }
            Ok(LibrarySeatApiOutcome::SessionExpired) => {
                mark_qd_session_expired(state, version).await;
                let msg = "校园服务会话已失效（code=2001），请在个人中心重新授权";
                emit_failed(msg, completed_before, Some((*zone_name).to_string()));
                return ApiResponse::session_expired(msg);
            }
            _ => {
                let completed_after = (idx + 1) as u32;
                let pct = (10 + completed_after * 85 / total_zones).min(95) as u8;
                failed_zones.push((*zone_name).to_string());
                on_progress(LibrarySeatSyncProgress {
                    phase: "running".to_string(),
                    completed_zones: completed_after,
                    total_zones,
                    current_zone: Some((*zone_name).to_string()),
                    percent: pct,
                    message: format!("{} 拉取失败，继续扫描其余楼层…", zone_name),
                    latest_zone: None,
                });
            }
        }
    }

    let synced_at = now_iso_shanghai();
    let pref_owned = preferred_zone
        .map(str::trim)
        .filter(|z| is_valid_library_zone(z))
        .map(ToOwned::to_owned);
    let cache = match commit_cache_if_session_matches(state, version, |cache| {
        cache.my_seat = my_seat_fetched;
        for z in fetched_zones {
            upsert_zone_in_cache(cache, z);
        }
        if let Some(pref) = pref_owned {
            cache.last_selected_zone = Some(pref);
        } else if cache.last_selected_zone.is_none() {
            cache.last_selected_zone = cache
                .my_seat
                .zone
                .clone()
                .filter(|z| is_valid_library_zone(z))
                .or_else(|| Some(VALID_LIBRARY_ZONES[0].0.to_string()));
        }
        cache.last_synced_at = Some(synced_at);
    })
    .await
    {
        Ok(c) => c,
        Err(err) => {
            emit_failed(&err, total_zones, None);
            return ApiResponse::internal_error(err);
        }
    };

    mark_qd_session_authenticated(state).await;

    let total_avail: u32 = cache.zones.iter().map(|z| z.available_count).sum();
    let total_seats: u32 = cache.zones.iter().map(|z| z.total_count).sum();
    let msg = if failed_zones.is_empty() {
        format!(
            "已刷新全部 {} 个区域，当前共 {} / {} 座可预约",
            VALID_LIBRARY_ZONES.len(),
            total_avail,
            total_seats
        )
    } else {
        format!(
            "已刷新部分区域（{} 失败），当前共 {} / {} 座可预约",
            failed_zones.join("、"),
            total_avail,
            total_seats
        )
    };

    on_progress(LibrarySeatSyncProgress {
        phase: "completed".to_string(),
        completed_zones: total_zones,
        total_zones,
        current_zone: None,
        percent: 100,
        message: msg.clone(),
        latest_zone: None,
    });

    ApiResponse::ok(build_snapshot(cache, preferred_zone), msg)
}

fn validate_seat_id(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 32 {
        return Err("无效的座位编号（seat_id）".to_string());
    }
    if !trimmed
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
    {
        return Err("座位编号包含非法字符".to_string());
    }
    Ok(trimmed.to_string())
}

/// 预约指定座位（硬拦截非 07:00~21:00 开放时段、进程内互斥 + 5 秒去重、单次无重试 POST）。
pub async fn reserve_seat(
    state: &AppState,
    raw_seat_id: &str,
    zone_hint: Option<&str>,
) -> ApiResponse<LibrarySeatSnapshot> {
    let seat_id = match validate_seat_id(raw_seat_id) {
        Ok(id) => id,
        Err(err) => return ApiResponse::validation_error(err),
    };
    if let Some(z) = zone_hint.map(str::trim).filter(|s| !s.is_empty()) {
        if is_excluded_test_area(z, None) {
            return ApiResponse::validation_error("禁止预约测试区座位");
        }
    }

    let window = compute_service_window(now_shanghai());
    if !window.is_open {
        return ApiResponse::validation_error(format!(
            "当前不在 {} 预约开放时段内（当前北京时间 {}），已拦截本次预约提交以避免无效尝试或消耗额度；若系统时间有误请先校准",
            window.window_label, window.current_time_shanghai
        ));
    }

    let mut write_guard = match seat_write_guard().try_lock() {
        Ok(guard) => guard,
        Err(_) => {
            return ApiResponse::validation_error("已有预约或取消请求正在提交中，请勿重复点击");
        }
    };
    if let Err(err) = write_guard.check_and_record("reserve", &seat_id, now_shanghai_ms()) {
        return ApiResponse::validation_error(err);
    }

    let version = state.sessions.lock().await.portal;
    let cookies = match load_qd_cookies(state) {
        Ok(c) if !c.is_empty() => c,
        Ok(_) => {
            return ApiResponse::unauthenticated(
                "尚未获取校园服务会话（qd.wzbc.edu.cn），请在个人中心授权后再预约",
            );
        }
        Err(err) => return ApiResponse::internal_error(err),
    };

    // 关键安全约束：写操作严格使用 post_form_once（严禁超时自动重试消耗当日唯一额度）
    let resp = match state
        .http
        .post_form_once(
            LIBRARY_SEAT_API_URL,
            &cookies,
            &[("act", "预约座位"), ("seat_id", seat_id.as_str())],
            Some(LIBRARY_SEAT_MAIN_URL),
        )
        .await
    {
        Ok(r) => r,
        Err(err) => {
            return ApiResponse::internal_error(format!(
                "预约请求网络异常（已停止，未自动重试，请刷新确认是否已成功落座）：{}",
                err
            ));
        }
    };

    if resp.status != 200 {
        return ApiResponse::internal_error(format!(
            "预约接口返回异常状态码 HTTP {}，请刷新我的座位核实状态",
            resp.status
        ));
    }

    let synced_at = now_iso_shanghai();
    let action_outcome = match parse_seat_action_response(&resp.body, synced_at.clone()) {
        Ok(o) => o,
        Err(err) => return ApiResponse::internal_error(err),
    };

    match action_outcome {
        LibrarySeatApiOutcome::SessionExpired => {
            mark_qd_session_expired(state, version).await;
            ApiResponse::session_expired("校园服务会话已失效（code=2001），请在个人中心重新授权")
        }
        LibrarySeatApiOutcome::HtmlErrorPage(msg) => ApiResponse::internal_error(msg),
        LibrarySeatApiOutcome::SeatTaken(msg) => {
            let updated_snap = refresh_zone_after_conflict(state, version, &cookies, zone_hint).await;
            ApiResponse {
                ok: false,
                code: crate::shared::ApiCode::ValidationError,
                message: format!("{}（10003），已为你刷新该区域最新余座，请另选座位", msg),
                data: updated_snap,
            }
        }
        LibrarySeatApiOutcome::SeatUnavailable(msg) => {
            let updated_snap = refresh_zone_after_conflict(state, version, &cookies, zone_hint).await;
            ApiResponse {
                ok: false,
                code: crate::shared::ApiCode::ValidationError,
                message: format!("{}（10007），该座位已停用，不可预约", msg),
                data: updated_snap,
            }
        }
        LibrarySeatApiOutcome::BusinessError { code, msg } => ApiResponse::internal_error(format!(
            "预约失败（错误代码 {}）：{}",
            code, msg
        )),
        LibrarySeatApiOutcome::Ok((server_msg, inline_seat)) => {
            // 成功后立刻以 `读取我的座位` 复查作为权威来源，缓解写接口成功返回体字段未实测风险
            let authoritative_seat = match fetch_my_seat_raw(state, &cookies).await {
                Ok(LibrarySeatApiOutcome::Ok(res)) if res.my_seat.has_seat => Some(res.my_seat),
                _ => inline_seat,
            };

            let target_zone = zone_hint
                .map(str::trim)
                .filter(|z| is_valid_library_zone(z))
                .map(ToOwned::to_owned)
                .or_else(|| {
                    authoritative_seat
                        .as_ref()
                        .and_then(|s| s.zone.clone())
                        .filter(|z| is_valid_library_zone(z))
                });

            let refreshed_zone = match target_zone.as_deref() {
                Some(z) => match fetch_zone_seats_raw(state, &cookies, z).await {
                    Ok(LibrarySeatApiOutcome::Ok(res)) => Some(res.zone),
                    _ => None,
                },
                None => None,
            };

            let target_zone_for_cache = target_zone.clone();
            let cache = match commit_cache_if_session_matches(state, version, |cache| {
                if let Some(mut seat) = authoritative_seat {
                    if seat.seat_id.is_none() {
                        seat.seat_id = Some(seat_id.clone());
                    }
                    cache.my_seat = seat;
                }
                if let Some(z_snap) = refreshed_zone {
                    upsert_zone_in_cache(cache, z_snap);
                }
                if let Some(z_name) = target_zone_for_cache {
                    cache.last_selected_zone = Some(z_name);
                }
                cache.last_synced_at = Some(synced_at);
            })
            .await
            {
                Ok(c) => c,
                Err(err) => return ApiResponse::internal_error(err),
            };

            mark_qd_session_authenticated(state).await;

            let label = cache
                .my_seat
                .seat_label
                .clone()
                .unwrap_or_else(|| format!("座位 #{}", seat_id));
            ApiResponse::ok(
                build_snapshot(cache, target_zone.as_deref()),
                format!(
                    "{}（{}）。请于每日 07:00~21:00 在对应区域现场扫码签到，30 天内需出勤满 22 天",
                    server_msg, label
                ),
            )
        }
    }
}

/// 取消当前已预约的固定座位（开放时段硬拦截、进程内互斥 + 5 秒去重、单次无重试 POST）。
pub async fn cancel_seat(
    state: &AppState,
    raw_seat_id: &str,
    zone_hint: Option<&str>,
) -> ApiResponse<LibrarySeatSnapshot> {
    let window = compute_service_window(now_shanghai());
    if !window.is_open {
        return ApiResponse::validation_error(format!(
            "当前不在 {} 开放时段内（当前北京时间 {}），已拦截本次取消操作；如需核实可前往官方预约页",
            window.window_label, window.current_time_shanghai
        ));
    }

    let mut write_guard = match seat_write_guard().try_lock() {
        Ok(guard) => guard,
        Err(_) => {
            return ApiResponse::validation_error("已有预约或取消请求正在提交中，请勿重复点击");
        }
    };

    let version = state.sessions.lock().await.portal;
    let cookies = match load_qd_cookies(state) {
        Ok(c) if !c.is_empty() => c,
        Ok(_) => {
            return ApiResponse::unauthenticated(
                "尚未获取校园服务会话（qd.wzbc.edu.cn），请在个人中心授权后再操作",
            );
        }
        Err(err) => return ApiResponse::internal_error(err),
    };

    let mut resolved_seat_id = raw_seat_id.trim().to_string();
    let mut resolved_zone = zone_hint
        .map(str::trim)
        .filter(|z| is_valid_library_zone(z))
        .map(ToOwned::to_owned);

    if resolved_seat_id.is_empty() {
        let cached = load_cache(state).await.ok().flatten().unwrap_or_default();
        if resolved_zone.is_none() {
            resolved_zone = cached
                .my_seat
                .zone
                .clone()
                .filter(|z| is_valid_library_zone(z));
        }
        if let Some(id) = cached.my_seat.seat_id {
            resolved_seat_id = id;
        } else if let Some(ref z_name) = resolved_zone {
            if let Ok(LibrarySeatApiOutcome::Ok(zone_res)) =
                fetch_zone_seats_raw(state, &cookies, z_name).await
            {
                if let Some(mine) = find_my_seat_in_zone(&zone_res.zone, &cached.my_seat) {
                    resolved_seat_id = mine.seat_id;
                }
            }
        }
    }

    let seat_id = match validate_seat_id(&resolved_seat_id) {
        Ok(id) => id,
        Err(_) => {
            return ApiResponse::validation_error(
                "未能定位当前座位的内部编号，请先刷新所在楼层座位图或通过官方预约页取消",
            );
        }
    };
    if let Err(err) = write_guard.check_and_record("cancel", &seat_id, now_shanghai_ms()) {
        return ApiResponse::validation_error(err);
    }

    let resp = match state
        .http
        .post_form_once(
            LIBRARY_SEAT_API_URL,
            &cookies,
            &[("act", "取消预约"), ("seat_id", seat_id.as_str())],
            Some(LIBRARY_SEAT_MAIN_URL),
        )
        .await
    {
        Ok(r) => r,
        Err(err) => {
            return ApiResponse::internal_error(format!(
                "取消预约请求网络异常（未自动重试，请刷新确认最新状态）：{}",
                err
            ));
        }
    };

    if resp.status != 200 {
        return ApiResponse::internal_error(format!(
            "取消预约接口返回异常状态码 HTTP {}，请刷新核实状态",
            resp.status
        ));
    }

    let synced_at = now_iso_shanghai();
    let action_outcome = match parse_seat_action_response(&resp.body, synced_at.clone()) {
        Ok(o) => o,
        Err(err) => return ApiResponse::internal_error(err),
    };

    match action_outcome {
        LibrarySeatApiOutcome::SessionExpired => {
            mark_qd_session_expired(state, version).await;
            ApiResponse::session_expired("校园服务会话已失效（code=2001），请在个人中心重新授权")
        }
        LibrarySeatApiOutcome::HtmlErrorPage(msg)
        | LibrarySeatApiOutcome::SeatTaken(msg)
        | LibrarySeatApiOutcome::SeatUnavailable(msg) => ApiResponse::internal_error(msg),
        LibrarySeatApiOutcome::BusinessError { code, msg } => ApiResponse::internal_error(format!(
            "取消预约失败（错误代码 {}）：{}",
            code, msg
        )),
        LibrarySeatApiOutcome::Ok((server_msg, _)) => {
            let authoritative_seat = match fetch_my_seat_raw(state, &cookies).await {
                Ok(LibrarySeatApiOutcome::Ok(res)) => res.my_seat,
                _ => empty_my_seat(Some(synced_at.clone())),
            };

            let refreshed_zone = match resolved_zone.as_deref() {
                Some(z) => match fetch_zone_seats_raw(state, &cookies, z).await {
                    Ok(LibrarySeatApiOutcome::Ok(res)) => Some(res.zone),
                    _ => None,
                },
                None => None,
            };

            let cache = match commit_cache_if_session_matches(state, version, |cache| {
                cache.my_seat = authoritative_seat;
                if let Some(z_snap) = refreshed_zone {
                    upsert_zone_in_cache(cache, z_snap);
                }
                cache.last_synced_at = Some(synced_at);
            })
            .await
            {
                Ok(c) => c,
                Err(err) => return ApiResponse::internal_error(err),
            };

            mark_qd_session_authenticated(state).await;

            ApiResponse::ok(
                build_snapshot(cache, resolved_zone.as_deref()),
                format!("{}。提示：今天主动取消的座位当日无法再次预约", server_msg),
            )
        }
    }
}

fn find_my_seat_in_zone(zone: &ZoneSeatsSnapshot, my_seat: &MySeatSnapshot) -> Option<SeatItem> {
    for sub in &zone.subareas {
        for desk in &sub.desks {
            for seat in &desk.seats {
                if seat.status == SeatStatus::Mine {
                    return Some(seat.clone());
                }
                if my_seat.subarea.as_deref() == Some(seat.subarea.as_str())
                    && my_seat.seat_number.as_deref() == Some(seat.seat_number.as_str())
                {
                    return Some(seat.clone());
                }
            }
        }
    }
    None
}

async fn refresh_zone_after_conflict(
    state: &AppState,
    version: u64,
    cookies: &[StoredCookie],
    zone_hint: Option<&str>,
) -> Option<LibrarySeatSnapshot> {
    let target_zone = zone_hint
        .map(str::trim)
        .filter(|z| is_valid_library_zone(z))?;
    let refreshed = match fetch_zone_seats_raw(state, cookies, target_zone).await {
        Ok(LibrarySeatApiOutcome::Ok(r)) => r.zone,
        _ => return None,
    };
    let synced_at = refreshed.fetched_at.clone();
    let cache = commit_cache_if_session_matches(state, version, |cache| {
        upsert_zone_in_cache(cache, refreshed);
        cache.last_selected_zone = Some(target_zone.to_string());
        cache.last_synced_at = Some(synced_at);
    })
    .await
    .ok()?;
    Some(build_snapshot(cache, Some(target_zone)))
}

pub async fn clear_cache(state: &AppState) -> Result<(), String> {
    state.remove_data_file(LIBRARY_SEAT_CACHE_FILE).await
}

pub fn list_valid_zone_summaries() -> Vec<ZoneSummary> {
    VALID_LIBRARY_ZONES
        .iter()
        .map(|(z, b)| ZoneSummary {
            zone: (*z).to_string(),
            building: (*b).to_string(),
            available_count: None,
            total_count: None,
            fetched_at: None,
        })
        .collect()
}

pub fn resolve_zone_building(zone: &str) -> &'static str {
    building_for_zone(zone)
}
