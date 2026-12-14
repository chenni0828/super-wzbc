use crate::features::library_seat::models::{
    AutoAssistLogEntry, AutoAssistPhase, AutoAssistStartInput, AutoAssistStatus, SeatItem,
    SeatStatus, ZoneSeatsSnapshot,
};
use crate::features::library_seat::parser::{
    compute_service_window, is_valid_library_zone, LibrarySeatApiOutcome, VALID_LIBRARY_ZONES,
};
use crate::features::library_seat::service;
use crate::shared::storage::AppState;
use crate::shared::time::{now_iso_shanghai, now_shanghai, now_shanghai_ms, shanghai_offset};
use crate::shared::ApiResponse;
use chrono::{DateTime, Timelike};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::sync::watch;

pub const LIBRARY_SEAT_AUTO_STATUS_EVENT: &str = "library-seat://auto-status";
pub const MIN_POLL_INTERVAL_SECS: u64 = 5;
pub const DEFAULT_POLL_INTERVAL_SECS: u64 = 10;
pub const ALL_ZONES_POLL_INTERVAL_SECS: u64 = 20;
pub const MAX_POLL_INTERVAL_SECS: u64 = 120;
pub const WATCH_MAX_DURATION_SECS: u64 = 2 * 3600;
const WATCH_MY_SEAT_RECHECK_SECS: i64 = 300;
const SCHEDULE_KEEPALIVE_SECS: u64 = 240;
const SCHEDULE_START_GRACE_MS: i64 = 60_000;
const ALL_ZONES_PACE_MS: u64 = 120;
const HTTP_DATE_HALF_SECOND_COMPENSATION_MS: i64 = 500;
const MAX_CONSECUTIVE_ERRORS: u32 = 3;
const MAX_CANDIDATES: usize = 6;
const MAX_LOG_ENTRIES: usize = 20;

/// 后端硬频控钳位：最小 5 秒、最大 120 秒、默认 10 秒，保护校方同域服务不被高频拖垮。
pub fn clamp_poll_interval(raw: Option<u64>) -> u64 {
    raw.unwrap_or(DEFAULT_POLL_INTERVAL_SECS)
        .clamp(MIN_POLL_INTERVAL_SECS, MAX_POLL_INTERVAL_SECS)
}

/// 根据监控范围决定默认轮询间隔：单楼层 10 秒，全 6 区温和串行 20 秒。
pub fn default_poll_interval_for_scope(watch_all_zones: bool) -> u64 {
    if watch_all_zones {
        ALL_ZONES_POLL_INTERVAL_SECS
    } else {
        DEFAULT_POLL_INTERVAL_SECS
    }
}

/// 根据校方 HTTP `Date` 响应头（秒级）与本地收发时刻估算时钟偏移与往返 RTT：
/// - 使用中点法 `local_sent_ms + rtt / 2` 扣除半程网络时延；
/// - 对 HTTP `Date` 整秒截断施加 `+500ms` 均值补偿（内部参考精度约 ±1s）。
pub fn compute_server_offset_sample(
    server_date_ms: Option<i64>,
    local_sent_ms: i64,
    local_received_ms: i64,
) -> Option<(i64, i64)> {
    let server_ms = server_date_ms?;
    let rtt_ms = local_received_ms.saturating_sub(local_sent_ms).max(0);
    let local_mid_ms = local_sent_ms.saturating_add(rtt_ms / 2);
    let estimated_server_ms = server_ms.saturating_add(HTTP_DATE_HALF_SECOND_COMPENSATION_MS);
    let diff = estimated_server_ms.saturating_sub(local_mid_ms);
    if diff.abs() > 86_400_000 {
        None
    } else {
        Some((diff, rtt_ms))
    }
}

/// 仅当首次采样或新样本往返 RTT 接近/优于历史最小 RTT 时采用新偏移，防止偶发网络抖动污染校时。
pub fn update_best_offset(
    current_offset_ms: &mut Option<i64>,
    best_rtt_ms: &mut Option<i64>,
    sample: Option<(i64, i64)>,
) {
    let Some((offset, rtt)) = sample else {
        return;
    };
    let should_replace = match *best_rtt_ms {
        None => true,
        Some(prev_best) => rtt <= prev_best.saturating_add(50),
    };
    if should_replace {
        *current_offset_ms = Some(offset);
        *best_rtt_ms = Some(match *best_rtt_ms {
            Some(prev_best) => prev_best.min(rtt),
            None => rtt,
        });
    }
}

