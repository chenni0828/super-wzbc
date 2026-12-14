import { useEffect, useState } from "react";
import { Armchair, ChevronRight } from "lucide-react";
import {
  readMemorySnapshot,
  writeMemorySnapshot,
} from "../../shared/snapshotCache";
import { useLiveClock } from "../../shared/useLiveClock";
import { getLibrarySeatSnapshot } from "./api";
import {
  computeShanghaiServiceWindow,
  evaluateAttendanceGuard,
} from "./seatViewUtils";
import type { LibrarySeatSnapshot } from "./types";
import "./librarySeat.css";

export const LIBRARY_SEAT_SNAPSHOT_CACHE_KEY = "librarySeat.snapshot";

export interface LibrarySeatCardStatusReport {
  urgent: { title: string; detail: string } | null;
  lastSyncedAt: string | null;
}

interface LibrarySeatMetricCardProps {
  refreshKey?: number;
  onOpenDetail: () => void;
  /** 可选外部注入快照，便于确定性冒烟测试 */
  snapshotOverride?: LibrarySeatSnapshot | null;
  /** 可选向首页上报守座告警与同步时间，避免首页重复请求 */
  onStatusChange?: (report: LibrarySeatCardStatusReport) => void;
}

/**
 * 首页「固定专座守座卡」：
 * - 仅当用户当前持有固定座位（`mySeat.hasSeat === true`）时展示，无座时不占用首页空间；
 * - 突出「今日是否已现场扫码签到」「缺勤容错余量」「22 天达标进度」，解决“抢到后守不住”的日常痛点。
 */
export function LibrarySeatMetricCard({
  refreshKey = 0,
  onOpenDetail,
  snapshotOverride,
  onStatusChange,
}: LibrarySeatMetricCardProps) {
  const [fetched, setFetched] = useState<LibrarySeatSnapshot | null>(() =>
    snapshotOverride !== undefined
      ? null
      : readMemorySnapshot<LibrarySeatSnapshot>(
          LIBRARY_SEAT_SNAPSHOT_CACHE_KEY,
          refreshKey
        )
  );

  useEffect(() => {
    if (snapshotOverride !== undefined) return;
    let active = true;
    void getLibrarySeatSnapshot().then((res) => {
      if (!active || !res.ok || !res.data) return;
      setFetched(res.data);
      writeMemorySnapshot(
        LIBRARY_SEAT_SNAPSHOT_CACHE_KEY,
        res.data,
        refreshKey
      );
    });
    return () => {
      active = false;
    };
  }, [refreshKey, snapshotOverride]);

  const snapshot = snapshotOverride !== undefined ? snapshotOverride : fetched;
  const liveNowMs = useLiveClock({
    intervalMs: 30_000,
    enabled: snapshotOverride === undefined && Boolean(snapshot?.mySeat.hasSeat),
  });

  const hasSeat = Boolean(snapshot?.mySeat.hasSeat);
  const mySeat = snapshot?.mySeat ?? null;
  const effectiveWindow = snapshot
    ? snapshotOverride !== undefined
      ? snapshot.openWindow
      : computeShanghaiServiceWindow(liveNowMs)
    : null;
  const guard =
    mySeat && effectiveWindow
      ? evaluateAttendanceGuard(mySeat, effectiveWindow)
      : null;

  const isAlert = Boolean(
    hasSeat && guard && (guard.needsCheckInNow || guard.isAbsenceUrgent)
  );
  const seatLabel = mySeat?.seatLabel ?? "已分配固定座位";
  const urgentTitle = (() => {
    if (!isAlert || !guard || !mySeat) return null;
    if (guard.needsCheckInNow) return "固定座位今日待签到";
    return `固定座位缺勤容错仅余 ${mySeat.remainingAbsenceQuota ?? 0} 天`;
  })();
  const urgentDetail = (() => {
    if (!isAlert || !guard || !mySeat) return null;
    if (guard.needsCheckInNow && guard.isAbsenceUrgent) {
      return `21:00 前现场扫码 · 缺勤余 ${mySeat.remainingAbsenceQuota ?? 0} 天`;
    }
    if (guard.needsCheckInNow) {
      return `${seatLabel} · 21:00 前现场扫码签到`;
    }
    return `${seatLabel} · 累计缺勤 9 天将取消资格`;
  })();
  const reportedSyncedAt = mySeat?.lastSyncedAt ?? null;

  useEffect(() => {
    onStatusChange?.({
      urgent:
        urgentTitle && urgentDetail
          ? { title: urgentTitle, detail: urgentDetail }
          : null,
      lastSyncedAt: reportedSyncedAt,
    });
  }, [onStatusChange, urgentTitle, urgentDetail, reportedSyncedAt]);

  if (!snapshot || !mySeat || !mySeat.hasSeat || !guard) {
    return null;
  }

  const attendanceText =
    mySeat.totalAttendanceDays != null
      ? `出勤 ${mySeat.totalAttendanceDays}/${mySeat.attendanceTargetDays} 天`
      : `目标 ${mySeat.attendanceTargetDays} 天`;
  const absenceText =
    mySeat.remainingAbsenceQuota != null
      ? `缺勤余 ${mySeat.remainingAbsenceQuota} 天`
      : "缺勤满 9 天取消资格";

  return (
    <button
      type="button"
      className={`seat-home-card${isAlert ? " seat-home-card--alert" : ""}`}
      onClick={onOpenDetail}
      data-testid="metric-card-library-seat"
      aria-label={`图书馆固定座位，${seatLabel}，${guard.guardBadgeText}，${attendanceText}，${absenceText}`}
    >
      <div className="seat-home-card__left">
        <div className="seat-home-card__title-row">
          <span className="seat-home-card__tag">
            <Armchair size={14} strokeWidth={1.9} aria-hidden="true" />
            <span>固定座位</span>
          </span>
          <span className="seat-home-card__seat tabular">{seatLabel}</span>
        </div>

        <div className="seat-home-card__meta tabular">
          <span
            className={`seat-home-card__status${guard.needsCheckInNow ? " is-urgent" : ""}`}
          >
            {guard.guardBadgeText}
          </span>
          <span aria-hidden="true">·</span>
          <span>{attendanceText}</span>
          <span aria-hidden="true">·</span>
          <span className={guard.isAbsenceUrgent ? "is-urgent" : undefined}>
            {absenceText}
          </span>
        </div>
      </div>

      <ChevronRight
        size={16}
        strokeWidth={1.8}
        className="seat-home-card__chevron"
        aria-hidden="true"
      />
    </button>
  );
}
