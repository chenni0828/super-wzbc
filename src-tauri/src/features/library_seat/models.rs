use serde::{Deserialize, Serialize};

/// 图书馆固定专有座位 30 天使用周期与考勤达标常量（依据使用指南 v2.0）。
pub const SEAT_CYCLE_TOTAL_DAYS: u32 = 30;
pub const SEAT_ATTENDANCE_TARGET_DAYS: u32 = 22;
/// 累计缺勤 9 天即取消资格，允许的最大安全缺勤天数为 8 天（前端展示「余 8 - absence」）。
pub const SEAT_MAX_SAFE_ABSENCE_DAYS: u32 = 8;
/// 每日预约与考勤开放窗口（Asia/Shanghai）。
pub const SEAT_OPEN_WINDOW_LABEL: &str = "07:00 ~ 21:00";

/// 单个座位的可用性状态（映射服务端 `seat_status`）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum SeatStatus {
    /// "0" 不可用（停用）
    Unavailable,
    /// "1" 可预约
    Available,
    /// "2" 已被他人预约
    Occupied,
    /// "3" 我的座位
    Mine,
    /// 未知扩展值，保守按不可点处理
    Unknown,
}

/// 当前账号固定专有座位与考勤概要（隐私约束：不持久化或透传学工号与姓名）。
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MySeatSnapshot {
    pub has_seat: bool,
    pub zone: Option<String>,
    pub subarea: Option<String>,
    pub seat_number: Option<String>,
    /// 规范拼接后的位置标签，如 `图书馆4楼 · T4 · 004`
    pub seat_label: Option<String>,
    /// 若在座位图中匹配到我的座位（`seat_status == "3"`），补充 `seat_id` 便于直接取消预约
    pub seat_id: Option<String>,
    pub start_time: Option<String>,
    pub days_since_start: Option<u32>,
    pub total_attendance_days: Option<u32>,
    pub absence_days: Option<u32>,
    /// 剩余可缺勤额度：`8.saturating_sub(absence_days)`（累计 9 天取消资格）
    pub remaining_absence_quota: Option<u32>,
    pub attendance_target_days: u32,
    pub cycle_total_days: u32,
    pub check_in_time: Option<String>,
    pub checked_in_today: bool,
    pub last_synced_at: Option<String>,
}

/// 单个座位实体。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SeatItem {
    pub seat_id: String,
    pub building: String,
    pub zone: String,
    pub subarea: String,
    pub desk: String,
    pub seat_number: String,
    pub status: SeatStatus,
}

/// 按桌号聚合的座位分组（桌内按座位号数值升序）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SeatDeskGroup {
    pub desk: String,
    pub seats: Vec<SeatItem>,
    pub available_count: u32,
    pub total_count: u32,
}

/// 按分区（如 `T4`、`G(B438)`）聚合的桌位分组。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SeatSubareaGroup {
    pub subarea: String,
    pub desks: Vec<SeatDeskGroup>,
    pub available_count: u32,
    pub total_count: u32,
}

/// 单个有效区域的完整座位快照。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ZoneSeatsSnapshot {
    pub zone: String,
    pub building: String,
    pub subareas: Vec<SeatSubareaGroup>,
    pub available_count: u32,
    pub total_count: u32,
    pub fetched_at: String,
}

/// 区域列表的轻量汇总条目（展示在区域切换标签上）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ZoneSummary {
    pub zone: String,
    pub building: String,
    pub available_count: Option<u32>,
    pub total_count: Option<u32>,
    pub fetched_at: Option<String>,
}

/// 每日服务开放时段状态（按 Asia/Shanghai 判定 07:00 ~ 21:00）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ServiceWindowStatus {
    pub is_open: bool,
    pub window_label: String,
    pub current_time_shanghai: String,
    pub hint: String,
}

