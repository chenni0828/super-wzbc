import { getShanghaiParts } from "../../shared/time";
import type {
  CountdownCategory,
  CountdownItem,
  CountdownRepeatRule,
} from "./types";

const DAY_MS = 86_400_000;
const WEEKDAY_CN = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"] as const;

export interface YmdParts {
  year: number;
  month: number;
  day: number;
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

export function formatYmd(year: number, month: number, day: number): string {
  return `${String(year).padStart(4, "0")}-${pad2(month)}-${pad2(day)}`;
}

export function getShanghaiTodayIso(nowMs: number = Date.now()): string {
  const p = getShanghaiParts(nowMs);
  return formatYmd(p.year, p.month, p.day);
}

export function daysInMonth(year: number, month: number): number {
  if (month === 2) {
    return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0 ? 29 : 28;
  }
  if (month === 4 || month === 6 || month === 9 || month === 11) {
    return 30;
  }
  return 31;
}

export function parseIsoYmd(raw: string | null | undefined): YmdParts | null {
  if (!raw) return null;
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(raw.trim());
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12) return null;
  if (day < 1 || day > daysInMonth(year, month)) return null;
  return { year, month, day };
}

function ymdToUtcMs(p: YmdParts): number {
  return Date.UTC(p.year, p.month - 1, p.day);
}

function utcMsToYmd(ms: number): YmdParts {
  const d = new Date(ms);
  return {
    year: d.getUTCFullYear(),
    month: d.getUTCMonth() + 1,
    day: d.getUTCDate(),
  };
}

export function diffIsoDays(targetIso: string, baseIso: string): number {
  const target = parseIsoYmd(targetIso);
  const base = parseIsoYmd(baseIso);
  if (!target || !base) return 0;
  return Math.round((ymdToUtcMs(target) - ymdToUtcMs(base)) / DAY_MS);
}

export function getWeekdayLabel(iso: string): string {
  const parsed = parseIsoYmd(iso);
  if (!parsed) return "";
  const dayIdx = new Date(ymdToUtcMs(parsed)).getUTCDay();
  return WEEKDAY_CN[dayIdx] ?? "";
}

export function formatMonthDay(iso: string): string {
  const parsed = parseIsoYmd(iso);
  if (!parsed) return "--";
  return `${pad2(parsed.month)}-${pad2(parsed.day)}`;
}

export function formatFullDateWithWeekday(iso: string): string {
  const weekday = getWeekdayLabel(iso);
  return weekday ? `${iso} · ${weekday}` : iso;
}

function clampYmd(year: number, month: number, day: number): YmdParts {
  const clampedDay = Math.max(1, Math.min(day, daysInMonth(year, month)));
  return { year, month, day: clampedDay };
}

function addMonthsClamped(origin: YmdParts, deltaMonths: number): YmdParts {
  const total = origin.year * 12 + (origin.month - 1) + deltaMonths;
  const year = Math.floor(total / 12);
  const month = ((total % 12) + 12) % 12 + 1;
  return clampYmd(year, month, origin.day);
}

function compareYmd(a: YmdParts, b: YmdParts): number {
  if (a.year !== b.year) return a.year - b.year;
  if (a.month !== b.month) return a.month - b.month;
  return a.day - b.day;
}

/**
 * 与 Rust 后端 `resolve_effective_date` 严格一致的重复日期滚动算法。
 */
export function resolveEffectiveDateIso(
  targetIso: string,
  repeatRule: CountdownRepeatRule,
  todayIso: string
): string {
  const target = parseIsoYmd(targetIso);
  const today = parseIsoYmd(todayIso);
  if (!target || !today) return targetIso;
  if (compareYmd(target, today) >= 0) {
    return formatYmd(target.year, target.month, target.day);
  }

  switch (repeatRule) {
    case "none":
      return formatYmd(target.year, target.month, target.day);
    case "weekly": {
      const elapsed = Math.round((ymdToUtcMs(today) - ymdToUtcMs(target)) / DAY_MS);
      const weeks = Math.ceil(elapsed / 7);
      const next = utcMsToYmd(ymdToUtcMs(target) + weeks * 7 * DAY_MS);
      return formatYmd(next.year, next.month, next.day);
    }
    case "monthly": {
      let delta = (today.year - target.year) * 12 + (today.month - target.month);
      let cand = addMonthsClamped(target, delta);
      if (compareYmd(cand, today) < 0) {
        delta += 1;
        cand = addMonthsClamped(target, delta);
      }
      return formatYmd(cand.year, cand.month, cand.day);
    }
    case "yearly": {
      let year = today.year;
      let cand = clampYmd(year, target.month, target.day);
      if (compareYmd(cand, today) < 0) {
        year += 1;
        cand = clampYmd(year, target.month, target.day);
      }
      return formatYmd(cand.year, cand.month, cand.day);
    }
  }
}

