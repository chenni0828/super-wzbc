import type { AccountState } from "./types";

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
const SHANGHAI_OFFSET_MS = 8 * HOUR_MS;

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

/**
 * 将后端返回的 ISO 8601 校验时间戳格式化为紧凑易读的本地（Asia/Shanghai）时间：
 * - 当日：「今日 HH:mm」
 * - 同年非当日：「MM-DD HH:mm」
 * - 跨年：「YYYY-MM-DD HH:mm」
 */
export function formatVerifiedTime(
  isoString: string | null,
  nowMs: number = Date.now()
): string {
  if (!isoString) return "--";
  const trimmed = isoString.trim();
  if (!trimmed) return "--";

  const parsedMs = Date.parse(trimmed);
  if (!Number.isFinite(parsedMs)) {
    return trimmed.length > 16 ? trimmed.slice(0, 16) : trimmed;
  }

  const target = toShanghaiParts(parsedMs);
  const now = toShanghaiParts(nowMs);
  const timePart = `${pad2(target.hours)}:${pad2(target.minutes)}`;

  if (getShanghaiDayIndex(parsedMs) === getShanghaiDayIndex(nowMs)) {
    return `今日 ${timePart}`;
  }
  if (target.year === now.year) {
    return `${pad2(target.month)}-${pad2(target.day)} ${timePart}`;
  }
  return `${target.year}-${pad2(target.month)}-${pad2(target.day)} ${timePart}`;
}

/**
 * 合并班级与专业信息：班级名称通常已包含完整专业名，优先展示班级避免窄屏重复截断。
 */
export function formatStudentSubline(
  className: string | null,
  majorName: string | null
): string | null {
  const cls = className?.trim() || null;
  const major = majorName?.trim() || null;
  if (cls) return cls;
  return major;
}

/**
 * 判断账号卡片是否需要用户关注（未登录、失效、异常或任意子服务未完成授权）。
 * 需要关注时卡片自动展开，正常已登录态默认紧凑折叠以节省首屏空间。
 */
export function isAccountNeedsAttention(state: AccountState): boolean {
  if (state.status !== "authenticated") {
    return true;
  }
  return state.subSessions.some((sub) => sub.status !== "authenticated");
}
