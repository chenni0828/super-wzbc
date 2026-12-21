import {
  formatSectionTimeRange,
  parseHhmmToMinutes,
  type DecoratedCourse,
} from "./dateUtils";
import type { CourseItem, PeriodTimeSlot } from "./types";

export type CourseLivePhase = "past" | "in_class" | "next" | "upcoming";

export interface CourseTimeSegment {
  course: CourseItem;
  decorated: DecoratedCourse;
  /** 单小节精细拆分时为当前节次，整门课降级合并时为 null */
  section: number | null;
  startMs: number;
  endMs: number;
  startTimeText: string;
  endTimeText: string;
  timeRangeLabel: string;
  /** 紧凑节次标签（如「第 1 节」或「第 1-2 节」） */
  compactSectionLabel: string;
  /** 完整节次标签（连堂时如「第 1 节 · 共 1-2 节」） */
  fullSectionLabel: string;
}

export type ScheduleLiveState =
  | { kind: "no_schedule" }
  | { kind: "missing_period_times"; todayCourseCount: number }
  | {
      kind: "in_class";
      course: CourseItem;
      decorated: DecoratedCourse;
      concurrentCount: number;
      activeSection: number | null;
      startMs: number;
      endMs: number;
      remainingMs: number;
      /** 0..100 整数百分比（用于文本展示） */
      progressPercent: number;
      /** 0..100 浮点百分比（用于进度条平滑宽度） */
      progressWidthPercent: number;
      timeRangeLabel: string;
      compactSectionLabel: string;
      fullSectionLabel: string;
    }
  | {
      kind: "between_classes";
      nextCourse: CourseItem;
      decorated: DecoratedCourse;
      /** 今日是否已至少结束过一节（区分课间休息与首节课前） */
      isIntermission: boolean;
      /** 是否为同一门连堂大课的内部小课间 */
      isSameCourseBreak: boolean;
      nextSection: number | null;
      startsAtMs: number;
      remainingMs: number;
      startTimeLabel: string;
      compactSectionLabel: string;
      fullSectionLabel: string;
    }
  | { kind: "finished_today" };

export interface ScheduleLiveStatusResult {
  state: ScheduleLiveState;
  /** 今日各门生效课程的实时阶段，用于日/周视图高亮与降权 */
  coursePhaseMap: Map<string, CourseLivePhase>;
  /** 是否需要 1 秒高频刷新（仅最后 60 秒内启用秒级跳动） */
  needsSecondTick: boolean;
}

function buildLocalTimeMs(dayDate: Date, hhmmMinutes: number): number {
  const hours = Math.floor(hhmmMinutes / 60);
  const minutes = hhmmMinutes % 60;
  return new Date(
    dayDate.getFullYear(),
    dayDate.getMonth(),
    dayDate.getDate(),
    hours,
    minutes,
    0,
    0
  ).getTime();
}

function formatRangeSectionLabel(startSection: number, endSection: number): string {
  return startSection === endSection
    ? `第 ${startSection} 节`
    : `第 ${startSection}-${endSection} 节`;
}

/**
 * 解析单门课程在指定日期下的精确上下课片段：
 * - 若该课程覆盖的所有小节均已配置合法起止时间，按单小节精细拆分，准确感知连堂课间休息；
 * - 若中间小节缺失但首尾起止时间齐全，平滑降级为整门课连续片段；
 * - 否则返回空数组。
 */
