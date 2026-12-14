import { listen } from "@tauri-apps/api/event";
import type { ApiResponse } from "../../platform/contracts";
import { invokeBackend, isTauriRuntime } from "../../platform/tauriBridge";
import type {
  AutoAssistStartInput,
  AutoAssistStatus,
  LibrarySeatSnapshot,
  LibrarySeatSyncProgress,
  OpenOfficialPageInput,
  SeatActionInput,
} from "./types";

export const LIBRARY_SEAT_AUTO_STATUS_EVENT = "library-seat://auto-status";
export const LIBRARY_SEAT_SYNC_PROGRESS_EVENT = "library-seat://sync-progress";

export const VALID_LIBRARY_ZONE_CATALOG: readonly {
  zone: string;
  building: string;
}[] = [
  { zone: "图书馆4楼", building: "图书馆" },
  { zone: "图书馆3楼", building: "图书馆" },
  { zone: "博闻楼4楼", building: "博闻楼" },
  { zone: "博闻楼3楼", building: "博闻楼" },
  { zone: "经世楼211", building: "经世楼" },
  { zone: "经世楼212", building: "经世楼" },
];

export function createEmptyLibrarySeatSnapshot(): LibrarySeatSnapshot {
  return {
    mySeat: {
      hasSeat: false,
      zone: null,
      subarea: null,
      seatNumber: null,
      seatLabel: null,
      seatId: null,
      startTime: null,
      daysSinceStart: null,
      totalAttendanceDays: null,
      absenceDays: null,
      remainingAbsenceQuota: null,
      attendanceTargetDays: 22,
      cycleTotalDays: 30,
      checkInTime: null,
      checkedInToday: false,
      lastSyncedAt: null,
    },
    zones: VALID_LIBRARY_ZONE_CATALOG.map((item) => ({
      zone: item.zone,
      building: item.building,
      availableCount: null,
      totalCount: null,
      fetchedAt: null,
    })),
    activeZone: null,
    openWindow: {
      isOpen: true,
      windowLabel: "07:00 ~ 21:00",
      currentTimeShanghai: "--:--",
      hint: "每日 07:00 ~ 21:00 开放预约与现场扫码考勤",
    },
    lastSyncedAt: null,
  };
}

export function createIdleAutoAssistStatus(): AutoAssistStatus {
  return {
    running: false,
    phase: "idle",
    watchAllZones: false,
    targetZone: null,
    pollIntervalSecs: 10,
    scheduledAtIso: null,
    serverOffsetMs: null,
    serverOffsetRttMs: null,
    pollCount: 0,
    lastZoneAvailableCount: null,
    lastCheckedAt: null,
    lastSessionVerifiedAt: null,
    candidates: [],
    summary: "空位提醒未启动",
    logs: [],
  };
}

export function getLibrarySeatSnapshot(
  zone?: string | null
): Promise<ApiResponse<LibrarySeatSnapshot>> {
  return invokeBackend<LibrarySeatSnapshot>(
    "library_seat_get_snapshot",
    zone ? { zone } : undefined,
    () => ({
      ok: true,
      code: "EMPTY",
      message: "当前为纯浏览器预览环境，暂无本地图书馆座位缓存",
      data: createEmptyLibrarySeatSnapshot(),
    })
  );
}

export function refreshMyLibrarySeat(): Promise<
  ApiResponse<LibrarySeatSnapshot>
> {
  return invokeBackend<LibrarySeatSnapshot>(
    "library_seat_refresh_my_seat",
    undefined,
    () => ({
      ok: false,
      code: "NOT_IMPLEMENTED",
      message: "纯浏览器预览环境暂不支持同步远端图书馆座位状态",
      data: null,
    })
  );
}

export function refreshLibrarySeatZone(
  zone: string
): Promise<ApiResponse<LibrarySeatSnapshot>> {
  return invokeBackend<LibrarySeatSnapshot>(
    "library_seat_refresh_zone",
    { input: { zone } },
    () => ({
      ok: false,
      code: "NOT_IMPLEMENTED",
      message: "纯浏览器预览环境暂不支持拉取区域座位图",
      data: null,
    })
  );
}

