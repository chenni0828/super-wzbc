import type {
  MySeatSnapshot,
  SeatSubareaGroup,
  ServiceWindowStatus,
  ZoneSeatsSnapshot,
} from "./types";

export interface SeatFilterOptions {
  onlyAvailable: boolean;
  subarea: string;
  keyword: string;
}

export interface AttendanceGuardSummary {
  /** 是否处于高风险缺勤预警（剩余容错 <= 2 天） */
  isAbsenceUrgent: boolean;
  /** 是否在开放时段内今日尚未签到 */
  needsCheckInNow: boolean;
  /** 距离 22 天续期达标还差天数 */
  remainingTargetDays: number | null;
  /** 紧凑状态提示语 */
  stale: boolean;
  guardBadgeText: string;
}

/**
 * 依据《座位预约系统使用指南 v2.0》精准映射各楼栋官方考勤二维码所在地（跨区域扫码无效）。
 */
export function resolveCheckInLocation(
  zone?: string | null,
  building?: string | null
): string | null {
  const source = `${building ?? ""} ${zone ?? ""}`.trim();
  if (!source) return null;
  if (source.includes("图书馆")) {
    return "图书馆一楼大厅";
  }
  if (source.includes("博闻楼")) {
    return "博闻楼 3 楼出 1、2 号电梯右转";
  }
  if (source.includes("经世楼")) {
    return "经世楼 2 楼 212 教室";
  }
  return null;
}

export const SEAT_GUIDE_READ_STORAGE_KEY = "superwzbc.librarySeat.guideReadVersion";
export const SEAT_GUIDE_VERSION = "v2.0-b321";

export function hasReadSeatGuide(): boolean {
  try {
    return (
      typeof window !== "undefined" &&
      window.localStorage.getItem(SEAT_GUIDE_READ_STORAGE_KEY) ===
        SEAT_GUIDE_VERSION
    );
  } catch {
    return false;
  }
}

export function markSeatGuideRead(): void {
  try {
    if (typeof window !== "undefined") {
      window.localStorage.setItem(
        SEAT_GUIDE_READ_STORAGE_KEY,
        SEAT_GUIDE_VERSION
      );
    }
  } catch {
    // 隐私模式或存储受限时忽略持久化失败
  }
}

/**
 * 按固定北京时间（UTC+8）精确到秒实时计算 07:00:00 ~ 21:00:00 服务开放窗口，
 * 避免页面长时间停留跨过 07:00 / 21:00 时沿用快照中的旧状态。
 */
export function computeShanghaiServiceWindow(
  nowMs: number = Date.now()
): ServiceWindowStatus {
  const shanghaiMs = nowMs + 8 * 3600 * 1000;
  const d = new Date(shanghaiMs);
  const hour = d.getUTCHours();
  const minute = d.getUTCMinutes();
  const second = d.getUTCSeconds();
  const secs = hour * 3600 + minute * 60 + second;
  const isOpen = secs >= 7 * 3600 && secs <= 21 * 3600;
  const pad = (n: number) => String(n).padStart(2, "0");
  const currentTimeShanghai = `${pad(hour)}:${pad(minute)}`;

  const hint = isOpen
    ? "每日 07:00 ~ 21:00 开放预约与现场扫码考勤"
    : secs < 7 * 3600
      ? "当前尚未开放，每日 07:00 起开放预约与现场扫码考勤"
      : "今日 21:00 已结束预约与考勤，次日 07:00 恢复开放";

  return {
    isOpen,
    windowLabel: "07:00 ~ 21:00",
    currentTimeShanghai,
    hint,
  };
}

/**
 * 过滤区域内的分区/桌位/座位：支持「仅看可预约」、分区单选与桌号/座位号搜索。
 */
export function filterZoneSubareas(
  zone: ZoneSeatsSnapshot | null,
  options: SeatFilterOptions
): SeatSubareaGroup[] {
  if (!zone) return [];

  const selectedSub = options.subarea.trim();
  const kw = options.keyword.trim().toLowerCase();

  const nextSubareas: SeatSubareaGroup[] = [];
  for (const sub of zone.subareas) {
    if (selectedSub && selectedSub !== "ALL" && sub.subarea !== selectedSub) {
      continue;
    }

    const nextDesks = [];
    let subAvailable = 0;
    let subTotal = 0;

    for (const desk of sub.desks) {
      const seats = desk.seats.filter((seat) => {
        if (options.onlyAvailable && seat.status !== "available") {
          return false;
        }
        if (kw) {
          const haystack = `${seat.subarea} ${seat.desk}桌 ${seat.desk}-${seat.seatNumber} ${seat.seatNumber}`.toLowerCase();
          return haystack.includes(kw);
        }
        return true;
      });

      if (seats.length === 0) continue;

      const availableCount = seats.filter((s) => s.status === "available").length;
      subAvailable += availableCount;
      subTotal += seats.length;

      nextDesks.push({
        desk: desk.desk,
        seats,
        availableCount,
        totalCount: seats.length,
      });
    }

    if (nextDesks.length > 0) {
      nextSubareas.push({
        subarea: sub.subarea,
        desks: nextDesks,
        availableCount: subAvailable,
        totalCount: subTotal,
      });
    }
  }

  return nextSubareas;
}

/**
 * 评估已持座用户的「守座防违约」风险与今日签到提醒状态。
 */