/// 筛选单个区域中符合分区白名单的所有 `seat_status == "1"` 可预约候选座位（绝不自动提交）。
pub fn select_matching_candidates(
    zone: &ZoneSeatsSnapshot,
    preferred_subareas: &[String],
    limit: usize,
) -> Vec<SeatItem> {
    if limit == 0 {
        return Vec::new();
    }

    let norm_subareas: Vec<String> = preferred_subareas
        .iter()
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| !s.is_empty())
        .collect();

    let mut matched: Vec<SeatItem> = Vec::new();
    for sub in &zone.subareas {
        if !norm_subareas.is_empty()
            && !norm_subareas
                .iter()
                .any(|allowed| sub.subarea.to_ascii_lowercase() == *allowed)
        {
            continue;
        }
        for desk in &sub.desks {
            for seat in &desk.seats {
                if seat.status != SeatStatus::Available {
                    continue;
                }
                matched.push(seat.clone());
                if matched.len() >= limit {
                    return matched;
                }
            }
        }
    }

    matched
}

/// 在多个楼层快照中收集最多 `limit` 个可预约候选座位（全 6 区监控使用）。
pub fn select_matching_candidates_across_zones(
    zones: &[ZoneSeatsSnapshot],
    limit: usize,
) -> Vec<SeatItem> {
    if limit == 0 {
        return Vec::new();
    }
    let mut matched: Vec<SeatItem> = Vec::new();
    for zone in zones {
        let remaining = limit.saturating_sub(matched.len());
        if remaining == 0 {
            break;
        }
        matched.extend(select_matching_candidates(zone, &[], remaining));
    }
    matched
}

fn scope_display_label(watch_all_zones: bool, target_zone: Option<&str>) -> String {
    if watch_all_zones {
        "全部 6 区".to_string()
    } else {
        target_zone.unwrap_or("指定楼层").to_string()
    }
}

struct AutoSeatInner {
    run_id: u64,
    cancel_tx: Option<watch::Sender<bool>>,
    status: AutoAssistStatus,
}

/// 图书馆空位提醒管理器（全局单实例，单一只读监控流 + 可选定时开始，绝不自动代提交预约）。
#[derive(Clone)]
pub struct AutoSeatManager {
    inner: Arc<Mutex<AutoSeatInner>>,
}

impl Default for AutoSeatManager {
    fn default() -> Self {
        Self::new()
    }
}

impl AutoSeatManager {
    pub fn new() -> Self {
        Self {
            inner: Arc::new(Mutex::new(AutoSeatInner {
                run_id: 0,
                cancel_tx: None,
                status: AutoAssistStatus::default(),
            })),
        }
    }

    pub fn get_status(&self) -> AutoAssistStatus {
        self.inner
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .status
            .clone()
    }

    pub fn stop(
        &self,
        reason: &str,
        on_update: Option<Arc<dyn Fn(&AutoAssistStatus) + Send + Sync>>,
    ) -> AutoAssistStatus {
        let snapshot = {
            let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            guard.run_id = guard.run_id.wrapping_add(1);
            if let Some(tx) = guard.cancel_tx.take() {
                let _ = tx.send(true);
            }
            if guard.status.running {
                guard.status.running = false;
                guard.status.phase = AutoAssistPhase::Stopped;
                guard.status.summary = reason.to_string();
                push_log(&mut guard.status.logs, reason.to_string());
            } else if guard.status.phase == AutoAssistPhase::Idle {
                guard.status.summary = reason.to_string();
            }
            guard.status.clone()
        };

        if let Some(cb) = on_update {
            cb(&snapshot);
        }
        snapshot
    }

    pub async fn start(
        &self,
        state: AppState,
        input: AutoAssistStartInput,
        on_update: Arc<dyn Fn(&AutoAssistStatus) + Send + Sync>,
    ) -> ApiResponse<AutoAssistStatus> {
        let watch_all_zones = input.watch_all_zones;
        let target_zone_opt = if watch_all_zones {
            None
        } else {
            let trimmed = input.target_zone.trim().to_string();
            if !is_valid_library_zone(&trimmed) {
                return ApiResponse::validation_error(format!(
                    "无效的监控楼层「{}」（仅支持 6 个有效楼层，已排除测试区）",
                    trimmed
                ));
            }
            Some(trimmed)
        };

        let preferred_subareas = if watch_all_zones {
            Vec::new()
        } else {
            input.preferred_subareas
        };
        let poll_interval_secs = default_poll_interval_for_scope(watch_all_zones);

        let normalized_scheduled_iso = input
            .scheduled_at_iso
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned);

