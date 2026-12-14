use crate::features::library_seat::models::{
    AutoAssistLogEntry, AutoAssistPhase, AutoAssistStartInput, AutoAssistStatus, AutoAssistTrigger,
    SeatItem, SeatStatus, ZoneSeatsSnapshot,
};
use crate::features::library_seat::parser::{
    compute_service_window, is_valid_library_zone, LibrarySeatApiOutcome,
};
use crate::features::library_seat::service;
use crate::shared::storage::AppState;
use crate::shared::time::{now_iso_shanghai, now_shanghai, now_shanghai_ms, parse_iso_to_ms};
use crate::shared::ApiResponse;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::sync::watch;

pub const LIBRARY_SEAT_AUTO_STATUS_EVENT: &str = "library-seat://auto-status";
pub const MIN_POLL_INTERVAL_SECS: u64 = 5;
pub const DEFAULT_POLL_INTERVAL_SECS: u64 = 10;
pub const MAX_POLL_INTERVAL_SECS: u64 = 120;
pub const WATCH_MAX_DURATION_SECS: u64 = 2 * 3600;
const WATCH_MY_SEAT_RECHECK_SECS: i64 = 300;
const SCHEDULE_KEEPALIVE_SECS: u64 = 240;
const SCHEDULE_POST_WINDOW_MAX_SECS: u64 = 180;
const HTTP_DATE_HALF_SECOND_COMPENSATION_MS: i64 = 500;
const MAX_CONSECUTIVE_ERRORS: u32 = 3;
const MAX_CANDIDATES: usize = 6;
const MAX_LOG_ENTRIES: usize = 20;

/// 后端硬频控钳位：最小 5 秒、最大 120 秒、默认 10 秒，保护校方同域服务（含电费）不被高频拖垮。
pub fn clamp_poll_interval(raw: Option<u64>) -> u64 {
    raw.unwrap_or(DEFAULT_POLL_INTERVAL_SECS)
        .clamp(MIN_POLL_INTERVAL_SECS, MAX_POLL_INTERVAL_SECS)
}

/// 根据校方 HTTP `Date` 响应头（秒级）与本地收发时刻估算时钟偏移与往返 RTT：
/// - 使用中点法 `local_sent_ms + rtt / 2` 扣除半程网络时延；
/// - 对 HTTP `Date` 整秒截断施加 `+500ms` 均值补偿（综合参考精度约 ±1s）。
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