export function resolveCourseTimeSegments(
  decorated: DecoratedCourse,
  periodTimeMap: Map<number, PeriodTimeSlot>,
  dayDate: Date
): CourseTimeSegment[] {
  const { course } = decorated;
  const startSec = Math.max(1, course.startSection);
  const endSec = Math.max(startSec, course.endSection);
  const isMultiSection = endSec > startSec;
  const courseRangeLabel = formatRangeSectionLabel(startSec, endSec);

  const perSectionSegments: CourseTimeSegment[] = [];
  let allSectionsValid = true;

  for (let sec = startSec; sec <= endSec; sec += 1) {
    const slot = periodTimeMap.get(sec);
    if (!slot) {
      allSectionsValid = false;
      break;
    }
    const startMin = parseHhmmToMinutes(slot.startTime);
    const endMin = parseHhmmToMinutes(slot.endTime);
    if (startMin === null || endMin === null || endMin <= startMin) {
      allSectionsValid = false;
      break;
    }
    const startMs = buildLocalTimeMs(dayDate, startMin);
    const endMs = buildLocalTimeMs(dayDate, endMin);
    perSectionSegments.push({
      course,
      decorated,
      section: sec,
      startMs,
      endMs,
      startTimeText: slot.startTime,
      endTimeText: slot.endTime,
      timeRangeLabel: `${slot.startTime} - ${slot.endTime}`,
      compactSectionLabel: `第 ${sec} 节`,
      fullSectionLabel: isMultiSection
        ? `第 ${sec} 节 · 共 ${startSec}-${endSec} 节`
        : `第 ${sec} 节`,
    });
  }

  if (allSectionsValid && perSectionSegments.length > 0) {
    return perSectionSegments;
  }

  // 降级：仅首尾节次具备起止时间时按整门课处理
  const startSlot = periodTimeMap.get(startSec);
  const endSlot = periodTimeMap.get(endSec);
  const rangeLabel = formatSectionTimeRange(startSec, endSec, periodTimeMap);
  if (startSlot && endSlot && rangeLabel) {
    const startMin = parseHhmmToMinutes(startSlot.startTime);
    const endMin = parseHhmmToMinutes(endSlot.endTime);
    if (startMin !== null && endMin !== null && endMin > startMin) {
      return [
        {
          course,
          decorated,
          section: null,
          startMs: buildLocalTimeMs(dayDate, startMin),
          endMs: buildLocalTimeMs(dayDate, endMin),
          startTimeText: startSlot.startTime,
          endTimeText: endSlot.endTime,
          timeRangeLabel: rangeLabel,
          compactSectionLabel: courseRangeLabel,
          fullSectionLabel: courseRangeLabel,
        },
      ];
    }
  }

  return [];
}

/**
 * 基于真实今日生效课程列表、作息时间表与当前时间戳，计算实时上课进度或距下节课倒计时。
 */