export function formatHumanDayBreakdown(absDays: number): string | null {
  if (absDays < 7) return null;
  if (absDays < 60) {
    const weeks = Math.floor(absDays / 7);
    const rem = absDays % 7;
    return rem === 0 ? `刚好 ${weeks} 周` : `约 ${weeks} 周 ${rem} 天`;
  }
  if (absDays < 365) {
    const months = Math.floor(absDays / 30);
    const rem = absDays % 30;
    return rem === 0 ? `约 ${months} 个月` : `约 ${months} 个月 ${rem} 天`;
  }
  const years = Math.floor(absDays / 365);
  const remMonths = Math.floor((absDays % 365) / 30);
  return remMonths === 0 ? `约 ${years} 年` : `约 ${years} 年 ${remMonths} 个月`;
}

export interface CountdownProgress {
  percent: number;
  elapsedDays: number;
  totalDays: number;
}

export interface CountdownMetrics {
  todayIso: string;
  effectiveDate: string;
  effectiveMonthDay: string;
  effectiveWeekday: string;
  signedDays: number;
  displayDays: number;
  phase: "today" | "upcoming" | "past";
  /** 非纪念类的单次已过期项目采用低对比度弱化展示 */
  isDimmedPast: boolean;
  /** 右侧列表状态文案（如「12 天」「今天」「已过 5 天」「第 100 天」） */
  badgeText: string;
  /** 焦点主卡动作短语 */
  leadPhrase: string;
  /** 周/月/年等效换算说明 */
  humanBreakdown: string | null;
  /** 每年重复时的周年提示 */
  occurrenceLabel: string | null;
  /** 当配置了有效起始日期时返回进度信息 */
  progress: CountdownProgress | null;
}

export function resolveCountdownMetrics(
  item: Pick<
    CountdownItem,
    "targetDate" | "repeatRule" | "startDate" | "includeStartDay" | "category"
  >,
  nowMs: number = Date.now()
): CountdownMetrics {
  const todayIso = getShanghaiTodayIso(nowMs);
  const effectiveDate = resolveEffectiveDateIso(
    item.targetDate,
    item.repeatRule,
    todayIso
  );
  const signedDays = diffIsoDays(effectiveDate, todayIso);

  const phase: CountdownMetrics["phase"] =
    signedDays === 0 ? "today" : signedDays > 0 ? "upcoming" : "past";

  const displayDays =
    signedDays === 0
      ? item.includeStartDay
        ? 1
        : 0
      : Math.abs(signedDays) + (item.includeStartDay ? 1 : 0);

  const isDimmedPast =
    phase === "past" && item.category !== ("anniversary" as CountdownCategory);

  let badgeText: string;
  let leadPhrase: string;
  if (phase === "today") {
    badgeText = "今天";
    leadPhrase = item.includeStartDay ? "就是今天 · 第 1 天" : "就是今天";
  } else if (phase === "upcoming") {
    badgeText = `${displayDays} 天`;
    leadPhrase = item.includeStartDay ? "还有（含今日）" : "距离目标还有";
  } else {
    badgeText = item.includeStartDay ? `第 ${displayDays} 天` : `已过 ${displayDays} 天`;
    leadPhrase = item.includeStartDay ? "已来到第" : "已经过去";
  }

  let occurrenceLabel: string | null = null;
  if (item.repeatRule === "yearly") {
    const origin = parseIsoYmd(item.targetDate);
    const eff = parseIsoYmd(effectiveDate);
    if (origin && eff && eff.year > origin.year) {
      occurrenceLabel = `第 ${eff.year - origin.year} 周年`;
    }
  }

  let progress: CountdownProgress | null = null;
  if (item.startDate && parseIsoYmd(item.startDate)) {
    const totalDays = diffIsoDays(effectiveDate, item.startDate);
    if (totalDays > 0) {
      const elapsedDays = Math.max(
        0,
        Math.min(totalDays, diffIsoDays(todayIso, item.startDate))
      );
      const percent = Math.round((elapsedDays / totalDays) * 100);
      progress = { percent, elapsedDays, totalDays };
    }
  }

  return {
    todayIso,
    effectiveDate,
    effectiveMonthDay: formatMonthDay(effectiveDate),
    effectiveWeekday: getWeekdayLabel(effectiveDate),
    signedDays,
    displayDays,
    phase,
    isDimmedPast,
    badgeText,
    leadPhrase,
    humanBreakdown: formatHumanDayBreakdown(displayDays),
    occurrenceLabel,
    progress,
  };
}

