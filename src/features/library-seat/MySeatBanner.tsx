import {
  AlertTriangle,
  Bell,
  BookOpen,
  CheckCircle2,
  ChevronRight,
  Clock,
  MapPin,
  ShieldAlert,
} from "lucide-react";
import type { AccountConnectionStatus } from "../account/types";
import {
  evaluateAttendanceGuard,
  extractClockLabel,
  resolveCheckInLocation,
} from "./seatViewUtils";
import type { MySeatSnapshot, ServiceWindowStatus } from "./types";

interface MySeatBannerProps {
  mySeat: MySeatSnapshot;
  openWindow: ServiceWindowStatus;
  sessionStatus: AccountConnectionStatus;
  busy: boolean;
  onRequestCancel: () => void;
  onOpenGuide: () => void;
  onOpenAccountCenter: () => void;
}

export function MySeatBanner({
  mySeat,
  openWindow,
  sessionStatus,
  busy,
  onRequestCancel,
  onOpenGuide,
  onOpenAccountCenter,
}: MySeatBannerProps) {
  const guard = evaluateAttendanceGuard(mySeat, openWindow);

  if (mySeat.hasSeat) {
    const checkInLocation = resolveCheckInLocation(mySeat.zone);
    const attendanceProgress =
      mySeat.totalAttendanceDays != null
        ? Math.min(
            100,
            Math.round(
              (mySeat.totalAttendanceDays / mySeat.attendanceTargetDays) * 100
            )
          )
        : 0;

    return (
      <section
        className="seat-hero"
        aria-label="我的固定专有座位与考勤守座看板"
        data-testid="library-my-seat-active"
      >
        <div className="seat-hero__head">
          <div className="seat-hero__title-wrap">
            <span className="seat-hero__eyebrow">我的固定座位</span>
            <h2 className="seat-hero__seat-name tabular">
              {mySeat.seatLabel ?? "已分配固定座位"}
            </h2>
          </div>

          <span
            className={`seat-status-pill${guard.needsCheckInNow ? " seat-status-pill--notice" : !guard.stale && mySeat.checkedInToday ? " seat-status-pill--ok" : ""}`}
            data-testid="library-checkin-badge"
          >
            {!guard.stale && mySeat.checkedInToday ? (
              <CheckCircle2 size={14} strokeWidth={2} aria-hidden="true" />
            ) : (
              <AlertTriangle size={14} strokeWidth={2} aria-hidden="true" />
            )}
            <span>{guard.guardBadgeText}</span>
          </span>
        </div>

        {guard.isAbsenceUrgent ? (
          <div
            className="seat-guard-alert seat-guard-alert--urgent"
            role="status"
            data-testid="library-checkin-location"
          >
            <ShieldAlert size={15} strokeWidth={2} aria-hidden="true" />
            <span>
              缺勤容错仅余 {mySeat.remainingAbsenceQuota ?? 0} 天（满 9 天自动取消资格）
              {guard.needsCheckInNow
                ? `；请 21:00 前前往「${checkInLocation ?? "对应区域"}」现场扫码签到。`
                : checkInLocation
                  ? ` · 考勤点：${checkInLocation}`
                  : ""}
            </span>
          </div>
        ) : checkInLocation ? (
          <div
            className={`seat-checkin-spot${guard.needsCheckInNow ? " is-notice" : ""}`}
            data-testid="library-checkin-location"
          >
            <MapPin size={14} strokeWidth={2} aria-hidden="true" />
            <span>
              考勤点：<strong>{checkInLocation}</strong>
              {guard.needsCheckInNow
                ? "（21:00 前扫码 1 次，跨区无效）"
                : "（每日扫码 1 次，暂不用签退）"}
            </span>
          </div>
        ) : null}

        <div className="seat-hero__cells">
          <div className="seat-hero__cell">
            <span className="seat-hero__label">本周期出勤</span>
            <div className="seat-hero__value tabular">
              {mySeat.totalAttendanceDays != null
                ? `${mySeat.totalAttendanceDays} / ${mySeat.attendanceTargetDays} 天`
                : `-- / ${mySeat.attendanceTargetDays} 天`}
            </div>
            <div
              className="seat-progress"
              role="progressbar"
              aria-valuenow={attendanceProgress}
              aria-valuemin={0}
              aria-valuemax={100}
              aria-label="出勤达标进度"
            >
              <div
                className="seat-progress__fill"
                style={{ transform: `scaleX(${attendanceProgress / 100})` }}
              />
            </div>
            <span className="seat-hero__sub tabular">
              {guard.remainingTargetDays === 0
                ? "已达标，期满自动续期"
                : guard.remainingTargetDays != null
                  ? `距自动续期还差 ${guard.remainingTargetDays} 天`
                  : `30 天内需满 ${mySeat.attendanceTargetDays} 天`}
            </span>
          </div>

          <div
            className={`seat-hero__cell${guard.isAbsenceUrgent ? " seat-hero__cell--urgent" : ""}`}
          >
            <span className="seat-hero__label">缺勤容错</span>
            <div className="seat-hero__value tabular">
              {mySeat.remainingAbsenceQuota != null
                ? `余 ${mySeat.remainingAbsenceQuota} 天`
                : "-- 天"}
            </div>
            <span className="seat-hero__sub tabular">
              {mySeat.absenceDays != null
                ? `已缺勤 ${mySeat.absenceDays} 天 · 满 9 天取消`
                : "累计缺勤 9 天取消资格"}
            </span>
          </div>

          <div className="seat-hero__cell">
            <span className="seat-hero__label">今日签到</span>
            <div className="seat-hero__value tabular">
              {guard.stale ? "待同步" : mySeat.checkedInToday
                ? extractClockLabel(mySeat.checkInTime)
                : "未签到"}
            </div>
            <span className="seat-hero__sub tabular">
              {mySeat.daysSinceStart != null
                ? `第 ${mySeat.daysSinceStart} / ${mySeat.cycleTotalDays} 天`
                : openWindow.windowLabel}
            </span>
          </div>
        </div>

        <div className="seat-hero__foot">
          <span className="seat-hero__foot-meta tabular">
            {mySeat.startTime ? `生效 ${mySeat.startTime}` : openWindow.windowLabel}
          </span>
          <div className="seat-hero__foot-actions">
            <button
              type="button"
              className="btn-ghost seat-compact-btn"
              onClick={onOpenGuide}
              data-testid="library-open-guide-btn"
            >
              <BookOpen size={14} strokeWidth={1.9} aria-hidden="true" />
              <span>公告指南</span>
            </button>
            <button
              type="button"
              className="btn-secondary seat-compact-btn seat-btn--danger-outline"
              disabled={busy}
              onClick={onRequestCancel}
              data-testid="library-cancel-my-seat-btn"
            >
              取消预约
            </button>
          </div>
        </div>
      </section>
    );
  }

  return (
    <section
      className="seat-status-card"
      aria-label="当前状态与官方公告"
      data-testid="library-my-seat-empty"
    >
      <div className="seat-status-card__top">
        <div className="seat-status-card__state">
          <strong className="seat-status-card__label">
            {mySeat.lastSyncedAt ? "未预约固定座" : "等待同步"}
          </strong>
          <span
            className={`seat-status-pill${openWindow.isOpen ? " seat-status-pill--ok" : ""}`}
          >
            <Clock size={12} strokeWidth={2} aria-hidden="true" />
            <span className="tabular">
              {openWindow.isOpen ? "开放中" : "未开放"} {openWindow.windowLabel}
            </span>
          </span>
        </div>

        <div className="seat-status-card__actions">
          {sessionStatus !== "authenticated" && (
            <button
              type="button"
              className="btn-primary seat-compact-btn"
              onClick={onOpenAccountCenter}
            >
              前往授权
            </button>
          )}
          <button
            type="button"
            className="btn-secondary seat-compact-btn"
            onClick={onOpenGuide}
            data-testid="library-open-guide-btn"
          >
            <BookOpen size={14} strokeWidth={1.9} aria-hidden="true" />
            <span>公告指南</span>
          </button>
        </div>
      </div>

      <button
        type="button"
        className="seat-notice-strip"
        onClick={onOpenGuide}
        data-testid="library-open-guide-notice"
      >
        <span className="seat-notice-strip__left">
          <Bell size={13} strokeWidth={2} aria-hidden="true" />
          <span className="seat-notice-strip__text">
            博闻楼 B321 断电延至次日 0 点；签到须在对应区域扫码
          </span>
        </span>
        <span className="seat-notice-strip__more">
          <span>使用指南</span>
          <ChevronRight size={14} strokeWidth={2} aria-hidden="true" />
        </span>
      </button>
    </section>
  );
}