/// 前端完整页面快照。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LibrarySeatSnapshot {
    pub my_seat: MySeatSnapshot,
    pub zones: Vec<ZoneSummary>,
    pub active_zone: Option<ZoneSeatsSnapshot>,
    pub open_window: ServiceWindowStatus,
    pub last_synced_at: Option<String>,
}

/// 全 6 区批量刷新实时进度事件负载（边扫边回传单区余座汇总）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LibrarySeatSyncProgress {
    /// "running" | "completed" | "failed"
    pub phase: String,
    pub completed_zones: u32,
    pub total_zones: u32,
    pub current_zone: Option<String>,
    pub percent: u8,
    pub message: String,
    pub latest_zone: Option<ZoneSummary>,
}

/// 本地落盘缓存结构（按区域缓存已拉取的座位快照，便于断网与切页瞬开）。
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StoredLibrarySeatCache {
    pub my_seat: MySeatSnapshot,
    #[serde(default)]
    pub zones: Vec<ZoneSeatsSnapshot>,
    pub last_selected_zone: Option<String>,
    pub last_synced_at: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RefreshZoneInput {
    pub zone: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SeatActionInput {
    pub seat_id: String,
    #[serde(default)]
    pub zone: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenOfficialPageInput {
    #[serde(default)]
    pub use_sso_entry: bool,
}

/// 空位提醒运行阶段（严格只读监控与可选定时开查，绝不自动代提交预约）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum AutoAssistPhase {
    Idle,
    WaitingSchedule,
    Polling,
    CandidateFound,
    SessionExpired,
    Stopped,
    Error,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AutoAssistStartInput {
    /// 为 true 时轮询全部 6 个有效楼层；为 false 时仅监控 `target_zone`
    #[serde(default)]
    pub watch_all_zones: bool,
    /// 目标有效楼层（`watch_all_zones == false` 时必填，已排除测试区）
    #[serde(default)]
    pub target_zone: String,
    /// 可选分区白名单（仅单楼层且存在多分区时生效，如 `["G4"]`），为空表示全楼不限
    #[serde(default)]
    pub preferred_subareas: Vec<String>,
    /// 可选定时开始时间（ISO 8601，如 `2026-12-15T07:00:00+08:00`）；为空表示立即开始
    #[serde(default)]
    pub scheduled_at_iso: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AutoAssistLogEntry {
    pub timestamp: String,
    pub message: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AutoAssistStatus {
    pub running: bool,
    pub phase: AutoAssistPhase,
    pub watch_all_zones: bool,
    pub target_zone: Option<String>,
    pub poll_interval_secs: u64,
    pub scheduled_at_iso: Option<String>,
    /// 校方服务器时间与本机时钟参考偏移（`server_ms - local_mid_ms`，仅内部倒计时对齐用）
    pub server_offset_ms: Option<i64>,
    /// 最近一次采用校时样本对应的往返 RTT（毫秒）
    pub server_offset_rtt_ms: Option<i64>,
    pub poll_count: u32,
    /// 最近一次检查时的可预约座位数（供前端避免无变化时重复读盘）
    pub last_zone_available_count: Option<u32>,
    pub last_checked_at: Option<String>,
    pub last_session_verified_at: Option<String>,
    /// 命中的可预约候选座位（按楼层与桌座号升序，最多 6 个），由用户点击确认提交
    pub candidates: Vec<SeatItem>,
    pub summary: String,
    pub logs: Vec<AutoAssistLogEntry>,
}

impl Default for AutoAssistStatus {
    fn default() -> Self {
        Self {
            running: false,
            phase: AutoAssistPhase::Idle,
            watch_all_zones: false,
            target_zone: None,
            poll_interval_secs: 10,
            scheduled_at_iso: None,
            server_offset_ms: None,
            server_offset_rtt_ms: None,
            poll_count: 0,
            last_zone_available_count: None,
            last_checked_at: None,
            last_session_verified_at: None,
            candidates: Vec::new(),
            summary: "空位提醒未启动".to_string(),
            logs: Vec::new(),
        }
    }
}
