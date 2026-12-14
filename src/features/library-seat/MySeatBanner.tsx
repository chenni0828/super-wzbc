import { AlertTriangle, CheckCircle2, Clock, MapPin, ShieldAlert } from "lucide-react";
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
  onRefreshMySeat: () => void;
  onOpenAccountCenter: () => void;
}

export function MySeatBanner({
  mySeat,
  openWindow,
  sessionStatus,
  busy,
  onRequestCancel,
  onRefreshMySeat,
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
            <span className="seat-hero__eyebrow">我的固定专有座位</span>
            <h2 className="seat-hero__seat-name tabular">
              {mySeat.seatLabel ?? "已分配固定座位"}
            </h2>
          </div>

          <span
            className={`seat-status-pill${guard.needsCheckInNow ? " seat-status-pill--urgent" : mySeat.checkedInToday ? " seat-status-pill--ok" : ""}`}
            data-testid="library-checkin-badge"
          >
            {mySeat.checkedInToday ? (
              <CheckCircle2 size={14} strokeWidth={2} aria-hidden="true" />
            ) : (
              <AlertTriangle size={14} strokeWidth={2} aria-hidden="true" />
            )}
            <span>{guard.guardBadgeText}</span>
          </span>
        </div>

        {(guard.needsCheckInNow || guard.isAbsenceUrgent) && (
          <div className="seat-guard-alert" role="status">
            <ShieldAlert size={15} strokeWidth={2} aria-hidden="true" />
            <span>
              {guard.needsCheckInNow &&
                `今日尚未签到，请务必于 21:00 前前往${checkInLocation ? `「${checkInLocation}」` : "对应区域"}现场扫码签到（跨区域无效，节假日也计考勤，暂不用签退）。`}
              {guard.needsCheckInNow && guard.isAbsenceUrgent ? " " : ""}
              {guard.isAbsenceUrgent &&
                `缺勤容错仅余 ${mySeat.remainingAbsenceQuota ?? 0} 天，累计缺勤 9 天将立即取消资格且不接受申诉。`}
            </span>
          </div>
        )}

        {checkInLocation && (
          <div className="seat-checkin-spot" data-testid="library-checkin-location">
            <MapPin size={14} strokeWidth={2} aria-hidden="true" />
            <span>
              本座扫码考勤点：<strong>{checkInLocation}</strong>（每天仅需签到 1 次，暂不用签退，节假日也计算考勤）
            </span>
          </div>
        )}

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
                style={{ width: `${attendanceProgress}%` }}
              />
            </div>
            <span className="seat-hero__sub tabular">
              {guard.remainingTargetDays === 0
                ? "已达标，期满自动续期至学期末"
                : guard.remainingTargetDays != null
                  ? `距自动续期还差 ${guard.remainingTargetDays} 天`
                  : `30 天周期内需出勤满 ${mySeat.attendanceTargetDays} 天`}
            </span>
          </div>

          <div
            className={`seat-hero__cell${guard.isAbsenceUrgent ? " seat-hero__cell--urgent" : ""}`}
          >
            <span className="seat-hero__label">缺勤容错余量</span>
            <div className="seat-hero__value tabular">
              {mySeat.remainingAbsenceQuota != null
                ? `余 ${mySeat.remainingAbsenceQuota} 天`
                : "-- 天"}
            </div>
            <span className="seat-hero__sub tabular">
              {mySeat.absenceDays != null
                ? `已缺勤 ${mySeat.absenceDays} 天 · 累计 9 天取消资格`
                : "累计缺勤 9 天立即取消资格"}
            </span>
          </div>

          <div className="seat-hero__cell">
            <span className="seat-hero__label">今日签到与周期</span>
            <div className="seat-hero__value tabular">
              {mySeat.checkedInToday
                ? extractClockLabel(mySeat.checkInTime)
                : "未签到"}
            </div>
            <span className="seat-hero__sub tabular">
              {mySeat.daysSinceStart != null
                ? `已使用第 ${mySeat.daysSinceStart} / ${mySeat.cycleTotalDays} 天`
                : `服务开放 ${openWindow.windowLabel}`}
            </span>
          </div>
        </div>

        <div className="seat-hero__foot">
          <span className="seat-hero__foot-meta tabular">
            {mySeat.startTime ? `生效时间 ${mySeat.startTime}` : openWindow.hint}
          </span>
          <div className="seat-hero__foot-actions">
            <button
              type="button"
              className="btn-ghost"
              disabled={busy}
              onClick={onRefreshMySeat}
            >
              刷新考勤
            </button>
            <button
              type="button"
              className="btn-secondary seat-btn--danger-outline"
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
      className="seat-hero seat-hero--empty"
      aria-label="我的座位状态与开放时段"
      data-testid="library-my-seat-empty"
    >
      <div className="seat-hero__head">
        <div className="seat-hero__title-wrap">
          <span className="seat-hero__eyebrow">当前状态</span>
          <h2 className="seat-hero__seat-name">
            {mySeat.lastSyncedAt
              ? "当前暂无已预约的固定座位"
              : "尚未同步图书馆座位状态"}
          </h2>
        </div>

        <span
          className={`seat-status-pill${openWindow.isOpen ? " seat-status-pill--ok" : ""}`}
        >
          <Clock size={14} strokeWidth={2} aria-hidden="true" />
          <span>
            {openWindow.isOpen ? "开放时段中" : "非开放时段"} ·{" "}
            {openWindow.windowLabel}
          </span>
        </span>
      </div>

      <p className="seat-hero__empty-desc">{openWindow.hint}</p>
      <p className="seat-hero__empty-rules">
        预约规则：每日仅限成功预约 1 次（预约失败不计）；使用周期 30 天（节假日也计算考勤），出勤满 22 天自动续期至学期末；累计缺勤 9 天取消资格；每天仅需现场扫码签到 1 次，暂不用签退。
      </p>

      <div className="seat-hero__foot">
        <span className="seat-hero__foot-meta">
          复用智慧门户 qd.wzbc.edu.cn 会话，无需二次登录
        </span>
        <div className="seat-hero__foot-actions">
          {sessionStatus === "authenticated" ? (
            <button
              type="button"
              className="btn-secondary"
              disabled={busy}
              onClick={onRefreshMySeat}
            >
              刷新我的座位
            </button>
          ) : (
            <button
              type="button"
              className="btn-primary"
              onClick={onOpenAccountCenter}
            >
              前往个人中心授权
            </button>
          )}
        </div>
      </div>
    </section>
  );
}
