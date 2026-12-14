import { formatShanghaiMonthDayTime } from "../../shared/time";
import type { TaskEventType, TaskItem, TaskStatus } from "./types";

const FOUR_HOURS_MS = 4 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const SEVEN_DAYS_MS = 7 * DAY_MS;

export type TaskUrgencyLevel =
  | "critical"
  | "soon"
  | "later"
  | "none"
  | "overdue"
  | "completed";

/**
 * 格式化绝对截止时间为东八区 `MM-DD HH:mm`（如 `12-07 23:00`）。
 */
export function formatShortDeadline(dueAt: string | null): string | null {
  return formatShanghaiMonthDayTime(dueAt);
}

/**
 * 格式化上次同步时间为简洁本地可读格式 `MM-DD HH:mm`。
 */
export function formatSyncedAtShort(iso: string | null): string | null {
  return formatShortDeadline(iso);
}

/**
 * 严格基于绝对时间 `dueAt` 实时计算倒计时，绝不依赖学习通缓存的 `remainTimeStr`。
 */
export function formatLiveCountdown(
  dueAt: string | null,
  status: TaskStatus,
  nowMs: number = Date.now()
): string | null {
  if (!dueAt) return null;
  const targetMs = Date.parse(dueAt);
  if (Number.isNaN(targetMs)) return null;

  if (status === "completed") {
    return null;
  }

  const diffMs = targetMs - nowMs;
  if (diffMs <= 0) {
    const overdueMin = Math.max(1, Math.floor(Math.abs(diffMs) / 60_000));
    const days = Math.floor(overdueMin / 1440);
    const hours = Math.floor((overdueMin % 1440) / 60);
    if (days > 0) {
      return `已逾期 ${days} 天 ${hours} 小时`;
    }
    const mins = overdueMin % 60;
    return hours > 0 ? `已逾期 ${hours} 小时 ${mins} 分钟` : `已逾期 ${mins} 分钟`;
  }

  const remainMin = Math.max(1, Math.floor(diffMs / 60_000));
  const days = Math.floor(remainMin / 1440);
  const hours = Math.floor((remainMin % 1440) / 60);
  if (days > 0) {
    return `剩余 ${days} 天 ${hours} 小时`;
  }
  const mins = remainMin % 60;
  return hours > 0 ? `剩余 ${hours} 小时 ${mins} 分钟` : `剩余 ${mins} 分钟`;
}

/**
 * 任务列表右侧焦点区使用的分级倒计时格式（对齐 §2.5 信息预算）：
 * - >7 天：22 天
 * - 24 小时–7 天：3 天 5 小时
 * - <24 小时：5 小时 27 分
 * - 已逾期：已逾期 2 天 / 已逾期 3 小时 / 已逾期 15 分
 */
export function formatCompactCountdown(
  dueAt: string | null,
  status: TaskStatus,
  nowMs: number = Date.now()
): string | null {
  if (!dueAt || status === "completed") return null;
  const targetMs = Date.parse(dueAt);
  if (Number.isNaN(targetMs)) return null;

  const diffMs = targetMs - nowMs;
  if (diffMs <= 0) {
    const overdueMin = Math.max(1, Math.floor(Math.abs(diffMs) / 60_000));
    const days = Math.floor(overdueMin / 1440);
    if (days > 0) {
      return `已逾期 ${days} 天`;
    }
    const hours = Math.floor(overdueMin / 60);
    if (hours > 0) {
      return `已逾期 ${hours} 小时`;
    }
    return `已逾期 ${overdueMin} 分`;
  }

  const remainMin = Math.max(1, Math.floor(diffMs / 60_000));
  const days = Math.floor(remainMin / 1440);
  const hours = Math.floor((remainMin % 1440) / 60);
  if (days > 7) {
    return `${days} 天`;
  }
  if (days >= 1) {
    return hours > 0 ? `${days} 天 ${hours} 小时` : `${days} 天`;
  }
  const mins = remainMin % 60;
  if (hours > 0) {
    return mins > 0 ? `${hours} 小时 ${mins} 分` : `${hours} 小时`;
  }
  return `${mins} 分`;
}

/**
 * 基于绝对截止时间划分紧迫度等级：
 * - critical: 24 小时内截止（最高视觉权重）
 * - soon: 2–7 天内截止
 * - later: 超过 7 天
 * - none: 无截止时间
 */
export function getTaskUrgency(
  item: Pick<TaskItem, "dueAt" | "status">,
  nowMs: number = Date.now()
): TaskUrgencyLevel {
  if (item.status === "completed") return "completed";
  if (item.status === "overdue") return "overdue";
  if (!item.dueAt) return "none";

  const targetMs = Date.parse(item.dueAt);
  if (Number.isNaN(targetMs)) return "none";

  const diffMs = targetMs - nowMs;
  if (diffMs <= 0) return "overdue";
  if (diffMs <= DAY_MS) return "critical";
  if (diffMs <= SEVEN_DAYS_MS) return "soon";
  return "later";
}

/**
 * 判断聚合接口的 `cacheGenerateTime`（YYYY-MM-DD HH:mm 北京时间）是否已超过 4 小时。
 */
export function isNearCacheStale(
  cacheGenerateTime: string | null,
  nowMs: number = Date.now()
): boolean {
  if (!cacheGenerateTime) return false;
  const normalized = cacheGenerateTime.trim().replace(" ", "T");
  const hasTz = /([zZ]|[+-]\d{2}:\d{2})$/.test(normalized);
  const hasSeconds = /T\d{1,2}:\d{2}:\d{2}/.test(normalized);
  const withTz = hasTz
    ? normalized
    : hasSeconds
      ? `${normalized}+08:00`
      : `${normalized}:00+08:00`;
  const generatedMs = Date.parse(withTz);
  if (Number.isNaN(generatedMs)) return false;
  return nowMs - generatedMs > FOUR_HOURS_MS;
}

export function getTaskEventTypeLabel(type: TaskEventType): string {
  switch (type) {
    case "work":
      return "作业";
    case "exam":
      return "考试";
    default:
      return "任务";
  }
}

export function getTaskStatusLabel(status: TaskStatus): string {
  switch (status) {
    case "pending":
      return "待完成";
    case "overdue":
      return "已逾期";
    case "completed":
      return "已完成";
  }
}