/// 按用户偏好筛选目标区域中所有 `seat_status == "1"` 的可预约候选座位（绝不自动提交，仅筛选推送）。
pub fn select_matching_candidates(
    zone: &ZoneSeatsSnapshot,
    preferred_subareas: &[String],
    preferred_keywords: &[String],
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
    let norm_keywords: Vec<String> = preferred_keywords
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
                if !norm_keywords.is_empty() {
                    let desk_lower = seat.desk.to_ascii_lowercase();
                    let num_lower = seat.seat_number.to_ascii_lowercase();
                    let id_lower = seat.seat_id.to_ascii_lowercase();
                    let combo = format!("{}-{}", desk_lower, num_lower);
                    let hit = norm_keywords.iter().any(|kw| {
                        desk_lower == *kw
                            || num_lower == *kw
                            || id_lower == *kw
                            || combo.contains(kw)
                            || num_lower.ends_with(kw)
                    });
                    if !hit {
                        continue;
                    }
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

struct AutoSeatInner {
    run_id: u64,
    cancel_tx: Option<watch::Sender<bool>>,
    status: AutoAssistStatus,
}

/// 受控半自动辅助管理器（全局单实例，严格只读监控/准点校时/会话验活，绝不自动代提交预约）。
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
        let target_zone = input.target_zone.trim().to_string();
        if !is_valid_library_zone(&target_zone) {
            return ApiResponse::validation_error(format!(
                "无效的监控区域「{}」（仅支持 6 个有效楼层区域，已排除测试区）",
                target_zone
            ));
        }

        let poll_interval_secs = clamp_poll_interval(input.poll_interval_secs);

        if input.trigger == AutoAssistTrigger::Watch {
            let window = compute_service_window(now_shanghai());
            if !window.is_open {
                return ApiResponse::validation_error(format!(
                    "当前不在 {} 开放时段（当前北京时间 {}），无法启动拾漏监控；如需次日准点抢座，请切换「准点放号校时」模式",
                    window.window_label, window.current_time_shanghai
                ));
            }
        }

        let scheduled_target_ms = if input.trigger == AutoAssistTrigger::Scheduled {
            let Some(raw_iso) = input
                .scheduled_at_iso
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            else {
                return ApiResponse::validation_error("准点放号辅助必须指定目标时间");
            };
            let Some(ms) = parse_iso_to_ms(raw_iso) else {
                return ApiResponse::validation_error("目标时间格式无效，请重新选择准点时间");
            };
            let now_ms = now_shanghai_ms();
            if ms <= now_ms - 5_000 {
                return ApiResponse::validation_error("目标准点时间已过，请选择未来的时间");
            }
            if ms - now_ms > 48 * 3_600_000 {
                return ApiResponse::validation_error(
                    "会话最长难以维持超 48 小时，请将准点倒计时设在 48 小时以内",
                );
            }
            Some(ms)
        } else {
            None
        };

        let cookies = match state.vault.load_cookies("electricity") {
            Ok(c) if !c.is_empty() => c,
            Ok(_) => {
                return ApiResponse::unauthenticated(
                    "尚未获取校园服务会话（qd.wzbc.edu.cn），请先在个人中心授权智慧门户",
                );
            }
            Err(err) => return ApiResponse::internal_error(err),
        };

        // 启动前立即做一次轻量验活 + 校方 HTTP Date 时钟校准，并检查是否已持座
        let initial_portal_version = state.sessions.lock().await.portal;
        let precheck = match service::fetch_my_seat_raw(&state, &cookies).await {
            Ok(LibrarySeatApiOutcome::Ok(res)) => res,
            Ok(LibrarySeatApiOutcome::SessionExpired) => {
                service::mark_qd_session_expired(&state, initial_portal_version).await;
                return ApiResponse::session_expired(
                    "启动前验活发现会话已失效（code=2001），请先前往个人中心重新授权",
                );
            }
            Ok(LibrarySeatApiOutcome::HtmlErrorPage(msg))
            | Ok(LibrarySeatApiOutcome::SeatTaken(msg))
            | Ok(LibrarySeatApiOutcome::SeatUnavailable(msg)) => {
                return ApiResponse::internal_error(msg);
            }
            Ok(LibrarySeatApiOutcome::BusinessError { code, msg }) => {
                return ApiResponse::internal_error(format!(
                    "启动前校验失败（code={}）：{}",
                    code, msg
                ));
            }
            Err(err) => {
                return ApiResponse::internal_error(format!(
                    "启动前无法连接图书馆座位服务：{}",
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
                .unwrap_or_else(|| "已分配座位".to_string());
            return ApiResponse::validation_error(format!(
                "你当前已持有固定座位（{}），无需启动余座监控；请记得每日 07:00~21:00 现场扫码签到",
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
        let initial_phase = match input.trigger {
            AutoAssistTrigger::Scheduled => AutoAssistPhase::WaitingSchedule,
            AutoAssistTrigger::Watch => AutoAssistPhase::Polling,
        };
        let start_summary = match input.trigger {
            AutoAssistTrigger::Scheduled => format!(
                "已开启「{}」准点辅助，期间每 4 分钟自动验活会话，到点自动筛选可预约空座",
                target_zone
            ),
            AutoAssistTrigger::Watch => format!(
                "正在监控「{}」余座（每 {} 秒安全轮询，最长 2 小时，21:00 自动停止），命中后交由你一键确认提交",
                target_zone, poll_interval_secs
            ),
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
            let offset_note = match initial_offset_ms {
                Some(ms) => format!("（参考时钟偏移 ≈ {:+} ms，HTTP Date 秒级精度）", ms),
                None => String::new(),
            };
            push_log(
                &mut logs,
                format!("会话验活通过{}，开始「{}」辅助任务", offset_note, target_zone),
            );

            guard.status = AutoAssistStatus {
                running: true,
                phase: initial_phase,
                trigger: Some(input.trigger),
                target_zone: Some(target_zone.clone()),
                poll_interval_secs,
                scheduled_at_iso: input.scheduled_at_iso.clone(),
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
        let preferred_subareas = input.preferred_subareas;
        let preferred_keywords = input.preferred_keywords;
        let trigger = input.trigger;

        tokio::spawn(async move {
            manager
                .run_loop(
                    run_id,
                    initial_portal_version,
                    state,
                    trigger,
                    target_zone,
                    preferred_subareas,
                    preferred_keywords,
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
        trigger: AutoAssistTrigger,
        target_zone: String,
        preferred_subareas: Vec<String>,
        preferred_keywords: Vec<String>,
        poll_interval_secs: u64,
        scheduled_target_ms: Option<i64>,
        mut server_offset_ms: Option<i64>,
        mut best_rtt_ms: Option<i64>,
        mut cancel_rx: watch::Receiver<bool>,
        on_update: Arc<dyn Fn(&AutoAssistStatus) + Send + Sync>,
    ) {
        let mut consecutive_errors: u32 = 0;

        // 阶段 1：若为准点模式，等待到校准后的目标时刻，期间每 4 分钟轻量验活会话 + 重新校时
        if trigger == AutoAssistTrigger::Scheduled {
            if let Some(target_ms) = scheduled_target_ms {
                let mut last_keepalive_ms = now_shanghai_ms();
                loop {
                    if self.is_cancelled_or_switched(run_id, portal_version, &state, &cancel_rx).await
                    {
                        self.finish_if_active(
                            run_id,
                            AutoAssistPhase::Stopped,
                            "辅助任务已停止".to_string(),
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
                            st.summary = format!(
                                "已到达目标时刻，正在拉取「{}」最新座位图…",
                                target_zone
                            );
                            push_log(
                                &mut st.logs,
                                format!("到达准点时刻，开始拉取「{}」实时空座", target_zone),
                            );
                        });
                        break;
                    }

                    // 距离开抢 > 20 秒且距上次验活 >= 4 分钟时执行一次轻量会话验活与再校时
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
                                        "检测到你已有固定座位，准点辅助已自动停止".to_string(),
                                        &on_update,
                                    );
                                    return;
                                }
                                self.mutate_and_emit(run_id, &on_update, |st| {
                                    st.server_offset_ms = server_offset_ms;
                                    st.server_offset_rtt_ms = best_rtt_ms;
                                    st.last_session_verified_at = Some(verified_ts);
                                    push_log(&mut st.logs, "会话定时验活通过，等待准点触发".to_string());
                                });
                            }
                            Ok(LibrarySeatApiOutcome::SessionExpired) => {
                                service::mark_qd_session_expired(&state, portal_version).await;
                                self.finish_if_active(
                                    run_id,
                                    AutoAssistPhase::SessionExpired,
                                    "等待期间检测到校园服务会话已失效（code=2001），请立即前往个人中心重新授权"
                                        .to_string(),
                                    &on_update,
                                );
                                return;
                            }
                            _ => {
                                self.mutate_and_emit(run_id, &on_update, |st| {
                                    push_log(
                                        &mut st.logs,
                                        "定时验活遇网络波动，继续等待并在下一周期重试".to_string(),
                                    );
                                });
                            }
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
        }

        // 阶段 2：安全低频轮询目标区，命中符合偏好的空座后立即停机弹窗交由本人一键确认提交
        let polling_started_ms = now_shanghai_ms();
        let mut last_watch_recheck_ms = polling_started_ms;

        loop {
            if self.is_cancelled_or_switched(run_id, portal_version, &state, &cancel_rx).await {
                self.finish_if_active(
                    run_id,
                    AutoAssistPhase::Stopped,
                    "辅助任务已停止".to_string(),
                    &on_update,
                );
                return;
            }

            let loop_now_ms = now_shanghai_ms();

            if trigger == AutoAssistTrigger::Scheduled
                && loop_now_ms.saturating_sub(polling_started_ms)
                    >= (SCHEDULE_POST_WINDOW_MAX_SECS as i64 * 1000)
            {
                self.finish_if_active(
                    run_id,
                    AutoAssistPhase::Stopped,
                    format!(
                        "准点后已安全跟进 {} 分钟仍未发现匹配空座，已自动停止以保护校方服务",
                        SCHEDULE_POST_WINDOW_MAX_SECS / 60
                    ),
                    &on_update,
                );
                return;
            }

            if trigger == AutoAssistTrigger::Watch {
                if !compute_service_window(now_shanghai()).is_open {
                    self.finish_if_active(
                        run_id,
                        AutoAssistPhase::Stopped,
                        "已过 21:00 系统开放时段，拾漏监控自动停止".to_string(),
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
                        format!(
                            "拾漏监控已达 {} 小时安全时长上限，自动停止以保护校方服务",
                            WATCH_MAX_DURATION_SECS / 3600
                        ),
                        &on_update,
                    );
                    return;
                }
            }

            let cookies = state.vault.load_cookies("electricity").unwrap_or_default();
            if cookies.is_empty() {
                self.finish_if_active(
                    run_id,
                    AutoAssistPhase::SessionExpired,
                    "本地会话已不存在，请重新在个人中心授权".to_string(),
                    &on_update,
                );
                return;
            }

            // Watch 期间每 5 分钟复查一次「读取我的座位」：兼顾会话验活与检测用户在官网/其他端已持座
            if trigger == AutoAssistTrigger::Watch
                && loop_now_ms.saturating_sub(last_watch_recheck_ms)
                    >= (WATCH_MY_SEAT_RECHECK_SECS * 1000)
            {
                last_watch_recheck_ms = loop_now_ms;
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
                                .unwrap_or_else(|| "已分配座位".to_string());
                            self.finish_if_active(
                                run_id,
                                AutoAssistPhase::Stopped,
                                format!(
                                    "复查检测到你已持有固定座位（{}），拾漏监控已自动停止",
                                    label
                                ),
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
                            "复查期间检测到校园服务会话已失效（code=2001），请前往个人中心重新授权"
                                .to_string(),
                            &on_update,
                        );
                        return;
                    }
                    _ => {}
                }
            }

            match service::fetch_zone_seats_raw(&state, &cookies, &target_zone).await {
                Ok(LibrarySeatApiOutcome::Ok(res)) => {
                    consecutive_errors = 0;
                    update_best_offset(
                        &mut server_offset_ms,
                        &mut best_rtt_ms,
                        compute_server_offset_sample(
                            res.server_date_ms,
                            res.local_sent_ms,
                            res.local_received_ms,
                        ),
                    );
                    let checked_at = res.zone.fetched_at.clone();
                    let avail = res.zone.available_count;
                    let _ = service::persist_zone_snapshot_from_assist(
                        &state,
                        portal_version,
                        res.zone.clone(),
                    )
                    .await;

                    let candidates = select_matching_candidates(
                        &res.zone,
                        &preferred_subareas,
                        &preferred_keywords,
                        MAX_CANDIDATES,
                    );

                    if !candidates.is_empty() {
                        let first = &candidates[0];
                        let msg = format!(
                            "在「{}」发现 {} 个符合偏好的可预约座位（首推 {} · {} 桌 {} 号），请点击确认提交",
                            target_zone,
                            candidates.len(),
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
                            st.last_zone_available_count = Some(avail);
                            st.last_checked_at = Some(checked_at);
                            st.candidates = candidates;
                            st.summary = msg.clone();
                            push_log(&mut st.logs, msg);
                        });
                        return;
                    }

                    self.mutate_and_emit(run_id, &on_update, |st| {
                        st.phase = AutoAssistPhase::Polling;
                        st.server_offset_ms = server_offset_ms;
                        st.server_offset_rtt_ms = best_rtt_ms;
                        st.poll_count = st.poll_count.saturating_add(1);
                        st.last_zone_available_count = Some(avail);
                        st.last_checked_at = Some(checked_at);
                        st.summary = format!(
                            "第 {} 次检查「{}」：共 {} 空座，暂无命中偏好的候选，{} 秒后继续",
                            st.poll_count, target_zone, avail, poll_interval_secs
                        );
                    });
                }
                Ok(LibrarySeatApiOutcome::SessionExpired) => {
                    service::mark_qd_session_expired(&state, portal_version).await;
                    self.finish_if_active(
                        run_id,
                        AutoAssistPhase::SessionExpired,
                        "监控中断：校园服务会话已失效（code=2001），请前往个人中心重新授权"
                            .to_string(),
                        &on_update,
                    );
                    return;
                }
                Ok(LibrarySeatApiOutcome::HtmlErrorPage(msg)) => {
                    self.finish_if_active(run_id, AutoAssistPhase::Error, msg, &on_update);
                    return;
                }
                Ok(LibrarySeatApiOutcome::BusinessError { code, msg }) => {
                    self.finish_if_active(
                        run_id,
                        AutoAssistPhase::Error,
                        format!("服务端返回异常（code={}）：{}，已停止监控", code, msg),
                        &on_update,
                    );
                    return;
                }
                Ok(LibrarySeatApiOutcome::SeatTaken(msg))
                | Ok(LibrarySeatApiOutcome::SeatUnavailable(msg)) => {
                    self.finish_if_active(run_id, AutoAssistPhase::Error, msg, &on_update);
                    return;
                }
                Err(err) => {
                    consecutive_errors = consecutive_errors.saturating_add(1);
                    if consecutive_errors >= MAX_CONSECUTIVE_ERRORS {
                        self.finish_if_active(
                            run_id,
                            AutoAssistPhase::Error,
                            format!(
                                "连续 {} 次网络或服务异常，已自动熔断停止监控：{}",
                                consecutive_errors, err
                            ),
                            &on_update,
                        );
                        return;
                    }
                    self.mutate_and_emit(run_id, &on_update, |st| {
                        push_log(
                            &mut st.logs,
                            format!(
                                "网络请求异常（第 {}/{} 次），退避后重试",
                                consecutive_errors, MAX_CONSECUTIVE_ERRORS
                            ),
                        );
                    });
                }
            }

            // 加入确定性抖动（0..=899ms）与失败退避，避免固定整秒齐射校方服务器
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