export function refreshAllLibrarySeatZones(
  zone?: string | null
): Promise<ApiResponse<LibrarySeatSnapshot>> {
  return invokeBackend<LibrarySeatSnapshot>(
    "library_seat_refresh_all_zones",
    zone ? { zone } : undefined,
    () => ({
      ok: false,
      code: "NOT_IMPLEMENTED",
      message: "纯浏览器预览环境暂不支持批量刷新全部区域余座",
      data: null,
    })
  );
}

export function reserveLibrarySeat(
  input: SeatActionInput
): Promise<ApiResponse<LibrarySeatSnapshot>> {
  return invokeBackend<LibrarySeatSnapshot>(
    "library_seat_reserve",
    { input },
    () => ({
      ok: false,
      code: "NOT_IMPLEMENTED",
      message: "纯浏览器预览环境暂不支持提交座位预约",
      data: null,
    })
  );
}

export function cancelLibrarySeat(
  input: SeatActionInput
): Promise<ApiResponse<LibrarySeatSnapshot>> {
  return invokeBackend<LibrarySeatSnapshot>(
    "library_seat_cancel",
    { input },
    () => ({
      ok: false,
      code: "NOT_IMPLEMENTED",
      message: "纯浏览器预览环境暂不支持取消座位预约",
      data: null,
    })
  );
}

export function getAutoAssistStatus(): Promise<ApiResponse<AutoAssistStatus>> {
  return invokeBackend<AutoAssistStatus>(
    "library_seat_auto_get_status",
    undefined,
    () => ({
      ok: true,
      code: "OK",
      message: "空位提醒未启动",
      data: createIdleAutoAssistStatus(),
    })
  );
}

export function startAutoAssist(
  input: AutoAssistStartInput
): Promise<ApiResponse<AutoAssistStatus>> {
  return invokeBackend<AutoAssistStatus>(
    "library_seat_auto_start",
    { input },
    () => ({
      ok: false,
      code: "NOT_IMPLEMENTED",
      message: "纯浏览器预览环境暂不支持开启空位提醒",
      data: null,
    })
  );
}

export function stopAutoAssist(): Promise<ApiResponse<AutoAssistStatus>> {
  return invokeBackend<AutoAssistStatus>(
    "library_seat_auto_stop",
    undefined,
    () => ({
      ok: true,
      code: "OK",
      message: "空位提醒已停止",
      data: createIdleAutoAssistStatus(),
    })
  );
}

export function openLibrarySeatOfficialPage(
  input?: OpenOfficialPageInput
): Promise<ApiResponse<null>> {
  return invokeBackend<null>(
    "library_seat_open_official_page",
    input ? { input } : undefined,
    () => ({
      ok: false,
      code: "NOT_IMPLEMENTED",
      message: "纯浏览器预览环境暂不支持应用内打开官方座位预约页",
      data: null,
    })
  );
}

export async function subscribeAutoAssistStatus(
  handler: (payload: AutoAssistStatus) => void
): Promise<() => void> {
  if (!isTauriRuntime()) {
    return () => {};
  }

  try {
    return await listen<AutoAssistStatus>(
      LIBRARY_SEAT_AUTO_STATUS_EVENT,
      (event) => {
        handler(event.payload);
      }
    );
  } catch {
    return () => {};
  }
}

export async function subscribeLibrarySeatSyncProgress(
  handler: (payload: LibrarySeatSyncProgress) => void
): Promise<() => void> {
  if (!isTauriRuntime()) {
    return () => {};
  }

  try {
    return await listen<LibrarySeatSyncProgress>(
      LIBRARY_SEAT_SYNC_PROGRESS_EVENT,
      (event) => {
        handler(event.payload);
      }
    );
  } catch {
    return () => {};
  }
}
