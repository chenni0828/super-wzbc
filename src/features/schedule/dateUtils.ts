import type { CourseItem, ScheduleViewMode } from "./types";

export const WEEKDAY_SHORT_LABELS = ["一", "二", "三", "四", "五", "六", "日"] as const;
export const WEEKDAY_FULL_LABELS = [
  "周一",
  "周二",
  "周三",
  "周四",
  "周五",
  "周六",
  "周日",
] as const;

export interface CalendarDayCell {
  date: Date;
  iso: string;
  year: number;
  month: number;
  day: number;
  /** 1 = 周一 ... 7 = 周日 */
  weekday: number;
  weekdayShort: string;
  weekdayFull: string;
  isToday: boolean;
  isCurrentMonth: boolean;
}

export function normalizeDate(date: Date): Date {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate());
}

export function parseIsoDate(iso: string): Date | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso.trim());
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = new Date(year, month - 1, day);
  if (
    date.getFullYear() !== year ||
    date.getMonth() !== month - 1 ||
    date.getDate() !== day
  ) {
    return null;
  }
  return date;
}

export function toIsoDate(date: Date): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

export function getWeekdayMondayFirst(date: Date): number {
  const raw = date.getDay();
  return raw === 0 ? 7 : raw;
}

export function isMondayIsoDate(iso: string): boolean {
  const parsed = parseIsoDate(iso);
  if (!parsed) return false;
  return getWeekdayMondayFirst(parsed) === 1;
}

export function addDays(date: Date, delta: number): Date {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate() + delta);
}

export function addMonths(date: Date, delta: number): Date {
  return new Date(date.getFullYear(), date.getMonth() + delta, 1);
}

export function isSameDay(a: Date, b: Date): boolean {
  return (
    a.getFullYear() === b.getFullYear() &&
    a.getMonth() === b.getMonth() &&
    a.getDate() === b.getDate()
  );
}

function diffCalendarDays(target: Date, base: Date): number {
  const utcTarget = Date.UTC(
    target.getFullYear(),
    target.getMonth(),
    target.getDate()
  );
  const utcBase = Date.UTC(base.getFullYear(), base.getMonth(), base.getDate());
  return Math.floor((utcTarget - utcBase) / 86_400_000);
}

/**
 * 计算指定日期属于学期的第几周：
 * - 优先使用 semesterStartDate（第 1 周周一）精确计算；
 * - 若未配置 semesterStartDate 但后端给出了 currentWeek，则按与今天所在周的偏移量推算；
 * - 两者皆为空时返回 null（不伪造当前周）。
 */
export function resolveWeekForDate(
  targetDate: Date,
  semesterStartDate: string | null,
  currentWeek: number | null,
  today: Date = new Date()
): number | null {
  if (semesterStartDate) {
    const start = parseIsoDate(semesterStartDate);
    if (start) {
      const days = diffCalendarDays(targetDate, start);
      if (days < 0) {
        return 0;
      }
      return Math.floor(days / 7) + 1;
    }
  }

  if (currentWeek != null) {
    const todayMonday = addDays(today, -(getWeekdayMondayFirst(today) - 1));
    const targetMonday = addDays(
      targetDate,
      -(getWeekdayMondayFirst(targetDate) - 1)
    );
    const weekDelta = Math.round(diffCalendarDays(targetMonday, todayMonday) / 7);
    return currentWeek + weekDelta;
  }

  return null;
}

/**
 * 按当前展示周次过滤课程，防止非本周课程同时出现在课表网格中（教务系统接口参考 §6.5）。
 */
export function filterCoursesByWeek(
  courses: CourseItem[],
  weekNumber: number | null
): CourseItem[] {
  if (weekNumber === null) {
    return courses;
  }
  if (weekNumber <= 0) {
    return [];
  }
  return courses.filter(
    (course) => course.weeks.length === 0 || course.weeks.includes(weekNumber)
  );
}

export function formatWeekStatusLabel(
  weekNumber: number | null,
  totalWeeks: number | null
): string {
  if (weekNumber === null) {
    return "第 -- 周";
  }
  if (weekNumber <= 0) {
    return "未开学";
  }
  if (totalWeeks != null && weekNumber > totalWeeks) {
    return "学期已结束";
  }
  return `第 ${weekNumber} 周`;
}

function buildCell(date: Date, today: Date, referenceMonth: number): CalendarDayCell {
  const normalized = normalizeDate(date);
  const weekday = getWeekdayMondayFirst(normalized);
  return {
    date: normalized,
    iso: toIsoDate(normalized),
    year: normalized.getFullYear(),
    month: normalized.getMonth() + 1,
    day: normalized.getDate(),
    weekday,
    weekdayShort: WEEKDAY_SHORT_LABELS[weekday - 1],
    weekdayFull: WEEKDAY_FULL_LABELS[weekday - 1],
    isToday: isSameDay(normalized, today),
    isCurrentMonth: normalized.getMonth() === referenceMonth,
  };
}

export function getWeekDays(anchorDate: Date, today: Date = new Date()): CalendarDayCell[] {
  const base = normalizeDate(anchorDate);
  const offsetToMonday = getWeekdayMondayFirst(base) - 1;
  const monday = addDays(base, -offsetToMonday);
  return Array.from({ length: 7 }, (_, index) =>
    buildCell(addDays(monday, index), today, base.getMonth())
  );
}

/**
 * 生成移动端顶部可左右滑动的日期条（以选中日期为中心向前后展开）。
 */
export function getSlidingDateRange(
  anchorDate: Date,
  radiusDays = 14,
  today: Date = new Date()
): CalendarDayCell[] {
  const base = normalizeDate(anchorDate);
  const total = radiusDays * 2 + 1;
  return Array.from({ length: total }, (_, index) =>
    buildCell(addDays(base, index - radiusDays), today, base.getMonth())
  );
}

/**
 * 生成以周一为起始列的月历网格（固定 42 格以稳定高度）。
 */
export function getMonthGrid(anchorDate: Date, today: Date = new Date()): CalendarDayCell[] {
  const base = normalizeDate(anchorDate);
  const firstOfMonth = new Date(base.getFullYear(), base.getMonth(), 1);
  const leadingDays = getWeekdayMondayFirst(firstOfMonth) - 1;
  const gridStart = addDays(firstOfMonth, -leadingDays);

  return Array.from({ length: 42 }, (_, index) =>
    buildCell(addDays(gridStart, index), today, base.getMonth())
  );
}

/**
 * 点击课表右上角文字时的切换顺序：日 -> 周 -> 月 -> 日。
 */
export function getNextScheduleView(current: ScheduleViewMode): ScheduleViewMode {
  switch (current) {
    case "day":
      return "week";
    case "week":
      return "month";
    case "month":
      return "day";
  }
}

export function getScheduleViewLabel(view: ScheduleViewMode): string {
  switch (view) {
    case "day":
      return "日视图";
    case "week":
      return "周视图";
    case "month":
      return "月视图";
  }
}
