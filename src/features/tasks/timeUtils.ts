import type { TaskEventType, TaskStatus } from "./types";

const FOUR_HOURS_MS = 4 * 60 * 60 * 1000;

/**
 * 格式化绝对截止时间为 `MM-DD HH:mm`（如 `12-07 23:00`）。
 */
export function formatShortDeadline(dueAt: string | null): string | null {
  if (!dueAt) return null;
  const date = new Date(dueAt);
  if (Number.isNaN(date.getTime())) return null;
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  const hours = String(date.getHours()).padStart(2, "0");
  const minutes = String(date.getMinutes()).padStart(2, "0");
  return `${month}-${day} ${hours}:${minutes}`;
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
 * 判断聚合接口的 `cacheGenerateTime`（YYYY-MM-DD HH:mm 北京时间）是否已超过 4 小时。
 */
export function isNearCacheStale(
  cacheGenerateTime: string | null,
  nowMs: number = Date.now()
): boolean {
  if (!cacheGenerateTime) return false;
  const normalized = cacheGenerateTime.trim().replace(" ", "T");
  const withTz = /([zZ]|[+-]\d{2}:\d{2})$/.test(normalized)
    ? normalized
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
