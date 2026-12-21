import {
  PRESET_PERIOD_TIMES,
  type CourseItem,
  type PeriodTimeSlot,
  type ScheduleViewMode,
  type WeekStartDay,
} from "./types";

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

export function getWeekdayShortLabels(
  weekStartDay: WeekStartDay = 1
): readonly string[] {
  return weekStartDay === 7
    ? ["日", "一", "二", "三", "四", "五", "六"]
    : WEEKDAY_SHORT_LABELS;
}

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

export function getOffsetFromWeekStart(
  date: Date,
  weekStartDay: WeekStartDay = 1
): number {
  if (weekStartDay === 7) {
    return date.getDay(); // 周日=0 ... 周六=6
  }
  return getWeekdayMondayFirst(date) - 1; // 周一=0 ... 周日=6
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

export function getWeekStartDate(date: Date, weekStartDay: WeekStartDay = 1): Date {
  return addDays(normalizeDate(date), -getOffsetFromWeekStart(date, weekStartDay));
}

/**
 * 计算指定日期属于学期的第几周：
 * - 优先使用 semesterStartDate 按每周起始日对齐自然周计算；
 * - 若未配置 semesterStartDate 但后端给出了 currentWeek，则按与今天所在周的偏移量推算；
 * - 两者皆为空时返回 null（不伪造当前周）。
 */
export function resolveWeekForDate(
  targetDate: Date,
  semesterStartDate: string | null,
  currentWeek: number | null,
  today: Date = new Date(),
  weekStartDay: WeekStartDay = 1
): number | null {
  if (semesterStartDate) {
    const start = parseIsoDate(semesterStartDate);
    if (start) {
      const startWeekBegin = getWeekStartDate(start, weekStartDay);
      const targetWeekBegin = getWeekStartDate(targetDate, weekStartDay);
      const days = diffCalendarDays(targetWeekBegin, startWeekBegin);
      if (days < 0) {
        return 0;
      }
      return Math.floor(days / 7) + 1;
    }
  }

  if (currentWeek != null) {
    const todayWeekBegin = getWeekStartDate(today, weekStartDay);
    const targetWeekBegin = getWeekStartDate(targetDate, weekStartDay);
    const weekDelta = Math.round(diffCalendarDays(targetWeekBegin, todayWeekBegin) / 7);
    return currentWeek + weekDelta;
  }

  return null;
}

export function isCourseActiveInWeek(
  course: CourseItem,
  weekNumber: number | null
): boolean {
  if (weekNumber === null) {
    return true;
  }
  if (weekNumber <= 0) {
    return false;
  }
  return course.weeks.length === 0 || course.weeks.includes(weekNumber);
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

export function getWeekDays(
  anchorDate: Date,
  today: Date = new Date(),
  weekStartDay: WeekStartDay = 1,
  showWeekend = true
): CalendarDayCell[] {
  const base = normalizeDate(anchorDate);
  const weekStart = getWeekStartDate(base, weekStartDay);
  const allSeven = Array.from({ length: 7 }, (_, index) =>
    buildCell(addDays(weekStart, index), today, base.getMonth())
  );
  if (showWeekend) {
    return allSeven;
  }
  return allSeven.filter((cell) => cell.weekday <= 5);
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
 * 生成按自然周对齐的连续周分页（每页严格 7 天，遵守 weekStartDay 起始日），
 * 供日视图日期条稳定展示当周 7 天并支持整周左右滑动切换。
 */
export function getSlidingWeekPages(
  anchorDate: Date,
  radiusWeeks = 3,
  today: Date = new Date(),
  weekStartDay: WeekStartDay = 1
): CalendarDayCell[][] {
  const baseWeekStart = getWeekStartDate(anchorDate, weekStartDay);
  const totalWeeks = radiusWeeks * 2 + 1;
  return Array.from({ length: totalWeeks }, (_, pageIndex) => {
    const pageStart = addDays(baseWeekStart, (pageIndex - radiusWeeks) * 7);
    return Array.from({ length: 7 }, (_, dayOffset) =>
      buildCell(addDays(pageStart, dayOffset), today, pageStart.getMonth())
    );
  });
}

/**
 * 生成以设定起始日为第一列的月历网格（固定 42 格以稳定高度）。
 */
export function getMonthGrid(
  anchorDate: Date,
  today: Date = new Date(),
  weekStartDay: WeekStartDay = 1
): CalendarDayCell[] {
  const base = normalizeDate(anchorDate);
  const firstOfMonth = new Date(base.getFullYear(), base.getMonth(), 1);
  const leadingDays = getOffsetFromWeekStart(firstOfMonth, weekStartDay);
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

export function getScheduleViewShortLabel(view: ScheduleViewMode): string {
  switch (view) {
    case "day":
      return "日";
    case "week":
      return "周";
    case "month":
      return "月";
  }
}

export function formatWeekDateRange(weekDays: CalendarDayCell[]): string {
  if (weekDays.length === 0) return "";
  const first = weekDays[0];
  const last = weekDays[weekDays.length - 1];
  if (first.month === last.month) {
    return `${first.month}月${first.day}日 - ${last.day}日`;
  }
  return `${first.month}月${first.day}日 - ${last.month}月${last.day}日`;
}

/**
 * 计算跳转到指定学期周次的目标日期（保留当前选中星期偏移，未开学/已结束时回落到该周起始日）。
 */
export function resolveDateForWeek(params: {
  targetWeek: number;
  selectedDate: Date;
  semesterStartDate: string | null;
  currentWeek: number | null;
  today?: Date;
  weekStartDay?: WeekStartDay;
}): Date | null {
  const {
    targetWeek,
    selectedDate,
    semesterStartDate,
    currentWeek,
    today = new Date(),
    weekStartDay = 1,
  } = params;
  if (targetWeek < 1) return null;

  const currentDisplayWeek = resolveWeekForDate(
    selectedDate,
    semesterStartDate,
    currentWeek,
    today,
    weekStartDay
  );
  if (currentDisplayWeek !== null && currentDisplayWeek >= 1) {
    return addDays(normalizeDate(selectedDate), (targetWeek - currentDisplayWeek) * 7);
  }

  if (semesterStartDate) {
    const start = parseIsoDate(semesterStartDate);
    if (start) {
      const startWeekBegin = getWeekStartDate(start, weekStartDay);
      return addDays(startWeekBegin, (targetWeek - 1) * 7);
    }
  }

  if (currentWeek != null) {
    const todayWeekBegin = getWeekStartDate(today, weekStartDay);
    return addDays(todayWeekBegin, (targetWeek - currentWeek) * 7);
  }

  return null;
}

const CHINESE_SECTION_DIGITS = [
  "",
  "一",
  "二",
  "三",
  "四",
  "五",
  "六",
  "七",
  "八",
  "九",
  "十",
];

export function formatChineseSectionLabel(section: number): string {
  if (section >= 1 && section <= 10) {
    return `第${CHINESE_SECTION_DIGITS[section]}节`;
  }
  if (section > 10 && section < 20) {
    return `第十${CHINESE_SECTION_DIGITS[section - 10]}节`;
  }
  if (section === 20) {
    return "第二十节";
  }
  return `第 ${section} 节`;
}

export function parseHhmmToMinutes(raw: string): number | null {
  const match = /^(\d{2}):(\d{2})$/.exec(raw.trim());
  if (!match) return null;
  const h = Number(match[1]);
  const m = Number(match[2]);
  if (h < 0 || h > 23 || m < 0 || m > 59) return null;
  return h * 60 + m;
}

export function formatMinutesToHhmm(totalMinutes: number): string {
  const clamped = Math.max(0, Math.min(23 * 60 + 59, Math.round(totalMinutes)));
  const h = Math.floor(clamped / 60);
  const m = clamped % 60;
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
}

export function addMinutesToTime(hhmm: string, deltaMinutes: number): string {
  const parsed = parseHhmmToMinutes(hhmm);
  if (parsed === null) return hhmm;
  return formatMinutesToHhmm(parsed + deltaMinutes);
}

/**
 * 构建指定总节数对应的参考作息时间模板（基于 PRESET_PERIOD_TIMES，超过 12 节按统一时长顺推）。
 */
export function buildPresetPeriodTimes(
  totalSections: number,
  durationMinutes = 45
): PeriodTimeSlot[] {
  const count = Math.max(1, Math.min(20, totalSections));
  const result: PeriodTimeSlot[] = [];
  for (let sec = 1; sec <= count; sec += 1) {
    const preset = PRESET_PERIOD_TIMES.find((p) => p.section === sec);
    if (preset) {
      result.push({
        section: sec,
        startTime: preset.startTime,
        endTime: addMinutesToTime(preset.startTime, durationMinutes),
      });
    } else {
      const prev = result[result.length - 1];
      const nextStart = prev ? addMinutesToTime(prev.endTime, 10) : "08:10";
      result.push({
        section: sec,
        startTime: nextStart,
        endTime: addMinutesToTime(nextStart, durationMinutes),
      });
    }
  }
  return result;
}

export function formatSectionTimeRange(
  startSection: number,
  endSection: number,
  periodTimeMap: Map<number, PeriodTimeSlot>
): string | null {
  const startSlot = periodTimeMap.get(startSection);
  const endSlot = periodTimeMap.get(endSection);
  if (startSlot?.startTime && endSlot?.endTime) {
    return `${startSlot.startTime} - ${endSlot.endTime}`;
  }
  if (startSlot?.startTime && startSlot?.endTime && startSection === endSection) {
    return `${startSlot.startTime} - ${startSlot.endTime}`;
  }
  return null;
}

export interface DecoratedCourse {
  course: CourseItem;
  isCurrentWeek: boolean;
}

export interface WeekCourseBlock {
  key: string;
  weekday: number;
  startSection: number;
  endSection: number;
  items: DecoratedCourse[];
  primary: DecoratedCourse;
  /** 同一天部分重叠课程的并排子列下标 (0-based) */
  laneIndex: number;
  /** 所属冲突簇的总子列数（1 或 2），保证相邻重叠课程互不遮挡 */
  laneCount: number;
  /** 点击时展开该冲突簇中所有与之重叠的课程 */
  clusterCourses: DecoratedCourse[];
}

/**
 * 为周视图构建无遮挡课程布局：
 * 1. 同星期、同起止节次的课程先合并为同一块（本周课程优先排首位）；
 * 2. 同星期、节次存在部分交集的块自动归入冲突簇并分配并排子列（最多 2 列，第 3 列起归并进第 2 列），
 *    彻底避免部分重叠课程相互压盖。
 */
export function buildWeekCourseBlocks(
  decoratedCourses: DecoratedCourse[]
): WeekCourseBlock[] {
  const byWeekday = new Map<number, DecoratedCourse[]>();
  for (const entry of decoratedCourses) {
    const list = byWeekday.get(entry.course.weekday) ?? [];
    list.push(entry);
    byWeekday.set(entry.course.weekday, list);
  }

  const allBlocks: WeekCourseBlock[] = [];

  for (const [weekday, dayEntries] of byWeekday.entries()) {
    // 1. 先按完全相同的起止节次分组，本周课排在最前
    const exactMap = new Map<
      string,
      {
        startSection: number;
        endSection: number;
        items: DecoratedCourse[];
      }
    >();
    for (const entry of dayEntries) {
      const start = Math.max(1, entry.course.startSection);
      const end = Math.max(start, entry.course.endSection);
      const key = `${weekday}-${start}-${end}`;
      const existing = exactMap.get(key);
      if (existing) {
        existing.items.push(entry);
      } else {
        exactMap.set(key, { startSection: start, endSection: end, items: [entry] });
      }
    }

    const slots = Array.from(exactMap.entries())
      .map(([key, value]) => {
        value.items.sort((a, b) => {
          if (a.isCurrentWeek !== b.isCurrentWeek) {
            return a.isCurrentWeek ? -1 : 1;
          }
          return a.course.name.localeCompare(b.course.name, "zh-CN");
        });
        return { key, ...value };
      })
      .sort((a, b) => {
        if (a.startSection !== b.startSection) {
          return a.startSection - b.startSection;
        }
        return b.endSection - a.endSection;
      });

    // 2. 将区间有交集的块聚合成连通冲突簇
    const clusters: (typeof slots)[] = [];
    let currentCluster: typeof slots = [];
    let clusterEnd = -1;

    for (const slot of slots) {
      if (currentCluster.length === 0 || slot.startSection <= clusterEnd) {
        currentCluster.push(slot);
        clusterEnd = Math.max(clusterEnd, slot.endSection);
      } else {
        clusters.push(currentCluster);
        currentCluster = [slot];
        clusterEnd = slot.endSection;
      }
    }
    if (currentCluster.length > 0) {
      clusters.push(currentCluster);
    }

    // 3. 对每个冲突簇分配最多 2 个并排子列
    for (const cluster of clusters) {
      const clusterCourses = cluster.flatMap((slot) => slot.items);
      const laneEndTimes: number[] = [];
      const placed: {
        slot: (typeof slots)[number];
        laneIndex: number;
      }[] = [];

      for (const slot of cluster) {
        let assignedLane = -1;
        for (let i = 0; i < laneEndTimes.length; i += 1) {
          if (slot.startSection > laneEndTimes[i]) {
            assignedLane = i;
            laneEndTimes[i] = slot.endSection;
            break;
          }
        }
        if (assignedLane === -1) {
          if (laneEndTimes.length < 2) {
            assignedLane = laneEndTimes.length;
            laneEndTimes.push(slot.endSection);
          } else {
            // 超过 2 列时并入与当前块有交集且结束最早的已有块，并重排本周优先，避免非本周课遮挡本周课
            const overlapping = placed.filter(
              (entry) =>
                entry.slot.startSection <= slot.endSection &&
                entry.slot.endSection >= slot.startSection
            );
            const candidates = overlapping.length > 0 ? overlapping : placed;
            const target = candidates.reduce((best, cur) =>
              cur.slot.endSection < best.slot.endSection ? cur : best
            );
            target.slot.items.push(...slot.items);
            target.slot.items.sort((a, b) => {
              if (a.isCurrentWeek !== b.isCurrentWeek) {
                return a.isCurrentWeek ? -1 : 1;
              }
              return a.course.name.localeCompare(b.course.name, "zh-CN");
            });
            target.slot.endSection = Math.max(target.slot.endSection, slot.endSection);
            laneEndTimes[target.laneIndex] = Math.max(
              laneEndTimes[target.laneIndex],
              slot.endSection
            );
            continue;
          }
        }
        placed.push({ slot, laneIndex: assignedLane });
      }

      const laneCount = Math.max(1, laneEndTimes.length);
      for (const { slot, laneIndex } of placed) {
        allBlocks.push({
          key: slot.key,
          weekday,
          startSection: slot.startSection,
          endSection: slot.endSection,
          items: slot.items,
          primary: slot.items[0],
          laneIndex,
          laneCount,
          clusterCourses,
        });
      }
    }
  }

  return allBlocks;
}

export interface UpcomingCourseDay {
  date: Date;
  iso: string;
  /** 相对选中日期向后偏移的天数（>= 1） */
  offsetDays: number;
  /** 预告区块标题，如「明日预告」「后天预告」「次日预告」「下一有课日」 */
  heading: string;
  /** 预告日期副标签，如「周三」「12月11日 周五」 */
  dayLabel: string;
  courses: DecoratedCourse[];
}

export interface FindNextCourseDayParams {
  selectedDate: Date;
  courses: CourseItem[];
  semesterStartDate: string | null;
  currentWeek: number | null;
  totalWeeks: number | null;
  today?: Date;
  weekStartDay?: WeekStartDay;
  maxLookaheadDays?: number;
}

/**
 * 从选中日期次日起向后扫描最近 `maxLookaheadDays` 天，找到首个有排课的日期，
 * 供日视图少课（0~1 节）时展示轻量「明日 / 下一有课日」预告。
 */
export function findNextCourseDay({
  selectedDate,
  courses,
  semesterStartDate,
  currentWeek,
  totalWeeks,
  today = new Date(),
  weekStartDay = 1,
  maxLookaheadDays = 14,
}: FindNextCourseDayParams): UpcomingCourseDay | null {
  if (courses.length === 0) {
    return null;
  }

  const base = normalizeDate(selectedDate);
  const todayNorm = normalizeDate(today);
  const selectedIsToday = isSameDay(base, todayNorm);

  for (let offset = 1; offset <= maxLookaheadDays; offset += 1) {
    const candidate = addDays(base, offset);
    const week = resolveWeekForDate(
      candidate,
      semesterStartDate,
      currentWeek,
      todayNorm,
      weekStartDay
    );

    if (totalWeeks != null && week != null && week > totalWeeks) {
      break;
    }

    const activeCourses = filterCoursesByWeek(courses, week);
    const weekday = getWeekdayMondayFirst(candidate);
    const matched = activeCourses
      .filter((course) => course.weekday === weekday)
      .sort((a, b) => {
        if (a.startSection !== b.startSection) {
          return a.startSection - b.startSection;
        }
        if (a.endSection !== b.endSection) {
          return a.endSection - b.endSection;
        }
        return a.name.localeCompare(b.name, "zh-CN");
      });

    if (matched.length === 0) {
      continue;
    }

    const weekdayText = `周${WEEKDAY_SHORT_LABELS[weekday - 1]}`;
    const monthDayText = `${candidate.getMonth() + 1}月${candidate.getDate()}日`;

    let heading: string;
    let dayLabel: string;
    if (selectedIsToday && offset === 1) {
      heading = "明日预告";
      dayLabel = weekdayText;
    } else if (selectedIsToday && offset === 2) {
      heading = "后天预告";
      dayLabel = weekdayText;
    } else if (!selectedIsToday && offset === 1) {
      heading = "次日预告";
      dayLabel = `${monthDayText} ${weekdayText}`;
    } else {
      heading = "下一有课日";
      dayLabel = `${monthDayText} ${weekdayText}`;
    }

    return {
      date: candidate,
      iso: toIsoDate(candidate),
      offsetDays: offset,
      heading,
      dayLabel,
      courses: matched.map((course) => ({ course, isCurrentWeek: true })),
    };
  }

  return null;
}
