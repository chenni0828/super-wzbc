import type { ElectricitySummary } from "./types";

const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
const SHANGHAI_OFFSET_MS = 8 * HOUR_MS;
const MAX_PREDICTION_DAYS = 3650;

export type ElectricityPredictionStatus =
  | "empty"
  | "no_usage"
  | "depleted"
  | "counting";

export interface ElectricityPrediction {
  status: ElectricityPredictionStatus;
  /** 离线实时剩余毫秒（>= 0）；未同步或零耗电时为 null */
  remainingMs: number | null;
  /** 剩余整天数（floor） */
  days: number | null;
  /** 去除整天后的剩余整小时数（0..23） */
  hours: number | null;
  /** 去除整小时后的剩余分钟数（0..59，总计不足 1 分钟时向上取 1） */
  minutes: number | null;
  /** 预计耗尽的绝对时间戳（ms） */
  depletionAtMs: number | null;
  /** 按 Asia/Shanghai 格式化的预计耗尽短日期 MM-DD */
  depletionShortDate: string | null;
  /** 相对今日语义日期标签："今日" | "明日" | "MM-DD" */
  depletionRelativeDateLabel: string | null;
  /** 按 Asia/Shanghai 格式化的预计耗尽日期时间 MM-DD HH:mm */
  depletionDateTimeLabel: string | null;
  /** 结合断网已过时长推算的估算剩余电量（度，clamp >= 0，保留 1 位小数） */
  estimatedRemainingKwh: number | null;
  /** 是否已进入离线外推阶段（距结算/同步锚点已过去 >= 1 小时） */
  isExtrapolated: boolean;
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

function toShanghaiParts(ms: number) {
  const shifted = new Date(ms + SHANGHAI_OFFSET_MS);
  return {
    year: shifted.getUTCFullYear(),
    month: shifted.getUTCMonth() + 1,
    day: shifted.getUTCDate(),
    hours: shifted.getUTCHours(),
    minutes: shifted.getUTCMinutes(),
  };
}

function getShanghaiDayIndex(ms: number): number {
  return Math.floor((ms + SHANGHAI_OFFSET_MS) / DAY_MS);
}

function formatShanghaiShortDate(ms: number): string {
  const p = toShanghaiParts(ms);
  return `${pad2(p.month)}-${pad2(p.day)}`;
}

function formatShanghaiDateTime(ms: number): string {
  const p = toShanghaiParts(ms);
  return `${pad2(p.month)}-${pad2(p.day)} ${pad2(p.hours)}:${pad2(p.minutes)}`;
}

function formatRelativeDateLabel(depletionMs: number, nowMs: number): string {
  const deltaDays = getShanghaiDayIndex(depletionMs) - getShanghaiDayIndex(nowMs);
  if (deltaDays === 0) return "今日";
  if (deltaDays === 1) return "明日";
  return formatShanghaiShortDate(depletionMs);
}

/**
 * 解析电费离线推算的结算基准锚点（Unix 毫秒，Asia/Shanghai）：
 * - 电控按天结算，`latestReadingDate`（YYYY-MM-DD）的结算终点为次日 00:00:00+08:00；
 * - 若同时存在 `lastSyncedAt`，取两者较小值，防止重复同步旧账单虚增天数或盘中读数落到未来；
 * - 若缺失 `latestReadingDate`，回退使用 `lastSyncedAt`。
 */
export function resolveElectricityAnchorMs(
  latestReadingDate: string | null,
  lastSyncedAt: string | null
): number | null {
  let readingEndMs: number | null = null;
  if (latestReadingDate) {
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(latestReadingDate.trim());
    if (match) {
      const startMs = Date.parse(`${match[1]}-${match[2]}-${match[3]}T00:00:00+08:00`);
      if (Number.isFinite(startMs)) {
        readingEndMs = startMs + DAY_MS;
      }
    }
  }

  let syncedMs: number | null = null;
  if (lastSyncedAt) {
    const parsed = Date.parse(lastSyncedAt.trim());
    if (Number.isFinite(parsed)) {
      syncedMs = parsed;
    }
  }

  if (readingEndMs != null && syncedMs != null) {
    return Math.min(readingEndMs, syncedMs);
  }
  return readingEndMs ?? syncedMs;
}

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

/**
 * 基于本地缓存的电费摘要与当前设备时钟，完全离线地计算预计耗尽倒计时与估算余电。
 */
export function computeElectricityPrediction(
  summary: ElectricitySummary | null,
  nowMs: number = Date.now()
): ElectricityPrediction {
  if (
    !summary ||
    summary.remainingKwh == null ||
    !Number.isFinite(summary.remainingKwh)
  ) {
    return {
      status: "empty",
      remainingMs: null,
      days: null,
      hours: null,
      minutes: null,
      depletionAtMs: null,
      depletionShortDate: null,
      depletionRelativeDateLabel: null,
      depletionDateTimeLabel: null,
      estimatedRemainingKwh: null,
      isExtrapolated: false,
    };
  }

  const remainingKwh = summary.remainingKwh;
  const avgDailyKwh = summary.avgDailyKwh;

  if (remainingKwh <= 0) {
    return {
      status: "depleted",
      remainingMs: 0,
      days: 0,
      hours: 0,
      minutes: 0,
      depletionAtMs: nowMs,
      depletionShortDate: formatShanghaiShortDate(nowMs),
      depletionRelativeDateLabel: "今日",
      depletionDateTimeLabel: formatShanghaiDateTime(nowMs),
      estimatedRemainingKwh: round1(remainingKwh),
      isExtrapolated: false,
    };
  }

  if (avgDailyKwh == null || !Number.isFinite(avgDailyKwh) || avgDailyKwh <= 0) {
    return {
      status: "no_usage",
      remainingMs: null,
      days: null,
      hours: null,
      minutes: null,
      depletionAtMs: null,
      depletionShortDate: null,
      depletionRelativeDateLabel: null,
      depletionDateTimeLabel: null,
      estimatedRemainingKwh: round1(remainingKwh),
      isExtrapolated: false,
    };
  }

  const anchorMs = resolveElectricityAnchorMs(
    summary.latestReadingDate,
    summary.lastSyncedAt
  );

  let depletionAtMs: number | null = null;
  if (summary.predictedDepletionAt) {
    const parsed = Date.parse(summary.predictedDepletionAt.trim());
    if (Number.isFinite(parsed)) {
      depletionAtMs = parsed;
    }
  }

  if (depletionAtMs == null) {
    const baseMs = anchorMs ?? nowMs;
    const totalDays = Math.min(remainingKwh / avgDailyKwh, MAX_PREDICTION_DAYS);
    depletionAtMs = baseMs + Math.round(totalDays * DAY_MS);
  }

  const effectiveNowMs = anchorMs != null ? Math.max(nowMs, anchorMs) : nowMs;
  const elapsedMs = anchorMs != null ? Math.max(0, effectiveNowMs - anchorMs) : 0;
  const remainingMs = Math.max(0, depletionAtMs - effectiveNowMs);
  const isExtrapolated = anchorMs != null && elapsedMs >= HOUR_MS;
  const depletionShortDate = formatShanghaiShortDate(depletionAtMs);
  const depletionRelativeDateLabel = formatRelativeDateLabel(
    depletionAtMs,
    effectiveNowMs
  );
  const depletionDateTimeLabel = formatShanghaiDateTime(depletionAtMs);

  if (remainingMs <= 0) {
    return {
      status: "depleted",
      remainingMs: 0,
      days: 0,
      hours: 0,
      minutes: 0,
      depletionAtMs,
      depletionShortDate,
      depletionRelativeDateLabel,
      depletionDateTimeLabel,
      estimatedRemainingKwh: 0,
      isExtrapolated,
    };
  }

  // 统一以 depletionAtMs（remainingMs）作为单一权威源协同反算估余电量，
  // 消除 predictedDepletionAt 与 anchorMs 双源错位及 counting 状态下四舍五入显示 0.0 度的矛盾；
  // 极低耗电触发 3650 天封顶时按 elapsedMs 线性扣减，避免几小时内错误暴跌。
  const isCapped = remainingKwh / avgDailyKwh > MAX_PREDICTION_DAYS;
  const rawEstimated = isCapped
    ? Math.max(0, remainingKwh - avgDailyKwh * (elapsedMs / DAY_MS))
    : Math.min(remainingKwh, avgDailyKwh * (remainingMs / DAY_MS));
  const estimatedRemainingKwh = Math.max(0.1, round1(rawEstimated));
  const totalMinutes = Math.max(1, Math.floor(remainingMs / MINUTE_MS));
  const days = Math.floor(totalMinutes / 1440);
  const hours = Math.floor((totalMinutes % 1440) / 60);
  const minutes = totalMinutes % 60;

  return {
    status: "counting",
    remainingMs,
    days,
    hours,
    minutes,
    depletionAtMs,
    depletionShortDate,
    depletionRelativeDateLabel,
    depletionDateTimeLabel,
    estimatedRemainingKwh,
    isExtrapolated,
  };
}

/**
 * 格式化离线估余电量为紧凑文本（>= 10 度取整减少窄屏占位，< 10 度保留 1 位小数提升精度）。
 */
export function formatEstimatedKwhCompact(kwh: number): string {
  if (kwh >= 10) {
    return String(Math.round(kwh));
  }
  return kwh.toFixed(1);
}

/**
 * 将预测可用时长格式化为详情页可读文本：
 * - >= 1 天：仅展示整天（如「约 9 天」），避免按日结算数据出现小时级伪精度；
 * - < 24 小时：细化到小时与分钟，增强临近断电预警精度。
 */
export function formatElectricityCountdownText(
  prediction: ElectricityPrediction
): string {
  switch (prediction.status) {
    case "empty":
      return "-- 天";
    case "no_usage":
      return "-- 天";
    case "depleted":
      return "预计已用完";
    case "counting": {
      const days = prediction.days ?? 0;
      const hours = prediction.hours ?? 0;
      const minutes = prediction.minutes ?? 1;
      if (days >= 1) {
        return `约 ${days} 天`;
      }
      if (hours >= 1) {
        return minutes > 0 ? `${hours} 时 ${minutes} 分` : `${hours} 小时`;
      }
      return `${minutes} 分钟`;
    }
  }
}

/**
 * 格式化首页电费卡片副文案中的预计可用提示（语义明确、移动端单行不拥挤）。
 */
export function formatElectricityForecastHint(
  prediction: ElectricityPrediction
): string | null {
  if (prediction.status !== "counting") {
    return null;
  }
  const days = prediction.days ?? 0;
  const hours = prediction.hours ?? 0;
  if (days >= 1) {
    return `预计可用 ${days} 天`;
  }
  if (hours >= 1) {
    return `预计仅剩 ${hours} 小时`;
  }
  return "预计不足 1 小时";
}