export function computeScheduleLiveStatus(params: {
  todayCourses: DecoratedCourse[];
  periodTimeMap: Map<number, PeriodTimeSlot>;
  todayDate: Date;
  nowMs: number;
}): ScheduleLiveStatusResult {
  const { todayCourses, periodTimeMap, todayDate, nowMs } = params;
  const coursePhaseMap = new Map<string, CourseLivePhase>();

  // 仅纳入本周生效课程参与实时上下课判定
  const activeTodayCourses = todayCourses.filter((entry) => entry.isCurrentWeek);
  if (activeTodayCourses.length === 0) {
    return {
      state: { kind: "no_schedule" },
      coursePhaseMap,
      needsSecondTick: false,
    };
  }

  const allSegments: CourseTimeSegment[] = [];
  const courseMaxEndMs = new Map<string, number>();

  for (const entry of activeTodayCourses) {
    const segs = resolveCourseTimeSegments(entry, periodTimeMap, todayDate);
    for (const seg of segs) {
      allSegments.push(seg);
      const prevEnd = courseMaxEndMs.get(entry.course.id) ?? 0;
      if (seg.endMs > prevEnd) {
        courseMaxEndMs.set(entry.course.id, seg.endMs);
      }
    }
  }

  if (allSegments.length === 0) {
    return {
      state: {
        kind: "missing_period_times",
        todayCourseCount: activeTodayCourses.length,
      },
      coursePhaseMap,
      needsSecondTick: false,
    };
  }

  allSegments.sort((a, b) => {
    if (a.startMs !== b.startMs) return a.startMs - b.startMs;
    if (a.endMs !== b.endMs) return a.endMs - b.endMs;
    return a.course.name.localeCompare(b.course.name, "zh-CN");
  });

  // 初始化基础阶段（past / upcoming）
  for (const [courseId, maxEnd] of courseMaxEndMs.entries()) {
    coursePhaseMap.set(courseId, maxEnd <= nowMs ? "past" : "upcoming");
  }

  // 1. 判定是否正在上课（startMs <= nowMs < endMs）
  const activeSegments = allSegments.filter(
    (seg) => seg.startMs <= nowMs && nowMs < seg.endMs
  );
  if (activeSegments.length > 0) {
    for (const seg of activeSegments) {
      coursePhaseMap.set(seg.course.id, "in_class");
    }
    const primary = activeSegments[0];
    const totalMs = Math.max(1, primary.endMs - primary.startMs);
    const elapsedMs = Math.max(0, Math.min(totalMs, nowMs - primary.startMs));
    const remainingMs = Math.max(0, primary.endMs - nowMs);
    const rawPercent = (elapsedMs / totalMs) * 100;
    const progressPercent = Math.max(0, Math.min(100, Math.round(rawPercent)));
    const progressWidthPercent = Math.max(
      0,
      Math.min(100, Math.round(rawPercent * 100) / 100)
    );

    const uniqueConcurrentIds = new Set(
      activeSegments.map((seg) => seg.course.id)
    );

    return {
      state: {
        kind: "in_class",
        course: primary.course,
        decorated: primary.decorated,
        concurrentCount: uniqueConcurrentIds.size,
        activeSection: primary.section,
        startMs: primary.startMs,
        endMs: primary.endMs,
        remainingMs,
        progressPercent,
        progressWidthPercent,
        timeRangeLabel: primary.timeRangeLabel,
        compactSectionLabel: primary.compactSectionLabel,
        fullSectionLabel: primary.fullSectionLabel,
      },
      coursePhaseMap,
      needsSecondTick: remainingMs <= 60_000,
    };
  }

  // 2. 判定是否处于首节课前或课间休息（存在尚未开始的片段）
  const nextSegment = allSegments.find((seg) => seg.startMs > nowMs);
  if (nextSegment) {
    coursePhaseMap.set(nextSegment.course.id, "next");
    const finishedSegments = allSegments.filter((seg) => seg.endMs <= nowMs);
    const isIntermission = finishedSegments.length > 0;
    const maxFinishedEndMs = isIntermission
      ? finishedSegments.reduce((max, seg) => Math.max(max, seg.endMs), -Infinity)
      : null;
    const isSameCourseBreak =
      maxFinishedEndMs !== null &&
      finishedSegments.some(
        (seg) =>
          seg.endMs === maxFinishedEndMs &&
          seg.course.id === nextSegment.course.id
      );
    const remainingMs = Math.max(0, nextSegment.startMs - nowMs);

    return {
      state: {
        kind: "between_classes",
        nextCourse: nextSegment.course,
        decorated: nextSegment.decorated,
        isIntermission,
        isSameCourseBreak,
        nextSection: nextSegment.section,
        startsAtMs: nextSegment.startMs,
        remainingMs,
        startTimeLabel: nextSegment.startTimeText,
        compactSectionLabel: nextSegment.compactSectionLabel,
        fullSectionLabel: nextSegment.fullSectionLabel,
      },
      coursePhaseMap,
      needsSecondTick: remainingMs <= 60_000,
    };
  }

  // 3. 今日课程已全部结束
  return {
    state: { kind: "finished_today" },
    coursePhaseMap,
    needsSecondTick: false,
  };
}

/**
 * 格式化上下课实时倒计时（克制无焦虑，配合 .tabular 等宽数字）：
 * - >= 1 小时：「X 小时 Y 分」/「X 小时」
 * - 1 分钟 ~ 59 分钟：「X 分钟」（不每秒跳动）
 * - < 1 分钟：「X 秒」
 */
export function formatLiveDuration(remainingMs: number): string {
  const totalSeconds = Math.max(1, Math.ceil(remainingMs / 1000));
  if (totalSeconds < 60) {
    return `${totalSeconds} 秒`;
  }
  const totalMinutes = Math.ceil(totalSeconds / 60);
  if (totalMinutes >= 60) {
    const hours = Math.floor(totalMinutes / 60);
    const mins = totalMinutes % 60;
    return mins > 0 ? `${hours} 小时 ${mins} 分` : `${hours} 小时`;
  }
  return `${totalMinutes} 分钟`;
}

export type WeekTimelineRow =
  | { kind: "section"; section: number }
  | { kind: "break"; id: "lunch" | "dinner" };

export interface WeekCurrentTimePosition {
  /** 直接用于 CSS `top` 的表达式，自动响应桌面动态行高与移动端紧凑行高 */
  topCss: string;
  /** 当前所处或紧邻的下一节次，供自动滚动定位参考 */
  focusSection: number;
}

