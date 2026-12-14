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

interface LibrarySeatMetricCardProps {
  refreshKey?: number;
  onOpenDetail: () => void;
  /** 可选外部注入快照，便于确定性冒烟测试 */
  snapshotOverride?: LibrarySeatSnapshot | null;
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

  if (!snapshot || !snapshot.mySeat.hasSeat) {
    return null;
  }

  const { mySeat } = snapshot;
  const effectiveWindow =
    snapshotOverride !== undefined
      ? snapshot.openWindow
      : computeShanghaiServiceWindow(liveNowMs);
  const guard = evaluateAttendanceGuard(mySeat, effectiveWindow);
  const seatLabel = mySeat.seatLabel ?? "已分配固定座位";
  const attendanceText =
    mySeat.totalAttendanceDays != null
      ? `出勤 ${mySeat.totalAttendanceDays}/${mySeat.attendanceTargetDays} 天`
      : `目标 ${mySeat.attendanceTargetDays} 天`;
  const absenceText =
    mySeat.remainingAbsenceQuota != null
      ? `缺勤余 ${mySeat.remainingAbsenceQuota} 天`
      : "缺勤满 9 天取消资格";

  const isAlert = guard.needsCheckInNow || guard.isAbsenceUrgent;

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