export interface EvaluatedCountdown {
  item: CountdownItem;
  metrics: CountdownMetrics;
}

export function evaluateCountdowns(
  items: readonly CountdownItem[],
  nowMs: number = Date.now()
): EvaluatedCountdown[] {
  return items.map((item) => ({
    item,
    metrics: resolveCountdownMetrics(item, nowMs),
  }));
}

export function selectFeaturedCountdown(
  evaluated: readonly EvaluatedCountdown[]
): EvaluatedCountdown | null {
  if (evaluated.length === 0) return null;
  const pinned = evaluated.find((entry) => entry.item.isPinned);
  if (pinned) return pinned;

  const upcoming = evaluated
    .filter((entry) => entry.metrics.signedDays >= 0)
    .sort((a, b) => {
      if (a.metrics.signedDays !== b.metrics.signedDays) {
        return a.metrics.signedDays - b.metrics.signedDays;
      }
      if (a.item.updatedAt !== b.item.updatedAt) {
        return b.item.updatedAt.localeCompare(a.item.updatedAt);
      }
      return a.item.id.localeCompare(b.item.id);
    });
  if (upcoming.length > 0) return upcoming[0];

  const past = [...evaluated].sort((a, b) => {
    if (a.metrics.signedDays !== b.metrics.signedDays) {
      return b.metrics.signedDays - a.metrics.signedDays;
    }
    if (a.item.updatedAt !== b.item.updatedAt) {
      return b.item.updatedAt.localeCompare(a.item.updatedAt);
    }
    return a.item.id.localeCompare(b.item.id);
  });
  return past[0] ?? null;
}

export function groupEvaluatedCountdowns(
  evaluated: readonly EvaluatedCountdown[]
): {
  upcoming: EvaluatedCountdown[];
  past: EvaluatedCountdown[];
} {
  const upcoming: EvaluatedCountdown[] = [];
  const past: EvaluatedCountdown[] = [];

  for (const entry of evaluated) {
    if (entry.metrics.signedDays >= 0) {
      upcoming.push(entry);
    } else {
      past.push(entry);
    }
  }

  upcoming.sort((a, b) => {
    if (a.item.isPinned !== b.item.isPinned) return a.item.isPinned ? -1 : 1;
    if (a.metrics.signedDays !== b.metrics.signedDays) {
      return a.metrics.signedDays - b.metrics.signedDays;
    }
    return b.item.updatedAt.localeCompare(a.item.updatedAt);
  });

  past.sort((a, b) => {
    if (a.item.isPinned !== b.item.isPinned) return a.item.isPinned ? -1 : 1;
    // 纪念类排在已过期普通日程前，便于查阅正数纪念日
    const aAnniv = a.item.category === "anniversary";
    const bAnniv = b.item.category === "anniversary";
    if (aAnniv !== bAnniv) return aAnniv ? -1 : 1;
    if (a.metrics.signedDays !== b.metrics.signedDays) {
      return b.metrics.signedDays - a.metrics.signedDays;
    }
    return b.item.updatedAt.localeCompare(a.item.updatedAt);
  });

  return { upcoming, past };
}
