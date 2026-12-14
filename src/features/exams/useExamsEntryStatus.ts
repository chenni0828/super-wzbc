import { useEffect, useMemo, useState } from "react";
import type { EntryStatus } from "../../shared/entryStatus";
import {
  readMemorySnapshot,
  writeMemorySnapshot,
} from "../../shared/snapshotCache";
import { listExams } from "./api";
import type { ExamsListResponse } from "./types";

export const EXAMS_LIST_CACHE_KEY = "exams.list.default";

let inflightRefreshKey: number | null = null;
let inflightRequest: Promise<ExamsListResponse | null> | null = null;

/**
 * 共享考试列表 in-flight 请求，避免同页多个入口/卡片重复发起 IPC。
 */
export function fetchSharedExamsList(
  refreshKey: number
): Promise<ExamsListResponse | null> {
  if (inflightRequest && inflightRefreshKey === refreshKey) {
    return inflightRequest;
  }

  inflightRefreshKey = refreshKey;
  const req = listExams({})
    .then((res) => {
      if (!res.ok || !res.data) return null;
      writeMemorySnapshot(EXAMS_LIST_CACHE_KEY, res.data, refreshKey);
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
    void fetchSharedExamsList(refreshKey).then((res) => {
      if (!active || !res) return;
      setData(res);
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
