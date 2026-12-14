const SHANGHAI_OFFSET_MS = 8 * 60 * 60 * 1000;

export interface ShanghaiDateParts {
  year: number;
  month: number;
  day: number;
  hours: number;
  minutes: number;
  seconds: number;
}

/**
 * 将毫秒时间戳转换为东八区（Asia/Shanghai, UTC+8）年月日时分秒，
 * 避免依赖宿主系统或浏览器本地时区造成跨时区展示偏差。
 */
export function getShanghaiParts(ms: number): ShanghaiDateParts {
  const shifted = new Date(ms + SHANGHAI_OFFSET_MS);
  return {
    year: shifted.getUTCFullYear(),
    month: shifted.getUTCMonth() + 1,
    day: shifted.getUTCDate(),
    hours: shifted.getUTCHours(),
    minutes: shifted.getUTCMinutes(),
    seconds: shifted.getUTCSeconds(),
  };
}

export function getShanghaiCurrentYear(nowMs: number = Date.now()): number {
  return getShanghaiParts(nowMs).year;
}

/**
 * 按东八区格式化 ISO 时间串为 `MM-DD HH:mm`。
 */
export function formatShanghaiMonthDayTime(iso: string | null): string | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return null;
  const p = getShanghaiParts(ms);
  const month = String(p.month).padStart(2, "0");
  const day = String(p.day).padStart(2, "0");
  const hours = String(p.hours).padStart(2, "0");
  const minutes = String(p.minutes).padStart(2, "0");
  return `${month}-${day} ${hours}:${minutes}`;
}

/**
 * 按东八区格式化起止 ISO 时间串为 `YYYY-MM-DD  HH:mm-HH:mm`。
 */
export function formatShanghaiDateTimeRange(
  startsAt: string,
  endsAt: string
): string {
  const startMs = Date.parse(startsAt);
  const endMs = Date.parse(endsAt);
  if (Number.isNaN(startMs) || Number.isNaN(endMs)) {
    return `${startsAt} - ${endsAt}`;
  }
  const s = getShanghaiParts(startMs);
  const e = getShanghaiParts(endMs);
  const datePart = `${s.year}-${String(s.month).padStart(2, "0")}-${String(s.day).padStart(2, "0")}`;
  const startTime = `${String(s.hours).padStart(2, "0")}:${String(s.minutes).padStart(2, "0")}`;
  const endTime = `${String(e.hours).padStart(2, "0")}:${String(e.minutes).padStart(2, "0")}`;
  return `${datePart}  ${startTime}-${endTime}`;
}

/**
 * 校验学习通任务跳转链接是否为安全 HTTPS 官方域（前端前置防线，与 Rust 后端白名单保持一致）。
 */
export function isSafeChaoxingActionUrl(
  rawUrl: string | null | undefined
): boolean {
  const trimmed = rawUrl?.trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:") return false;
    const host = parsed.hostname.toLowerCase();
    return host === "chaoxing.com" || host.endsWith(".chaoxing.com");
  } catch {
    return false;
  }
}
