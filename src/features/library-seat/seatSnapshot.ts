import { requestSnapshot, useSharedSnapshot } from "../../shared/snapshotCache";
import { getLibrarySeatSnapshot, refreshMyLibrarySeat } from "./api";
import type { LibrarySeatSnapshot } from "./types";

export const LIBRARY_SEAT_SNAPSHOT_CACHE_KEY = "librarySeat.snapshot";

function readSeat(refreshKey: number) {
  return requestSnapshot<LibrarySeatSnapshot>(
    LIBRARY_SEAT_SNAPSHOT_CACHE_KEY, refreshKey, getLibrarySeatSnapshot
  );
}

export function useSeatSnapshot(refreshKey: number, enabled = true, revalidate = false) {
  return useSharedSnapshot(LIBRARY_SEAT_SNAPSHOT_CACHE_KEY, refreshKey, readSeat, enabled, revalidate);
}

export function refreshSeat(refreshKey: number) {
  return requestSnapshot<LibrarySeatSnapshot>(
    LIBRARY_SEAT_SNAPSHOT_CACHE_KEY, refreshKey, refreshMyLibrarySeat, true
  );
}
