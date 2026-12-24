import { useMemo } from "react";
import type { EntryStatus } from "../../shared/entryStatus";
import {
  invalidateMemorySnapshot,
  requestSnapshot,
  useSharedSnapshot,
} from "../../shared/snapshotCache";
import { listExams } from "./api";
import type { ExamsListResponse } from "./types";

export const EXAMS_LIST_CACHE_KEY = "exams.list.default";

export function invalidateDefaultExams() {
  invalidateMemorySnapshot(EXAMS_LIST_CACHE_KEY);
}

export function fetchSharedExamsList(refreshKey: number) {
  return requestSnapshot<ExamsListResponse>(EXAMS_LIST_CACHE_KEY, refreshKey, () => listExams({}));
}

function formatShanghaiMonthDay(iso: string): string | null {
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return null;
  const shifted = new Date(ms + 8 * 60 * 60 * 1000);
  return `${shifted.getUTCMonth() + 1} 月 ${shifted.getUTCDate()} 日`;
}

export function useExamsEntryStatus(refreshKey = 0): EntryStatus | null {
  const data = useSharedSnapshot(EXAMS_LIST_CACHE_KEY, refreshKey, fetchSharedExamsList);

  return useMemo<EntryStatus | null>(() => {
    if (!data) return null;
    if (data.items.length === 0) {
      return { text: data.lastSyncedAt ? "本学期暂无考试" : "等待同步" };
    }
    const nowMs = Date.now();
    const sorted = [...data.items].sort((a, b) => {
      const aMs = a.startsAt ? Date.parse(a.startsAt) : Number.POSITIVE_INFINITY;
      const bMs = b.startsAt ? Date.parse(b.startsAt) : Number.POSITIVE_INFINITY;
      return aMs - bMs;
    });
    const upcoming = sorted.find(
      (item) =>
        Boolean(item.startsAt && item.endsAt) &&
        Date.parse(item.endsAt as string) > nowMs
    );
    if (upcoming && upcoming.startsAt) {
      const md = formatShanghaiMonthDay(upcoming.startsAt);
      if (md) {
        return { text: `${md}起 · 共 ${data.items.length} 场` };
      }
    }
    const pendingCount = data.items.filter(
      (item) => !item.startsAt || !item.endsAt
    ).length;
    if (pendingCount > 0) {
      return { text: `时间待公布 · 共 ${data.items.length} 场` };
    }
    return { text: `已全部结束 · 共 ${data.items.length} 场` };
  }, [data]);
}
