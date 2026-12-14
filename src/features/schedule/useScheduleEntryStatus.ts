import { useEffect, useMemo, useState } from "react";
import type { EntryStatus } from "../../shared/entryStatus";
import {
  readMemorySnapshot,
  writeMemorySnapshot,
} from "../../shared/snapshotCache";
import { getScheduleSnapshot } from "./api";
import {
  filterCoursesByWeek,
  formatSectionTimeRange,
  getWeekdayMondayFirst,
  normalizeDate,
  resolveWeekForDate,
  toIsoDate,
} from "./dateUtils";
import { computeScheduleLiveStatus } from "./liveStatusUtils";
import type { PeriodTimeSlot, ScheduleSnapshot } from "./types";

export const SCHEDULE_SNAPSHOT_CACHE_KEY = "schedule.snapshot";

let inflightRefreshKey: number | null = null;
let inflightRequest: Promise<ScheduleSnapshot | null> | null = null;

function fetchSharedScheduleSnapshot(
  refreshKey: number
): Promise<ScheduleSnapshot | null> {
  if (inflightRequest && inflightRefreshKey === refreshKey) {
    return inflightRequest;
  }

  inflightRefreshKey = refreshKey;
  const req = getScheduleSnapshot({
    view: "week",
    anchorDate: toIsoDate(new Date()),
  })
    .then((res) => {
      if (!res.ok || !res.data) return null;
      writeMemorySnapshot(SCHEDULE_SNAPSHOT_CACHE_KEY, res.data, refreshKey);
      return res.data;
    })
    .catch(() => null)
    .finally(() => {
      if (inflightRequest === req) {
        inflightRequest = null;
        inflightRefreshKey = null;
      }
    });

  inflightRequest = req;
  return req;
}

function useScheduleSnapshotForEntry(refreshKey = 0): ScheduleSnapshot | null {
  const [snapshot, setSnapshot] = useState<ScheduleSnapshot | null>(() =>
    readMemorySnapshot<ScheduleSnapshot>(SCHEDULE_SNAPSHOT_CACHE_KEY, refreshKey)
  );

  useEffect(() => {
    const cached = readMemorySnapshot<ScheduleSnapshot>(
      SCHEDULE_SNAPSHOT_CACHE_KEY,
      refreshKey
    );
    if (cached) {
      setSnapshot(cached);
      return;
    }

    let active = true;
    void fetchSharedScheduleSnapshot(refreshKey).then((data) => {
      if (!active || !data) return;
      setSnapshot(data);
    });

    return () => {
      active = false;
    };
  }, [refreshKey]);

  return snapshot;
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
      return { text: "暂无排课" };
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
