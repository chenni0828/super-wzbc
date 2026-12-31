const SHANGHAI_OFFSET_MS = 8 * 60 * 60 * 1000;
const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

function getShanghaiDayIndex(ms: number): number {
  return Math.floor((ms + SHANGHAI_OFFSET_MS) / DAY_MS);
}

function parseTimestampMs(raw: string): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  let parsed = Date.parse(trimmed);
  if (Number.isFinite(parsed)) return parsed;

  // 兼容不带时区的 `YYYY-MM-DD HH:mm(:ss)`（按东八区解析）
  const normalized = trimmed.replace(" ", "T");
  const hasTz = /([zZ]|[+-]\d{2}:\d{2})$/.test(normalized);
  if (!hasTz && /^\d{4}-\d{2}-\d{2}T\d{1,2}:\d{2}/.test(normalized)) {
    const withSeconds = /T\d{1,2}:\d{2}:\d{2}/.test(normalized)
      ? `${normalized}+08:00`
      : `${normalized}:00+08:00`;
    parsed = Date.parse(withSeconds);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

/**
 * 将同步时间戳格式化为易扫读的相对时间（如「刚刚」「6 分钟前」「昨日 14:20」）。
 * 无法解析为时间戳时安全回落为原始字符串；空值返回 null。
 */
export function formatRelativeSyncTime(
  iso: string | null | undefined,
  nowMs: number = Date.now()
): string | null {
  if (!iso) return null;
  const trimmed = iso.trim();
  if (!trimmed) return null;

  const targetMs = parseTimestampMs(trimmed);
  if (targetMs === null) {
    return trimmed;
  }

  const diffMs = nowMs - targetMs;
  if (diffMs >= -5 * MINUTE_MS && diffMs < MINUTE_MS) {
    return "刚刚";
  }
  if (diffMs >= MINUTE_MS && diffMs < HOUR_MS) {
    return `${Math.floor(diffMs / MINUTE_MS)} 分钟前`;
  }

  const p = getShanghaiParts(targetMs);
  const nowP = getShanghaiParts(nowMs);
  const hh = String(p.hours).padStart(2, "0");
  const mm = String(p.minutes).padStart(2, "0");
  const dayDiff = getShanghaiDayIndex(nowMs) - getShanghaiDayIndex(targetMs);

  if (diffMs >= HOUR_MS && diffMs < DAY_MS && dayDiff === 0) {
    return `${Math.floor(diffMs / HOUR_MS)} 小时前`;
  }
  if (dayDiff === 1) {
    return `昨日 ${hh}:${mm}`;
  }
  const month = String(p.month).padStart(2, "0");
  const day = String(p.day).padStart(2, "0");
  if (p.year === nowP.year) {
    return `${month}-${day} ${hh}:${mm}`;
  }
  return `${p.year}-${month}-${day} ${hh}:${mm}`;
}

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
 * 返回东八区（Asia/Shanghai）自然日键 `YYYY-MM-DD`，与 Rust `now_shanghai().date_naive()`
 * 及 Web `studyDay()` 严格一致。
 */
export function getShanghaiDateKey(nowMs: number = Date.now()): string {
  const p = getShanghaiParts(nowMs);
  return `${p.year}-${String(p.month).padStart(2, "0")}-${String(p.day).padStart(2, "0")}`;
}

/**
 * 计算距离下一个东八区零点后 1 秒（00:00:01）的毫秒数，用于桌面端挂机过夜场景的一次性精确定时器。
 */
export function msUntilNextShanghaiMidnight(nowMs: number = Date.now()): number {
  const shiftedMs = nowMs + SHANGHAI_OFFSET_MS;
  const elapsedToday = ((shiftedMs % DAY_MS) + DAY_MS) % DAY_MS;
  return Math.max(1000, DAY_MS - elapsedToday + 1000);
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

/** 云端可能返回 UTC，旧的本机时间则已带 +08:00。无时区的旧值按北京时间处理。 */
export function formatShanghaiDateTime(iso: string | null | undefined): string | null {
  if (!iso) return null;
  const value = iso.trim().replace(" ", "T");
  const timestamp = /^\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d+)?)?$/.test(value)
    ? value + "+08:00" : value;
  const time = formatShanghaiMonthDayTime(timestamp);
  return time ? `${getShanghaiParts(Date.parse(timestamp)).year}-${time}` : null;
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
