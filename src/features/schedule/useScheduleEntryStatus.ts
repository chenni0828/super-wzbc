import { useMemo } from "react";
import type { EntryStatus } from "../../shared/entryStatus";
import {
  requestSnapshot,
  useSharedSnapshot,
} from "../../shared/snapshotCache";
import { getScheduleSnapshot, scheduleOverview } from "./api";
import {
  filterCoursesByWeek,
  formatSectionTimeRange,
  getWeekdayMondayFirst,
  normalizeDate,
  resolveWeekForDate,
  toIsoDate,
} from "./dateUtils";
import { computeScheduleLiveStatus } from "./liveStatusUtils";
import { buildPreviewTermCandidates } from "./termUtils";
import type { PeriodTimeSlot, ScheduleOverview, ScheduleSnapshot } from "./types";

export const SCHEDULE_SNAPSHOT_CACHE_KEY = "schedule.snapshot";
export const SCHEDULE_OVERVIEW_CACHE_KEY = "schedule.overview";

function fetchSharedScheduleSnapshot(refreshKey: number) {
  return requestSnapshot<ScheduleSnapshot>(SCHEDULE_SNAPSHOT_CACHE_KEY, refreshKey, () =>
    getScheduleSnapshot({ view: "week", anchorDate: toIsoDate(new Date()) })
  );
}

function fetchSharedScheduleOverview(refreshKey: number) {
  return requestSnapshot<ScheduleOverview>(SCHEDULE_OVERVIEW_CACHE_KEY, refreshKey, () =>
    scheduleOverview()
  );
}

function useScheduleSnapshotForEntry(refreshKey = 0) {
  return useSharedSnapshot(SCHEDULE_SNAPSHOT_CACHE_KEY, refreshKey, fetchSharedScheduleSnapshot);
}

/**
 * 供首页轻量判断下学期是否已同步且存在课程，用于按需呈现条件直达预览入口。
 */
export function useNextTermPreviewCount(refreshKey = 0): number {
  const overview = useSharedSnapshot(
    SCHEDULE_OVERVIEW_CACHE_KEY,
    refreshKey,
    fetchSharedScheduleOverview
  );

  return useMemo(() => {
    if (!overview) return 0;
    const candidates = buildPreviewTermCandidates(overview);
    const next = candidates.find((item) => item.relation === "next");
    if (!next) return 0;
    return next.courseCount + next.unscheduledCount;
  }, [overview]);
}

/**
 * 功能页顶部学期与周次副标题（≤24 字）。
 */
export function useScheduleHeaderMeta(refreshKey = 0): string {
  const snapshot = useScheduleSnapshotForEntry(refreshKey);

  return useMemo(() => {
    if (!snapshot) return "校园服务与课程管理";
    const today = normalizeDate(new Date());
    const week = resolveWeekForDate(
      today,
      snapshot.semesterStartDate,
      snapshot.currentWeek,
      today,
      snapshot.weekStartDay
    );
    const weekText =
      week != null && week > 0
        ? `第 ${week} 周`
        : week != null && week <= 0
          ? "未开学"
          : null;
    if (snapshot.semesterLabel && weekText) {
      return `${snapshot.semesterLabel} · ${weekText}`;
    }
    return snapshot.semesterLabel ?? weekText ?? "校园服务与课程管理";
  }, [snapshot]);
}

/**
 * 功能页「课程管理」入口实时状态：今日几门 + 下一节/上课中/已结束摘要。
 */
export function useScheduleEntryStatus(
  refreshKey = 0,
  nowMsOverride?: number
): EntryStatus | null {
  const snapshot = useScheduleSnapshotForEntry(refreshKey);

  return useMemo<EntryStatus | null>(() => {
    if (!snapshot) {
      return null;
    }
    if (snapshot.courses.length === 0) {
      return { text: snapshot.status === "failed" ? "同步失败" : snapshot.unscheduledCourses.length ? "仅有实践课" : snapshot.lastSyncedAt ? "暂无排课" : "尚未同步" };
    }

    const nowMs = nowMsOverride ?? Date.now();
    const today = normalizeDate(new Date(nowMs));
    const todayWeek = resolveWeekForDate(
      today,
      snapshot.semesterStartDate,
      snapshot.currentWeek,
      today,
      snapshot.weekStartDay
    );
    const todayWeekday = getWeekdayMondayFirst(today);
    const todayCourses = filterCoursesByWeek(snapshot.courses, todayWeek)
      .filter((course) => course.weekday === todayWeekday)
      .sort((a, b) => a.startSection - b.startSection);

    if (todayCourses.length === 0) {
      return { text: `今日无课 · 共 ${snapshot.courses.length} 门` };
    }

    const periodTimeMap = new Map<number, PeriodTimeSlot>();
    for (const slot of snapshot.periodTimes) {
      periodTimeMap.set(slot.section, slot);
    }

    const live = computeScheduleLiveStatus({
      todayCourses: todayCourses.map((course) => ({
        course,
        isCurrentWeek: true,
      })),
      periodTimeMap,
      todayDate: today,
      nowMs,
    });

    if (live.state.kind === "in_class") {
      return {
        text: `今日 ${todayCourses.length} 门 · 上课中 ${live.state.course.name}`,
      };
    }

    if (live.state.kind === "between_classes") {
      return {
        text: `今日 ${todayCourses.length} 门 · 下一节 ${live.state.startTimeLabel} ${live.state.nextCourse.name}`,
      };
    }

    if (live.state.kind === "finished_today") {
      return {
        text: `今日 ${todayCourses.length} 门 · 已结束`,
      };
    }

    const first = todayCourses[0];
    const startSlot = periodTimeMap.get(first.startSection);
    const timeLead =
      startSlot?.startTime ??
      formatSectionTimeRange(first.startSection, first.endSection, periodTimeMap) ??
      `第${first.startSection}节`;

    return {
      text: `今日 ${todayCourses.length} 门 · ${timeLead} ${first.name}`,
    };
  }, [snapshot, nowMsOverride]);
}

/**
 * 功能页「课表与学期设置」入口摘要。
 */
export function useScheduleSettingsEntryStatus(
  refreshKey = 0
): EntryStatus | null {
  const snapshot = useScheduleSnapshotForEntry(refreshKey);

  return useMemo<EntryStatus | null>(() => {
    if (!snapshot) return null;
    const today = normalizeDate(new Date());
    const week = resolveWeekForDate(
      today,
      snapshot.semesterStartDate,
      snapshot.currentWeek,
      today,
      snapshot.weekStartDay
    );
    if (week != null && week > 0) {
      return { text: `第 ${week} 周 · ${snapshot.maxSections} 节` };
    }
    return { text: `${snapshot.maxSections} 节` };
  }, [snapshot]);
}
