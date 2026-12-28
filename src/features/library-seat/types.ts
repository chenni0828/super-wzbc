export type SeatStatus =
  | "unavailable"
  | "available"
  | "occupied"
  | "mine"
  | "unknown";

export interface MySeatSnapshot {
  hasSeat: boolean;
  zone: string | null;
  subarea: string | null;
  seatNumber: string | null;
  seatLabel: string | null;
  seatId: string | null;
  startTime: string | null;
  daysSinceStart: number | null;
  totalAttendanceDays: number | null;
  absenceDays: number | null;
  remainingAbsenceQuota: number | null;
  attendanceTargetDays: number;
  cycleTotalDays: number;
  checkInTime: string | null;
  checkedInToday: boolean;
  lastSyncedAt: string | null;
}

export interface SeatItem {
  seatId: string;
  building: string;
  zone: string;
  subarea: string;
  desk: string;
  seatNumber: string;
  status: SeatStatus;
}

export interface SeatDeskGroup {
  desk: string;
  seats: SeatItem[];
  availableCount: number;
  totalCount: number;
}

export interface SeatSubareaGroup {
  subarea: string;
  desks: SeatDeskGroup[];
  availableCount: number;
  totalCount: number;
}

export interface ZoneSeatsSnapshot {
  zone: string;
  building: string;
  subareas: SeatSubareaGroup[];
  availableCount: number;
  totalCount: number;
  fetchedAt: string;
}

export interface ZoneSummary {
  zone: string;
  building: string;
  availableCount: number | null;
  totalCount: number | null;
  fetchedAt: string | null;
}

export interface ServiceWindowStatus {
  isOpen: boolean;
  windowLabel: string;
  currentTimeShanghai: string;
  hint: string;
}

export interface LibrarySeatSnapshot {
  mySeat: MySeatSnapshot;
  zones: ZoneSummary[];
  activeZone: ZoneSeatsSnapshot | null;
  openWindow: ServiceWindowStatus;
  lastSyncedAt: string | null;
  verificationStatus?: "verified" | "pending_recheck" | null;
  verificationHint?: string | null;
}

export interface LibrarySeatSyncProgress {
  phase: "running" | "completed" | "failed";
  completedZones: number;
  totalZones: number;
  currentZone: string | null;
  percent: number;
  message: string;
  latestZone: ZoneSummary | null;
}

export interface SeatActionInput {
  seatId: string;
  zone?: string | null;
}

export interface OpenOfficialPageInput {
  useSsoEntry?: boolean;
}
