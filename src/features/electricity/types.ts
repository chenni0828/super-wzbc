export interface ElectricitySummary {
  /** 系统绑定房间（来自电控接口 dorm，权威只读值） */
  roomLabel: string | null;
  /** 可选本地显示备注名（不影响实际查询） */
  customRoomAlias: string | null;
  /** 最新剩余电量（度，nowelec） */
  remainingKwh: number | null;
  /** 最近 7 天日均用电量（度/天，outelec 均值） */
  avgDailyKwh: number | null;
  /** 预计可用天数（按最近 7 天日均用电估算） */
  estimatedDaysLeft: number | null;
  /** 预计耗尽时刻（ISO 8601 +08:00，供离线实时倒计时使用） */
  predictedDepletionAt?: string | null;
  /** 累计用电（度，allused） */
  totalUsedKwh: number | null;
  /** 累计充值（度，allin） */
  totalRechargedKwh: number | null;
  /** 最新读数日期（YYYY-MM-DD，pdate） */
  latestReadingDate: string | null;
  /** 可选本地参考电价（元/度）；为空时不估算人民币余额 */
  tariffCnyPerKwh: number | null;
  lastSyncedAt: string | null;
}

export interface ElectricityUsageRecord {
  id: string;
  date: string;
  kind: "usage" | "recharge" | string;
  deltaKwh: number;
  balanceAfterKwh: number;
}

export interface ElectricityRechargeRecord {
  id: string;
  timestamp: string;
  amountCny: number;
  room: string;
  status: "completed" | "pending" | string;
}

export interface ElectricityDetail {
  summary: ElectricitySummary;
  usageRecords: ElectricityUsageRecord[];
  rechargeRecords: ElectricityRechargeRecord[];
}

export interface ElectricityPreferencesInput {
  customRoomAlias: string | null;
  tariffCnyPerKwh: number | null;
}
