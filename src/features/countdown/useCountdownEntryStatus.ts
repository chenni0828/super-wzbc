import { useMemo } from "react";
import type { EntryStatus } from "../../shared/entryStatus";
import {
  invalidateMemorySnapshot,
  requestSnapshot,
  useSharedSnapshot,
} from "../../shared/snapshotCache";
import { useLiveClock } from "../../shared/useLiveClock";
import { getCountdownOverview, listCountdowns } from "./api";
import { resolveCountdownMetrics } from "./dateUtils";
import type { CountdownItem, CountdownOverviewSummary } from "./types";

export const COUNTDOWN_LIST_CACHE_KEY = "countdown.list";
export const COUNTDOWN_OVERVIEW_CACHE_KEY = "countdown.overview";

/** 写操作后同步失效列表与概览缓存，确保功能箱入口与首页指标卡即时刷新。 */
export function invalidateCountdownSnapshots(): void {
  invalidateMemorySnapshot(COUNTDOWN_LIST_CACHE_KEY);
  invalidateMemorySnapshot(COUNTDOWN_OVERVIEW_CACHE_KEY);
}

export function fetchSharedCountdownList(
  refreshKey: number
): Promise<CountdownItem[] | null> {
  return requestSnapshot<CountdownItem[]>(
    COUNTDOWN_LIST_CACHE_KEY,
    refreshKey,
    () => listCountdowns()
  );
}

export function fetchSharedCountdownOverview(
  refreshKey: number
): Promise<CountdownOverviewSummary | null> {
  return requestSnapshot<CountdownOverviewSummary>(
    COUNTDOWN_OVERVIEW_CACHE_KEY,
    refreshKey,
    () => getCountdownOverview()
  );
}

export function useCountdownEntryStatus(refreshKey = 0): EntryStatus | null {
  const data = useSharedSnapshot(
    COUNTDOWN_OVERVIEW_CACHE_KEY,
    refreshKey,
    fetchSharedCountdownOverview
  );
  const nowMs = useLiveClock({
    intervalMs: "midnight",
    enabled: Boolean(data && data.totalCount > 0),
  });

  return useMemo<EntryStatus | null>(() => {
    if (!data) return null;
    if (data.totalCount === 0 || !data.featuredItem) {
      return { text: "未添加" };
    }
    const metrics = resolveCountdownMetrics(data.featuredItem, nowMs);
    if (metrics.phase === "today") {
      return { text: `今日 · ${data.featuredItem.title}` };
    }
    return { text: `${data.featuredItem.title} · ${metrics.badgeText}` };
  }, [data, nowMs]);
}
