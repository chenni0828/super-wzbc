import { useEffect } from "react";
import { ChevronRight } from "lucide-react";
import { refreshSeat, useSeatSnapshot } from "./seatSnapshot";
import { useLiveClock } from "../../shared/useLiveClock";
import { useMetricValueMotion } from "../../shared/useMetricValueMotion";
import type { MetricCardUrgency } from "../../shared/metricCardPriority";
import {
  computeShanghaiServiceWindow,
  evaluateAttendanceGuard,
} from "./seatViewUtils";
import type { LibrarySeatSnapshot } from "./types";
import "../../shared/metricCard.css";

export { LIBRARY_SEAT_SNAPSHOT_CACHE_KEY } from "./seatSnapshot";

export interface LibrarySeatCardStatusReport {
  urgent: { title: string; detail: string } | null;
  lastSyncedAt: string | null;
  hasSeat: boolean;
  urgency: MetricCardUrgency;
}

interface LibrarySeatMetricCardProps {
  refreshKey?: number;
  onOpenDetail: () => void;
  /** 可选外部注入快照，便于确定性冒烟测试 */
  snapshotOverride?: LibrarySeatSnapshot | null;
  /** 可选向首页上报守座告警、同步时间与持座状态，避免首页重复请求 */
  onStatusChange?: (report: LibrarySeatCardStatusReport) => void;
}

/**
 * 首页「固定座位」指标卡（统一复用 .metric-card 体系）：
 * - 仅当用户当前持有固定座位（`mySeat.hasSeat === true`）时展示，无座时返回 null 让首页自动回落为 2 列；
 * - 主值展示考勤状态（已签到 / 待签到 / 已预约），副文案 ≤12 字（如 思源楼3F / 缺勤余 2 天）。
 */
export function LibrarySeatMetricCard({
  refreshKey = 0,
  onOpenDetail,
  snapshotOverride,
  onStatusChange,
}: LibrarySeatMetricCardProps) {
  const fetched = useSeatSnapshot(refreshKey, snapshotOverride === undefined, true);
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
      ? evaluateAttendanceGuard(mySeat, effectiveWindow, liveNowMs)
      : null;

  // 严格按 §2.1.1 三档严重度：缺勤容错极低属紧急（红）；仅今日待签到属注意（反色胶囊）
  const today = new Date(liveNowMs + 8 * 3600000).toISOString().slice(0, 10);
  useEffect(() => {
    if (snapshotOverride === undefined && guard?.stale) void refreshSeat(refreshKey);
  }, [today, refreshKey, guard?.stale, snapshotOverride]);

  const isAbsenceAlert = Boolean(hasSeat && guard && guard.isAbsenceUrgent);
  const isCheckInNotice = Boolean(hasSeat && guard && guard.needsCheckInNow);
  const urgency: MetricCardUrgency = !hasSeat
    ? "empty"
    : isAbsenceAlert
      ? "critical"
      : isCheckInNotice
        ? "attention"
        : "normal";
  const seatLabel = mySeat?.seatLabel ?? "已分配固定座位";
  const shortPlace = mySeat?.zone ?? mySeat?.seatLabel ?? "固定座位";
  const urgentTitle =
    isAbsenceAlert && mySeat
      ? `固定座位缺勤容错仅余 ${mySeat.remainingAbsenceQuota ?? 0} 天`
      : null;
  const urgentDetail = (() => {
    if (!isAbsenceAlert || !mySeat) return null;
    if (isCheckInNotice) {
      return `21:00 前现场扫码 · 缺勤余 ${mySeat.remainingAbsenceQuota ?? 0} 天`;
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
      hasSeat,
      urgency,
    });
  }, [onStatusChange, urgentTitle, urgentDetail, reportedSyncedAt, hasSeat, urgency]);

  const mainValue =
    mySeat && guard
      ? guard.stale ? "待同步" : mySeat.checkedInToday
        ? "已签到"
        : guard.needsCheckInNow
          ? "待签到"
          : "已预约"
      : "";
  const valueMotion = useMetricValueMotion(mainValue);

  if (!snapshot || !mySeat || !mySeat.hasSeat || !guard) {
    return null;
  }

  const footerText = isAbsenceAlert
    ? `缺勤余 ${mySeat.remainingAbsenceQuota ?? 0} 天`
    : mySeat.totalAttendanceDays != null
      ? `${shortPlace} · ${mySeat.totalAttendanceDays}/${mySeat.attendanceTargetDays}天`
      : shortPlace;

  return (
    <button
      type="button"
      className={`metric-card${isAbsenceAlert ? " metric-card--urgent" : ""}`}
      onClick={onOpenDetail}
      data-testid="metric-card-library-seat"
      aria-label={`固定座位，${seatLabel}，${guard.guardBadgeText}，${footerText}`}
    >
      <div className="metric-card__head">
        <span className="metric-card__label">固定座位</span>
        <ChevronRight
          size={16}
          strokeWidth={1.8}
          className="metric-card__chevron"
          aria-hidden="true"
        />
      </div>

      <div className="metric-card__value-row">
        <span
          key={valueMotion.motionKey}
          className={`metric-card__value-swap${valueMotion.animate ? " is-animating" : ""}`}
        >
          <span className="metric-card__value metric-card__value--status">
            {mainValue}
          </span>
        </span>
      </div>

      <div
        className={`metric-card__foot tabular${isAbsenceAlert ? " metric-card__foot--urgent" : isCheckInNotice ? " metric-card__foot--notice" : ""}`}
      >
        {footerText}
      </div>
    </button>
  );
}
