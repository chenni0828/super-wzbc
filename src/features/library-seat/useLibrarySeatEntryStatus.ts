import { useLiveClock } from "../../shared/useLiveClock";
import { useMemo } from "react";
import type { EntryStatus } from "../../shared/entryStatus";
import { useSeatSnapshot } from "./seatSnapshot";
import {
  computeShanghaiServiceWindow,
  evaluateAttendanceGuard,
} from "./seatViewUtils";

export function useLibrarySeatEntryStatus(refreshKey = 0): EntryStatus | null {
  const now = useLiveClock();
  const snapshot = useSeatSnapshot(refreshKey);

  return useMemo<EntryStatus | null>(() => {
    if (!snapshot) return null;
    const { mySeat } = snapshot;
    if (!mySeat.hasSeat) {
      return { text: mySeat.lastSyncedAt ? "当前未预约" : "等待同步" };
    }
    const openWindow = computeShanghaiServiceWindow(now);
    const guard = evaluateAttendanceGuard(mySeat, openWindow, now);
    if (guard.stale) return { text: "考勤待同步" };
    const place = mySeat.zone ?? mySeat.seatLabel ?? "固定座位";
    if (guard.isAbsenceUrgent) {
      return {
        text: `缺勤余 ${mySeat.remainingAbsenceQuota ?? 0} 天 · ${place}`,
        tone: "critical",
      };
    }
    if (guard.needsCheckInNow) {
      return { text: `待签到 · ${place}` };
    }
    return { text: `已约 · ${place}` };
  }, [snapshot, now]);
}
