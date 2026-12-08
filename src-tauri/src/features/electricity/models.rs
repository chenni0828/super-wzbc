use serde::{Deserialize, Serialize};

/// 电费核心摘要（基于电费用电接口 act=查看用电 计算，接口不提供人民币余额）
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ElectricitySummary {
    /// 系统绑定房间号（来自接口 dorm，如 "楼栋:房间"）
    pub room_label: Option<String>,
    /// 用户可选的本地备注名（不影响实际查询）
    pub custom_room_alias: Option<String>,
    /// 最新剩余电量（度，来自最新 nowelec）
    pub remaining_kwh: Option<f64>,
    /// 最近 7 天日均用电量（度/天，来自最近 7 条 outelec 平均）
    pub avg_daily_kwh: Option<f64>,
    /// 预计可用天数（按最近 7 天日均用电估算；avg_daily_kwh <= 0 时为 None）
    pub estimated_days_left: Option<u32>,
    /// 预计耗尽时刻（ISO 8601 +08:00，基于最新结算日与近 7 日均耗推算，供断网离线倒计时使用）
    #[serde(default)]
    pub predicted_depletion_at: Option<String>,
    /// 累计用电（度，allused）
    pub total_used_kwh: Option<f64>,
    /// 累计充值（度，allin）
    pub total_recharged_kwh: Option<f64>,
    /// 最新读数日期（YYYY-MM-DD，pdate）
    pub latest_reading_date: Option<String>,
    /// 用户可选配置的参考电价（元/度）；仅在用户设置后用于本地估算
    pub tariff_cny_per_kwh: Option<f64>,
    pub last_synced_at: Option<String>,
}

/// 按日结算的用电与度数变动记录（来自 act=查看用电，统一以度 kWh 计量）
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ElectricityUsageRecord {
    pub id: String,
    /// 数据日期 YYYY-MM-DD（pdate）
    pub date: String,
    /// "usage" = 用电 | "recharge" = 充值度数
    pub kind: String,
    /// 变动度数：用电为负（-outelec），充值为正（+inelec）
    pub delta_kwh: f64,
    /// 当日结算剩余电量（nowelec）
    pub balance_after_kwh: f64,
}

/// 独立的人民币充值记录（来自 act=查看更多记录，不混入 kWh 变动）
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ElectricityRechargeRecord {
    /// 充值记录 ID（RECID）
    pub id: String,
    /// 充值时间 YYYY-MM-DD HH:mm:ss（CDATE + CTIME）
    pub timestamp: String,
    /// 充值金额（人民币元，MONDEAL，可为负表示扣款/冲正）
    pub amount_cny: f64,
    /// 充值房间（ROOM）
    pub room: String,
    /// "completed"（y=完成） | "pending"（n=待传输）
    pub status: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ElectricityDetail {
    pub summary: ElectricitySummary,
    pub usage_records: Vec<ElectricityUsageRecord>,
    pub recharge_records: Vec<ElectricityRechargeRecord>,
}

/// 本地显示偏好设置（备注名与可选电价换算，不影响系统绑定房间查询）
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ElectricityPreferencesInput {
    pub custom_room_alias: Option<String>,
    pub tariff_cny_per_kwh: Option<f64>,
}