function roundRatio(value: number): number {
  return Math.round(value * 10_000) / 10_000;
}

function formatWeekTopCss(sectionUnits: number, breakUnits: number): string {
  const s = roundRatio(sectionUnits);
  const b = roundRatio(breakUnits);
  if (s <= 0 && b <= 0) return "0px";
  if (b <= 0) return `calc(${s} * var(--section-row-height))`;
  if (s <= 0) return `calc(${b} * var(--week-break-height))`;
  return `calc(${s} * var(--section-row-height) + ${b} * var(--week-break-height))`;
}

/**
 * 根据周视图行结构（含午休/晚休分隔行）与作息时间表，按分段线性比例计算当前时间线的纵向位置。
 * - 仅在首节开始至末节结束的在校上课时段返回位置，时段外返回 null；
 * - 落在节次内按本节进度插值，落在午休/晚休内按分隔行进度插值，落在普通小课间则停靠在相邻两节分界线。
 */
export function computeWeekCurrentTimePosition(params: {
  rows: readonly WeekTimelineRow[];
  periodTimeMap: Map<number, PeriodTimeSlot>;
  nowMs: number;
}): WeekCurrentTimePosition | null {
  const { rows, periodTimeMap, nowMs } = params;
  if (rows.length === 0 || periodTimeMap.size === 0) return null;

  const nowDate = new Date(nowMs);
  const nowMinutes =
    nowDate.getHours() * 60 + nowDate.getMinutes() + nowDate.getSeconds() / 60;

  interface TimedSectionEntry {
    rowIndex: number;
    section: number;
    startMin: number;
    endMin: number;
    precedingSections: number;
    precedingBreaks: number;
  }

  interface BreakRowOffset {
    precedingSections: number;
    precedingBreaks: number;
  }

  const timedSections: TimedSectionEntry[] = [];
  const breakOffsets = new Map<number, BreakRowOffset>();

  let sectionCount = 0;
  let breakCount = 0;

  for (let rowIndex = 0; rowIndex < rows.length; rowIndex += 1) {
    const row = rows[rowIndex];
    if (row.kind === "break") {
      breakOffsets.set(rowIndex, {
        precedingSections: sectionCount,
        precedingBreaks: breakCount,
      });
      breakCount += 1;
      continue;
    }

    const slot = periodTimeMap.get(row.section);
    if (slot) {
      const startMin = parseHhmmToMinutes(slot.startTime);
      const endMin = parseHhmmToMinutes(slot.endTime);
      if (startMin !== null && endMin !== null && endMin > startMin) {
        timedSections.push({
          rowIndex,
          section: row.section,
          startMin,
          endMin,
          precedingSections: sectionCount,
          precedingBreaks: breakCount,
        });
      }
    }
    sectionCount += 1;
  }

  if (timedSections.length === 0) return null;

  const first = timedSections[0];
  const last = timedSections[timedSections.length - 1];
  if (nowMinutes < first.startMin || nowMinutes > last.endMin) {
    return null;
  }

  for (let i = 0; i < timedSections.length; i += 1) {
    const cur = timedSections[i];
    if (nowMinutes >= cur.startMin && nowMinutes <= cur.endMin) {
      const fraction = (nowMinutes - cur.startMin) / (cur.endMin - cur.startMin);
      return {
        topCss: formatWeekTopCss(
          cur.precedingSections + fraction,
          cur.precedingBreaks
        ),
        focusSection: cur.section,
      };
    }

    const next = timedSections[i + 1];
    if (next && nowMinutes > cur.endMin && nowMinutes < next.startMin) {
      let breakOffset: BreakRowOffset | undefined;
      for (let idx = cur.rowIndex + 1; idx < next.rowIndex; idx += 1) {
        const candidate = breakOffsets.get(idx);
        if (candidate) {
          breakOffset = candidate;
          break;
        }
      }

      if (breakOffset) {
        const fraction =
          (nowMinutes - cur.endMin) / (next.startMin - cur.endMin);
        return {
          topCss: formatWeekTopCss(
            breakOffset.precedingSections,
            breakOffset.precedingBreaks + fraction
          ),
          focusSection: next.section,
        };
      }

      return {
        topCss: formatWeekTopCss(next.precedingSections, next.precedingBreaks),
        focusSection: next.section,
      };
    }
  }

  return null;
}