        let scheduled_target_ms = if let Some(ref raw_iso) = normalized_scheduled_iso {
            let Ok(parsed_dt) = DateTime::parse_from_rfc3339(raw_iso) else {
                return ApiResponse::validation_error("定时开始时间格式无效，请重新选择");
            };
            let sh_dt = parsed_dt.with_timezone(&shanghai_offset());
            let sh_secs = sh_dt.hour() * 3600 + sh_dt.minute() * 60 + sh_dt.second();
            if !(7 * 3600..21 * 3600).contains(&sh_secs) {
                return ApiResponse::validation_error(
                    "定时开始时间须位于每日 07:00 ~ 21:00 开放时段内",
                );
            }
            let ms = parsed_dt.timestamp_millis();
            let now_ms = now_shanghai_ms();
            if ms <= now_ms - 5_000 {
                return ApiResponse::validation_error("定时开始时间已过，请选择未来的时间");
            }
            if ms - now_ms > 48 * 3_600_000 {
                return ApiResponse::validation_error("定时开始时间请设置在 48 小时以内");
            }
            Some(ms)
        } else {
            let window = compute_service_window(now_shanghai());
            if !window.is_open {
                return ApiResponse::validation_error(
                    "当前不在 07:00 ~ 21:00 开放时段，请开启「定时开始」预约 07:00 自动开查",
                );
            }
            None
        };

        let cookies = match state.vault.load_cookies("electricity") {
            Ok(c) if !c.is_empty() => c,
            Ok(_) => {
                return ApiResponse::unauthenticated(
                    "尚未获取校园服务登录态，请先前往个人中心授权智慧门户",
                );
            }
            Err(err) => return ApiResponse::internal_error(err),
        };

        // 启动前做一次轻量会话校验与校方时钟采样，并确认用户尚未持座
        let initial_portal_version = state.sessions.lock().await.portal;
        let precheck = match service::fetch_my_seat_raw(&state, &cookies).await {
            Ok(LibrarySeatApiOutcome::Ok(res)) => res,
            Ok(LibrarySeatApiOutcome::SessionExpired) => {
                service::mark_qd_session_expired(&state, initial_portal_version).await;
                return ApiResponse::session_expired(
                    "校园服务登录已失效，请前往个人中心重新授权",
                );
            }
            Ok(LibrarySeatApiOutcome::HtmlErrorPage(msg))
            | Ok(LibrarySeatApiOutcome::SeatTaken(msg))
            | Ok(LibrarySeatApiOutcome::SeatUnavailable(msg)) => {
                return ApiResponse::internal_error(msg);
            }
            Ok(LibrarySeatApiOutcome::BusinessError { code, msg }) => {
                return ApiResponse::internal_error(format!(
                    "启动前校验失败（{}）：{}",
                    code, msg
                ));
            }
            Err(err) => {
                return ApiResponse::internal_error(format!(
                    "无法连接图书馆座位服务，请检查校园网后重试：{}",
                    err
                ));
            }
        };

        let _ = service::persist_my_seat_from_assist(
            &state,
            initial_portal_version,
            precheck.my_seat.clone(),
        )
        .await;

        if precheck.my_seat.has_seat {
            let label = precheck
                .my_seat
                .seat_label
                .unwrap_or_else(|| "当前固定座位".to_string());
            return ApiResponse::validation_error(format!(
                "你当前已有固定座位（{}），无需开启空位提醒",
                label
            ));
        }

        let initial_sample = compute_server_offset_sample(
            precheck.server_date_ms,
            precheck.local_sent_ms,
            precheck.local_received_ms,
        );
        let initial_offset_ms = initial_sample.map(|(off, _)| off);
        let initial_rtt_ms = initial_sample.map(|(_, rtt)| rtt);
        let verified_at = now_iso_shanghai();

