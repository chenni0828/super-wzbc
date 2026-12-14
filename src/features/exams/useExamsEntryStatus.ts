import { useEffect, useMemo, useState } from "react";
import type { EntryStatus } from "../../shared/entryStatus";
import {
  readMemorySnapshot,
  writeMemorySnapshot,
} from "../../shared/snapshotCache";
import { listExams } from "./api";
import type { ExamsListResponse } from "./types";

export const EXAMS_LIST_CACHE_KEY = "exams.list.default";

function formatShanghaiMonthDay(iso: string): string | null {
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return null;
  const shifted = new Date(ms + 8 * 60 * 60 * 1000);
  return `${shifted.getUTCMonth() + 1} 月 ${shifted.getUTCDate()} 日`;
}

export function useExamsEntryStatus(refreshKey = 0): EntryStatus | null {
  const [data, setData] = useState<ExamsListResponse | null>(() =>
    readMemorySnapshot<ExamsListResponse>(EXAMS_LIST_CACHE_KEY, refreshKey)
  );

  useEffect(() => {
    const cached = readMemorySnapshot<ExamsListResponse>(
      EXAMS_LIST_CACHE_KEY,
      refreshKey
    );
    if (cached) {
      setData(cached);
      return;
    }

    let active = true;
    void listExams({}).then((res) => {
      if (!active || !res.ok || !res.data) return;
      writeMemorySnapshot(EXAMS_LIST_CACHE_KEY, res.data, refreshKey);
      setData(res.data);
    });
    return () => {
      active = false;
    };
  }, [refreshKey]);

  return useMemo<EntryStatus | null>(() => {
    if (!data) return null;
    if (data.items.length === 0) {
      return { text: data.lastSyncedAt ? "本学期暂无考试" : "等待同步" };
    }
    const nowMs = Date.now();
    const sorted = [...data.items].sort(
      (a, b) => Date.parse(a.startsAt) - Date.parse(b.startsAt)
    );
    const upcoming = sorted.find((item) => Date.parse(item.endsAt) > nowMs);
    if (!upcoming) {
      return { text: `已全部结束 · 共 ${data.items.length} 场` };
    }
    const md = formatShanghaiMonthDay(upcoming.startsAt);
    if (md) {
      return { text: `${md}起 · 共 ${data.items.length} 场` };
    }
    return { text: `共 ${data.items.length} 场` };
  }, [data]);
}
