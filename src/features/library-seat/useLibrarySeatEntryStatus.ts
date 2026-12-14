import { useEffect, useMemo, useState } from "react";
import type { EntryStatus } from "../../shared/entryStatus";
import {
  readMemorySnapshot,
  writeMemorySnapshot,
} from "../../shared/snapshotCache";
import { getLibrarySeatSnapshot } from "./api";
import { LIBRARY_SEAT_SNAPSHOT_CACHE_KEY } from "./LibrarySeatMetricCard";
import {
  computeShanghaiServiceWindow,
  evaluateAttendanceGuard,
} from "./seatViewUtils";
import type { LibrarySeatSnapshot } from "./types";

export function useLibrarySeatEntryStatus(refreshKey = 0): EntryStatus | null {
  const [snapshot, setSnapshot] = useState<LibrarySeatSnapshot | null>(() =>
    readMemorySnapshot<LibrarySeatSnapshot>(
      LIBRARY_SEAT_SNAPSHOT_CACHE_KEY,
      refreshKey
    )
  );

  useEffect(() => {
    const cached = readMemorySnapshot<LibrarySeatSnapshot>(
      LIBRARY_SEAT_SNAPSHOT_CACHE_KEY,
      refreshKey
    );
    if (cached) {
      setSnapshot(cached);
      return;
    }

    let active = true;
    void getLibrarySeatSnapshot().then((res) => {
      if (!active || !res.ok || !res.data) return;
      writeMemorySnapshot(LIBRARY_SEAT_SNAPSHOT_CACHE_KEY, res.data, refreshKey);
      setSnapshot(res.data);
    });
    return () => {
      active = false;
    };
  }, [refreshKey]);

  return useMemo<EntryStatus | null>(() => {
    if (!snapshot) return null;
    const { mySeat } = snapshot;
    if (!mySeat.hasSeat) {
      return { text: mySeat.lastSyncedAt ? "当前未预约" : "等待同步" };
    }
    const openWindow = computeShanghaiServiceWindow(Date.now());
    const guard = evaluateAttendanceGuard(mySeat, openWindow);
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
  }, [snapshot]);
}