        let (cancel_tx, cancel_rx) = watch::channel(false);
        let is_scheduled = scheduled_target_ms.is_some();
        let initial_phase = if is_scheduled {
            AutoAssistPhase::WaitingSchedule
        } else {
            AutoAssistPhase::Polling
        };
        let scope_label = scope_display_label(watch_all_zones, target_zone_opt.as_deref());
        let start_summary = if is_scheduled {
            format!("已定时提醒「{}」，到点自动查空位并弹窗通知", scope_label)
        } else {
            format!("正在盯「{}」空位，发现后立即提醒你确认预约", scope_label)
        };

        let (run_id, initial_snapshot) = {
            let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(prev_tx) = guard.cancel_tx.take() {
                let _ = prev_tx.send(true);
            }
            guard.run_id = guard.run_id.wrapping_add(1);
            let id = guard.run_id;
            guard.cancel_tx = Some(cancel_tx);

            let mut logs = Vec::new();
            push_log(&mut logs, start_summary.clone());

            guard.status = AutoAssistStatus {
                running: true,
                phase: initial_phase,
                watch_all_zones,
                target_zone: target_zone_opt.clone(),
                poll_interval_secs,
                scheduled_at_iso: normalized_scheduled_iso,
                server_offset_ms: initial_offset_ms,
                server_offset_rtt_ms: initial_rtt_ms,
                poll_count: 0,
                last_zone_available_count: None,
                last_checked_at: None,
                last_session_verified_at: Some(verified_at),
                candidates: Vec::new(),
                summary: start_summary.clone(),
                logs,
            };
            (id, guard.status.clone())
        };

        on_update(&initial_snapshot);

        let manager = self.clone();
        tokio::spawn(async move {
            manager
                .run_loop(
                    run_id,
                    initial_portal_version,
                    state,
                    watch_all_zones,
                    target_zone_opt,
                    preferred_subareas,
                    poll_interval_secs,
                    scheduled_target_ms,
                    initial_offset_ms,
                    initial_rtt_ms,
                    cancel_rx,
                    on_update,
                )
                .await;
        });

