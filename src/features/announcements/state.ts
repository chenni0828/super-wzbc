import {
  filterVisiblePublicAnnouncements,
  parseIsoTimestampMs,
  type PublicAnnouncement,
} from "./types";
import type { PersistedScopeState } from "./types";

export const ANNOUNCEMENTS_MAX_TRACKED_IDS = 500;

export function isAnnouncementCacheFresh(
  state: Pick<PersistedScopeState, "fetchedAt" | "expiresAt">,
  nowMs: number
): boolean {
  const fetchedMs = parseIsoTimestampMs(state.fetchedAt);
  const expiresMs = parseIsoTimestampMs(state.expiresAt);
  if (fetchedMs === null || expiresMs === null) return false;
  if (expiresMs <= fetchedMs) return false;
  return nowMs < expiresMs;
}

export function selectVisibleAnnouncements(
  feed: readonly PublicAnnouncement[],
  nowMs: number
): PublicAnnouncement[] {
  return filterVisiblePublicAnnouncements(feed, nowMs);
}

export function countUnreadAnnouncements(
  visibleItems: readonly PublicAnnouncement[],
  read: Readonly<Record<string, string>>
): number {
  let count = 0;
  for (const item of visibleItems) {
    if (!read[item.id]) count += 1;
  }
  return count;
}

export function selectPendingImportantReminders(
  visibleItems: readonly PublicAnnouncement[],
  read: Readonly<Record<string, string>>,
  reminded: Readonly<Record<string, string>>
): PublicAnnouncement[] {
  return visibleItems.filter(
    (item) => item.important && !read[item.id] && !reminded[item.id]
  );
}

/** 返回当前可见公告中最早到期的结束时间戳，用于仅在本地按点隐藏过期公告。 */
export function getNextVisibleExpiryMs(
  visibleItems: readonly PublicAnnouncement[],
  nowMs: number
): number | null {
  let earliest: number | null = null;
  for (const item of visibleItems) {
    if (!item.endsAt) continue;
    const ms = parseIsoTimestampMs(item.endsAt);
    if (ms !== null && ms > nowMs && (earliest === null || ms < earliest)) {
      earliest = ms;
    }
  }
  return earliest;
}

/**
 * 裁剪已读/已提醒集合避免无限膨胀，但绝不删除当前可见公告的状态。
 */
export function pruneTrackedIdMap(
  map: Readonly<Record<string, string>>,
  protectedIds: ReadonlySet<string>,
  maxEntries: number = ANNOUNCEMENTS_MAX_TRACKED_IDS
): Record<string, string> {
  const entries = Object.entries(map).filter(
    ([id, ts]) => typeof id === "string" && id.length > 0 && typeof ts === "string"
  );
  if (entries.length <= maxEntries) {
    return Object.fromEntries(entries);
  }

  const protectedEntries: Array<[string, string]> = [];
  const otherEntries: Array<[string, string]> = [];
  for (const entry of entries) {
    if (protectedIds.has(entry[0])) protectedEntries.push(entry);
    else otherEntries.push(entry);
  }

  const budgetForOthers = Math.max(0, maxEntries - protectedEntries.length);
  otherEntries.sort((a, b) => {
    const aMs = parseIsoTimestampMs(a[1]) ?? 0;
    const bMs = parseIsoTimestampMs(b[1]) ?? 0;
    return bMs - aMs;
  });

  return Object.fromEntries([
    ...protectedEntries,
    ...otherEntries.slice(0, budgetForOthers),
  ]);
}