export function evaluateAttendanceGuard(
  mySeat: MySeatSnapshot,
  openWindow: ServiceWindowStatus,
  nowMs = Date.now()
): AttendanceGuardSummary {
  const today = shanghaiDay(nowMs);
  const stamp = mySeat.checkInTime?.trim() ?? "";
  const clockOnly = /^([01]?\d|2[0-3]):[0-5]\d(:[0-5]\d)?$/.test(stamp);
  const stale = mySeat.hasSeat && (recordDay(mySeat.lastSyncedAt ?? "") !== today ||
    (!!stamp && !mySeat.checkedInToday) ||
    (mySeat.checkedInToday && !clockOnly && recordDay(stamp) !== today));
  const remainingQuota = mySeat.remainingAbsenceQuota;
  const isAbsenceUrgent = !stale && remainingQuota != null && remainingQuota <= 2;
  const needsCheckInNow =
    !stale && mySeat.hasSeat && !mySeat.checkedInToday && openWindow.isOpen;

  const remainingTargetDays =
    mySeat.totalAttendanceDays != null
      ? Math.max(0, mySeat.attendanceTargetDays - mySeat.totalAttendanceDays)
      : null;

  let guardBadgeText = "暂无固定座位";
  if (mySeat.hasSeat) {
    if (stale) {
      guardBadgeText = "待同步";
    } else if (mySeat.checkedInToday) {
      guardBadgeText = mySeat.checkInTime
        ? `今日已签 · ${extractClockLabel(mySeat.checkInTime)}`
        : "今日已签到";
    } else if (openWindow.isOpen) {
      guardBadgeText = "今日待现场扫码签到";
    } else {
      guardBadgeText = "今日未签到（窗口未开）";
    }
  }

  return {
    stale,
    isAbsenceUrgent,
    needsCheckInNow,
    remainingTargetDays,
    guardBadgeText,
  };
}

/**
 * 从时间戳或时间文案中提取简洁时钟片段（如 `2026-12-14T08:15:00+08:00` -> `08:15`）。
 */
export function extractClockLabel(raw: string | null | undefined): string {
  if (!raw) return "--:--";
  const match = raw.match(/(\d{2}:\d{2})/);
  return match ? match[1] : raw;
}

/**
 * 将 `datetime-local` 输入值（如 `2026-12-15T09:00`）转为带 `+08:00` 的 ISO 8601 字符串。
 */
export function localInputToShanghaiIso(localValue: string): string | null {
  const trimmed = localValue.trim();
  const match = trimmed.match(/^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})(?::(\d{2}))?$/);
  if (!match) return null;
  const seconds = match[3] ?? "00";
  return `${match[1]}T${match[2]}:${seconds}+08:00`;
}

/**
 * 生成下一个指定北京时间（`hour:minute`）的 `datetime-local` 字符串（若今日已过则自动顺延至明日）。
 */
export function buildNextShanghaiLocalInput(
  hour: number,
  minute: number,
  nowMs: number = Date.now()
): string {
  const shanghaiOffsetMs = 8 * 3600 * 1000;
  const nowSh = new Date(nowMs + shanghaiOffsetMs);
  let year = nowSh.getUTCFullYear();
  let month = nowSh.getUTCMonth();
  let day = nowSh.getUTCDate();

  const candidateUtcMs =
    Date.UTC(year, month, day, hour, minute, 0) - shanghaiOffsetMs;
  if (candidateUtcMs <= nowMs + 10_000) {
    const tomorrow = new Date(Date.UTC(year, month, day + 1));
    year = tomorrow.getUTCFullYear();
    month = tomorrow.getUTCMonth();
    day = tomorrow.getUTCDate();
  }

  const pad = (n: number) => String(n).padStart(2, "0");
  return `${year}-${pad(month + 1)}-${pad(day)}T${pad(hour)}:${pad(minute)}`;
}

/**
 * 格式化准点倒计时剩余时间（结合校方时钟偏移 `serverOffsetMs`）。
 */
export function formatScheduleCountdown(
  scheduledAtIso: string | null,
  serverOffsetMs: number | null,
  nowMs: number
): string | null {
  if (!scheduledAtIso) return null;
  const targetMs = Date.parse(scheduledAtIso);
  if (!Number.isFinite(targetMs)) return null;
  const adjustedNow = nowMs + (serverOffsetMs ?? 0);
  const diffSec = Math.max(0, Math.ceil((targetMs - adjustedNow) / 1000));
  if (diffSec === 0) return "即将触发";
  const hours = Math.floor(diffSec / 3600);
  const mins = Math.floor((diffSec % 3600) / 60);
  const secs = diffSec % 60;
  const pad = (n: number) => String(n).padStart(2, "0");
  if (hours > 0) {
    return `${hours}:${pad(mins)}:${pad(secs)}`;
  }
  return `${pad(mins)}:${pad(secs)}`;
}

function shanghaiDay(ms: number) {
  const date = new Date(ms + 8 * 3600000);
  return Number.isFinite(date.getTime()) ? date.toISOString().slice(0, 10) : null;
}

function recordDay(value: string) {
  if (/^\d{10}(\d{3})?$/.test(value)) return shanghaiDay(Number(value) * (value.length === 10 ? 1000 : 1));
  if (!/^\d{4}-\d{2}-\d{2}/.test(value)) return null;
  if (/Z$|[+-]\d\d:?\d\d$/.test(value)) return shanghaiDay(Date.parse(value));
  return value.slice(0, 10);
}
