import { useEffect, useMemo, useState } from "react";
import type { EntryStatus } from "../../shared/entryStatus";
import {
  readMemorySnapshot,
  writeMemorySnapshot,
} from "../../shared/snapshotCache";
import { getTasksSummary } from "./api";
import {
  TASKS_SNAPSHOT_CACHE_KEY,
  TASKS_SUMMARY_CACHE_KEY,
  countTaskViewStatuses,
  normalizeTasksSnapshot,
} from "./taskViewUtils";
import type { TasksListResponse, TasksSummary } from "./types";

export function useTasksEntryStatus(refreshKey = 0): EntryStatus | null {
  const cachedList = readMemorySnapshot<TasksListResponse>(
    TASKS_SNAPSHOT_CACHE_KEY,
    refreshKey
  );
  const [summary, setSummary] = useState<TasksSummary | null>(() =>
    readMemorySnapshot<TasksSummary>(TASKS_SUMMARY_CACHE_KEY, refreshKey)
  );

  useEffect(() => {
    if (
      readMemorySnapshot<TasksListResponse>(
        TASKS_SNAPSHOT_CACHE_KEY,
        refreshKey
      )
    ) {
      return;
    }
    const cachedSummary = readMemorySnapshot<TasksSummary>(
      TASKS_SUMMARY_CACHE_KEY,
      refreshKey
    );
    if (cachedSummary) {
      setSummary(cachedSummary);
      return;
    }

    let active = true;
    void getTasksSummary().then((res) => {
      if (!active || !res.ok) return;
      if (res.data) {
        writeMemorySnapshot(TASKS_SUMMARY_CACHE_KEY, res.data, refreshKey);
      }
      setSummary(res.data);
    });
    return () => {
      active = false;
    };
  }, [refreshKey]);

  return useMemo<EntryStatus | null>(() => {
    if (cachedList) {
      const normalized = normalizeTasksSnapshot(cachedList);
      if (normalized.lastSyncedAt === null && normalized.syncScope === null) {
        return { text: "等待同步" };
      }
      const counts = countTaskViewStatuses(normalized.items, Date.now());
      const total = counts.pending + counts.overdue;
      if (total === 0) {
        return { text: "当前无待办" };
      }
      if (counts.overdue > 0) {
        return {
          text: `${total} 项待办 · ${counts.overdue} 项逾期`,
          tone: "critical",
        };
      }
      return { text: `${counts.pending} 项待办` };
    }

    if (!summary) return null;
    if (summary.pendingCount == null && summary.overdueCount == null) {
      return { text: "等待同步" };
    }
    const pending = summary.pendingCount ?? 0;
    const overdue = summary.overdueCount ?? 0;
    const total = pending + overdue;
    if (total === 0) {
      return { text: "当前无待办" };
    }
    if (overdue > 0) {
      return {
        text: `${total} 项待办 · ${overdue} 项逾期`,
        tone: "critical",
      };
    }
    return { text: `${pending} 项待办` };
  }, [cachedList, summary]);
}