        ApiResponse::ok(initial_snapshot, start_summary)
    }

    #[allow(clippy::too_many_arguments)]
    async fn run_loop(
        &self,
        run_id: u64,
        portal_version: u64,
        state: AppState,
        watch_all_zones: bool,
        target_zone: Option<String>,
        preferred_subareas: Vec<String>,
        poll_interval_secs: u64,
        scheduled_target_ms: Option<i64>,
        mut server_offset_ms: Option<i64>,
        mut best_rtt_ms: Option<i64>,
        mut cancel_rx: watch::Receiver<bool>,
        on_update: Arc<dyn Fn(&AutoAssistStatus) + Send + Sync>,
    ) {
        let scope_label = scope_display_label(watch_all_zones, target_zone.as_deref());
        let mut consecutive_errors: u32 = 0;

        // 阶段 1（可选）：定时开始等待，期间静默保活会话并校准时钟
        if let Some(target_ms) = scheduled_target_ms {
            let mut last_keepalive_ms = now_shanghai_ms();
            loop {
                if self
                    .is_cancelled_or_switched(run_id, portal_version, &state, &cancel_rx)
                    .await
                {
                    self.finish_if_active(
                        run_id,
                        AutoAssistPhase::Stopped,
                        "空位提醒已停止".to_string(),
                        &on_update,
                    );
                    return;
                }

                let now_ms = now_shanghai_ms();
                let adjusted_now_ms = now_ms.saturating_add(server_offset_ms.unwrap_or(0));
                let remaining_ms = target_ms.saturating_sub(adjusted_now_ms);
                if remaining_ms <= 0 {
                    self.mutate_and_emit(run_id, &on_update, |st| {
                        st.phase = AutoAssistPhase::Polling;
                        st.summary = format!("已到预定时间，正在检查「{}」空位…", scope_label);
                        push_log(&mut st.logs, st.summary.clone());
                    });
                    break;
                }

                if remaining_ms > 20_000
                    && now_ms.saturating_sub(last_keepalive_ms)
                        >= (SCHEDULE_KEEPALIVE_SECS as i64 * 1000)
                {
                    last_keepalive_ms = now_ms;
                    let cookies = state.vault.load_cookies("electricity").unwrap_or_default();
                    match service::fetch_my_seat_raw(&state, &cookies).await {
                        Ok(LibrarySeatApiOutcome::Ok(res)) => {
                            update_best_offset(
                                &mut server_offset_ms,
                                &mut best_rtt_ms,
                                compute_server_offset_sample(
                                    res.server_date_ms,
                                    res.local_sent_ms,
                                    res.local_received_ms,
                                ),
                            );
                            let verified_ts = now_iso_shanghai();
                            let _ = service::persist_my_seat_from_assist(
                                &state,
                                portal_version,
                                res.my_seat.clone(),
                            )
                            .await;
                            if res.my_seat.has_seat {
                                self.finish_if_active(
                                    run_id,
                                    AutoAssistPhase::Stopped,
                                    "检测到你已有固定座位，空位提醒已自动停止".to_string(),
                                    &on_update,
                                );
                                return;
                            }
                            self.mutate_and_emit(run_id, &on_update, |st| {
                                st.server_offset_ms = server_offset_ms;
                                st.server_offset_rtt_ms = best_rtt_ms;
                                st.last_session_verified_at = Some(verified_ts);
                            });
                        }
                        Ok(LibrarySeatApiOutcome::SessionExpired) => {
                            service::mark_qd_session_expired(&state, portal_version).await;
                            self.finish_if_active(
                                run_id,
                                AutoAssistPhase::SessionExpired,
                                "校园服务登录已失效，请前往个人中心重新授权".to_string(),
                                &on_update,
                            );
                            return;
                        }
                        _ => {}
                    }
                }

                let sleep_ms = if remaining_ms > 5_000 {
                    remaining_ms.min(1_000) as u64
                } else {
                    remaining_ms.clamp(25, 200) as u64
                };

                tokio::select! {
                    _ = tokio::time::sleep(Duration::from_millis(sleep_ms)) => {}
                    _ = cancel_rx.changed() => {
                        if *cancel_rx.borrow() {
                            return;
                        }
                    }
                }
            }
        }

        // 阶段 2：温和只读轮询，命中空位立即停机并交由本人二次确认预约
        let polling_started_ms = now_shanghai_ms();
        let mut last_my_seat_recheck_ms = polling_started_ms;

        loop {
            if self
                .is_cancelled_or_switched(run_id, portal_version, &state, &cancel_rx)
                .await
            {
                self.finish_if_active(
                    run_id,
                    AutoAssistPhase::Stopped,
                    "空位提醒已停止".to_string(),
                    &on_update,
                );
                return;
            }

            let loop_now_ms = now_shanghai_ms();
            let window = compute_service_window(now_shanghai());
            let within_schedule_grace = scheduled_target_ms.is_some()
                && loop_now_ms.saturating_sub(polling_started_ms) < SCHEDULE_START_GRACE_MS;

            if !window.is_open && !within_schedule_grace {
                self.finish_if_active(
                    run_id,
                    AutoAssistPhase::Stopped,
                    "当前不在 07:00 ~ 21:00 开放时段，空位提醒已自动停止".to_string(),
                    &on_update,
                );
                return;
            }

            if loop_now_ms.saturating_sub(polling_started_ms)
                >= (WATCH_MAX_DURATION_SECS as i64 * 1000)
            {
                self.finish_if_active(
                    run_id,
                    AutoAssistPhase::Stopped,
                    "空位提醒已连续运行 2 小时，已自动停止".to_string(),
                    &on_update,
                );
                return;
            }

            let cookies = state.vault.load_cookies("electricity").unwrap_or_default();
            if cookies.is_empty() {
                self.finish_if_active(
                    run_id,
                    AutoAssistPhase::SessionExpired,
                    "校园服务登录已失效，请前往个人中心重新授权".to_string(),
                    &on_update,
                );
                return;
            }

            // 每 5 分钟复查一次我的座位，检测是否已在其他端落座或登录失效
            if loop_now_ms.saturating_sub(last_my_seat_recheck_ms)
                >= (WATCH_MY_SEAT_RECHECK_SECS * 1000)
            {
                last_my_seat_recheck_ms = loop_now_ms;
                match service::fetch_my_seat_raw(&state, &cookies).await {
                    Ok(LibrarySeatApiOutcome::Ok(recheck)) => {
                        update_best_offset(
                            &mut server_offset_ms,
                            &mut best_rtt_ms,
                            compute_server_offset_sample(
                                recheck.server_date_ms,
                                recheck.local_sent_ms,
                                recheck.local_received_ms,
                            ),
                        );
                        let verified_ts = now_iso_shanghai();
                        let _ = service::persist_my_seat_from_assist(
                            &state,
                            portal_version,
                            recheck.my_seat.clone(),
                        )
                        .await;
                        if recheck.my_seat.has_seat {
                            let label = recheck
                                .my_seat
                                .seat_label
                                .unwrap_or_else(|| "固定座位".to_string());
                            self.finish_if_active(
                                run_id,
                                AutoAssistPhase::Stopped,
                                format!("检测到你已有固定座位（{}），空位提醒已自动停止", label),
                                &on_update,
                            );
                            return;
                        }
                        self.mutate_and_emit(run_id, &on_update, |st| {
                            st.server_offset_ms = server_offset_ms;
                            st.server_offset_rtt_ms = best_rtt_ms;
                            st.last_session_verified_at = Some(verified_ts);
                        });
                    }
                    Ok(LibrarySeatApiOutcome::SessionExpired) => {
                        service::mark_qd_session_expired(&state, portal_version).await;
                        self.finish_if_active(
                            run_id,
                            AutoAssistPhase::SessionExpired,
                            "校园服务登录已失效，请前往个人中心重新授权".to_string(),
                            &on_update,
                        );
                        return;
                    }
                    _ => {}
                }
            }

            let round_result = if watch_all_zones {
                self.poll_all_zones_once(
                    run_id,
                    portal_version,
                    &state,
                    &cookies,
                    &mut server_offset_ms,
                    &mut best_rtt_ms,
                    &cancel_rx,
                )
                .await
            } else if let Some(ref zone_name) = target_zone {
                self.poll_single_zone_once(
                    portal_version,
                    &state,
                    &cookies,
                    zone_name,
                    &preferred_subareas,
                    &mut server_offset_ms,
                    &mut best_rtt_ms,
                )
                .await
            } else {
                PollRoundOutcome::FatalError("未指定有效监控楼层".to_string())
            };

            match round_result {
                PollRoundOutcome::Cancelled => {
                    self.finish_if_active(
                        run_id,
                        AutoAssistPhase::Stopped,
                        "空位提醒已停止".to_string(),
                        &on_update,
                    );
                    return;
                }
                PollRoundOutcome::CandidatesFound {
                    candidates,
                    total_available,
                    checked_at,
                } => {
                    let first = &candidates[0];
                    let msg = format!(
                        "发现 {} 个空位（{} · {} · {} 桌 {} 号），请点击确认预约",
                        candidates.len(),
                        first.zone,
                        first.subarea,
                        first.desk,
                        first.seat_number
                    );
                    self.mutate_and_emit(run_id, &on_update, |st| {
                        st.running = false;
                        st.phase = AutoAssistPhase::CandidateFound;
                        st.server_offset_ms = server_offset_ms;
                        st.server_offset_rtt_ms = best_rtt_ms;
                        st.poll_count = st.poll_count.saturating_add(1);
                        st.last_zone_available_count = Some(total_available);
                        st.last_checked_at = Some(checked_at);
                        st.candidates = candidates;
                        st.summary = msg.clone();
                        push_log(&mut st.logs, msg);
                    });
                    return;
                }
                PollRoundOutcome::NoMatch {
                    total_available,
                    checked_at,
                } => {
                    consecutive_errors = 0;
                    self.mutate_and_emit(run_id, &on_update, |st| {
                        st.phase = AutoAssistPhase::Polling;
                        st.server_offset_ms = server_offset_ms;
                        st.server_offset_rtt_ms = best_rtt_ms;
                        st.poll_count = st.poll_count.saturating_add(1);
                        st.last_zone_available_count = Some(total_available);
                        st.last_checked_at = Some(checked_at);
                        st.summary = format!("正在盯「{}」空位，暂无符合条件的空座", scope_label);
                    });
                }
                PollRoundOutcome::SessionExpired => {
                    service::mark_qd_session_expired(&state, portal_version).await;
                    self.finish_if_active(
                        run_id,
                        AutoAssistPhase::SessionExpired,
                        "校园服务登录已失效，请前往个人中心重新授权".to_string(),
                        &on_update,
                    );
                    return;
                }
                PollRoundOutcome::FatalError(msg) => {
                    self.finish_if_active(run_id, AutoAssistPhase::Error, msg, &on_update);
                    return;
                }
                PollRoundOutcome::TransientError(err) => {
                    consecutive_errors = consecutive_errors.saturating_add(1);
                    if consecutive_errors >= MAX_CONSECUTIVE_ERRORS {
                        self.finish_if_active(
                            run_id,
                            AutoAssistPhase::Error,
                            format!("连续网络异常，空位提醒已自动暂停：{}", err),
                            &on_update,
                        );
                        return;
                    }
                }
            }

            let jitter_ms = (now_shanghai_ms().unsigned_abs() % 900) as u64;
            let backoff_factor = if consecutive_errors > 0 {
                1u64 << consecutive_errors.min(2)
            } else {
                1
            };
            let wait_ms = poll_interval_secs
                .saturating_mul(1000)
                .saturating_mul(backoff_factor)
                .saturating_add(jitter_ms);

            tokio::select! {
                _ = tokio::time::sleep(Duration::from_millis(wait_ms)) => {}
                _ = cancel_rx.changed() => {
                    if *cancel_rx.borrow() {
                        return;
                    }
                }
            }
        }
    }

    #[allow(clippy::too_many_arguments)]
    async fn poll_single_zone_once(
        &self,
        portal_version: u64,
        state: &AppState,
        cookies: &[crate::shared::vault::StoredCookie],
        zone_name: &str,
        preferred_subareas: &[String],
        server_offset_ms: &mut Option<i64>,
        best_rtt_ms: &mut Option<i64>,
    ) -> PollRoundOutcome {
        match service::fetch_zone_seats_raw(state, cookies, zone_name).await {
            Ok(LibrarySeatApiOutcome::Ok(res)) => {
                update_best_offset(
                    server_offset_ms,
                    best_rtt_ms,
                    compute_server_offset_sample(
                        res.server_date_ms,
                        res.local_sent_ms,
                        res.local_received_ms,
                    ),
                );
                let checked_at = res.zone.fetched_at.clone();
                let avail = res.zone.available_count;
                let _ = service::persist_zone_snapshot_from_assist(
                    state,
                    portal_version,
                    res.zone.clone(),
                    false,
                )
                .await;

                let candidates =
                    select_matching_candidates(&res.zone, preferred_subareas, MAX_CANDIDATES);
                if !candidates.is_empty() {
                    PollRoundOutcome::CandidatesFound {
                        candidates,
                        total_available: avail,
                        checked_at,
                    }
                } else {
                    PollRoundOutcome::NoMatch {
                        total_available: avail,
                        checked_at,
                    }
                }
            }
            Ok(LibrarySeatApiOutcome::SessionExpired) => PollRoundOutcome::SessionExpired,
            Ok(LibrarySeatApiOutcome::HtmlErrorPage(msg))
            | Ok(LibrarySeatApiOutcome::SeatTaken(msg))
            | Ok(LibrarySeatApiOutcome::SeatUnavailable(msg)) => PollRoundOutcome::FatalError(msg),
            Ok(LibrarySeatApiOutcome::BusinessError { code, msg }) => {
                PollRoundOutcome::FatalError(format!("服务返回异常（{}）：{}", code, msg))
            }
            Err(err) => PollRoundOutcome::TransientError(err),
        }
    }

    #[allow(clippy::too_many_arguments)]
    async fn poll_all_zones_once(
        &self,
        run_id: u64,
        portal_version: u64,
        state: &AppState,
        cookies: &[crate::shared::vault::StoredCookie],
        server_offset_ms: &mut Option<i64>,
        best_rtt_ms: &mut Option<i64>,
        cancel_rx: &watch::Receiver<bool>,
    ) -> PollRoundOutcome {
        let mut fetched_zones: Vec<ZoneSeatsSnapshot> = Vec::with_capacity(VALID_LIBRARY_ZONES.len());
        let mut total_available: u32 = 0;
        let mut last_checked_at = now_iso_shanghai();
        let mut last_err: Option<String> = None;

        for (idx, (zone_name, _)) in VALID_LIBRARY_ZONES.iter().enumerate() {
            if self
                .is_cancelled_or_switched(run_id, portal_version, state, cancel_rx)
                .await
            {
                return PollRoundOutcome::Cancelled;
            }
            if idx > 0 {
                tokio::time::sleep(Duration::from_millis(ALL_ZONES_PACE_MS)).await;
            }

            match service::fetch_zone_seats_raw(state, cookies, zone_name).await {
                Ok(LibrarySeatApiOutcome::Ok(res)) => {
                    update_best_offset(
                        server_offset_ms,
                        best_rtt_ms,
                        compute_server_offset_sample(
                            res.server_date_ms,
                            res.local_sent_ms,
                            res.local_received_ms,
                        ),
                    );
                    last_checked_at = res.zone.fetched_at.clone();
                    total_available = total_available.saturating_add(res.zone.available_count);
                    let _ = service::persist_zone_snapshot_from_assist(
                        state,
                        portal_version,
                        res.zone.clone(),
                        false,
                    )
                    .await;

                    let quick_hits = select_matching_candidates(&res.zone, &[], MAX_CANDIDATES);
                    fetched_zones.push(res.zone);
                    if !quick_hits.is_empty() {
                        return PollRoundOutcome::CandidatesFound {
                            candidates: quick_hits,
                            total_available,
                            checked_at: last_checked_at,
                        };
                    }
                }
                Ok(LibrarySeatApiOutcome::SessionExpired) => {
                    return PollRoundOutcome::SessionExpired;
                }
                Ok(LibrarySeatApiOutcome::HtmlErrorPage(msg))
                | Ok(LibrarySeatApiOutcome::SeatTaken(msg))
                | Ok(LibrarySeatApiOutcome::SeatUnavailable(msg)) => {
                    return PollRoundOutcome::FatalError(msg);
                }
                Ok(LibrarySeatApiOutcome::BusinessError { code, msg }) => {
                    return PollRoundOutcome::FatalError(format!(
                        "服务返回异常（{}）：{}",
                        code, msg
                    ));
                }
                Err(err) => {
                    last_err = Some(err);
                }
            }
        }

        if fetched_zones.is_empty() {
            return PollRoundOutcome::TransientError(
                last_err.unwrap_or_else(|| "无法连接图书馆座位服务".to_string()),
            );
        }

        let candidates = select_matching_candidates_across_zones(&fetched_zones, MAX_CANDIDATES);
        if !candidates.is_empty() {
            PollRoundOutcome::CandidatesFound {
                candidates,
                total_available,
                checked_at: last_checked_at,
            }
        } else {
            PollRoundOutcome::NoMatch {
                total_available,
                checked_at: last_checked_at,
            }
        }
    }

    async fn is_cancelled_or_switched(
        &self,
        run_id: u64,
        portal_version: u64,
        state: &AppState,
        cancel_rx: &watch::Receiver<bool>,
    ) -> bool {
        if *cancel_rx.borrow() {
            return true;
        }
        let current_run = self.inner.lock().unwrap_or_else(|e| e.into_inner()).run_id;
        if current_run != run_id {
            return true;
        }
        let current_portal_version = state.sessions.lock().await.portal;
        current_portal_version != portal_version
    }

    fn mutate_and_emit<F>(
        &self,
        run_id: u64,
        on_update: &Arc<dyn Fn(&AutoAssistStatus) + Send + Sync>,
        mutate: F,
    ) where
        F: FnOnce(&mut AutoAssistStatus),
    {
        let maybe_snap = {
            let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            if guard.run_id != run_id {
                None
            } else {
                mutate(&mut guard.status);
                Some(guard.status.clone())
            }
        };
        if let Some(snap) = maybe_snap {
            on_update(&snap);
        }
    }

    fn finish_if_active(
        &self,
        run_id: u64,
        phase: AutoAssistPhase,
        summary: String,
        on_update: &Arc<dyn Fn(&AutoAssistStatus) + Send + Sync>,
    ) {
        self.mutate_and_emit(run_id, on_update, |st| {
            st.running = false;
            st.phase = phase;
            st.summary = summary.clone();
            push_log(&mut st.logs, summary);
        });
    }
}

enum PollRoundOutcome {
    Cancelled,
    CandidatesFound {
        candidates: Vec<SeatItem>,
        total_available: u32,
        checked_at: String,
    },
    NoMatch {
        total_available: u32,
        checked_at: String,
    },
    SessionExpired,
    FatalError(String),
    TransientError(String),
}

fn push_log(logs: &mut Vec<AutoAssistLogEntry>, message: String) {
    logs.push(AutoAssistLogEntry {
        timestamp: now_iso_shanghai(),
        message,
    });
    if logs.len() > MAX_LOG_ENTRIES {
        let excess = logs.len() - MAX_LOG_ENTRIES;
        logs.drain(0..excess);
    }
}
