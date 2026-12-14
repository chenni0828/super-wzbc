import { useMemo } from "react";
import { AlertCircle, BellRing, Clock, Square } from "lucide-react";
import { useLiveClock } from "../../shared/useLiveClock";
import { extractClockLabel, formatScheduleCountdown } from "./seatViewUtils";
import type { AutoAssistStatus, SeatItem } from "./types";

interface SeatWatchStatusBarProps {
  status: AutoAssistStatus;
  hasMySeat: boolean;
  busy: boolean;
  onStop: () => void;
  onSelectCandidate: (seat: SeatItem) => void;
  onOpenAccountCenter: () => void;
}

export function SeatWatchStatusBar({
  status,
  hasMySeat,
  busy,
  onStop,
  onSelectCandidate,
  onOpenAccountCenter,
}: SeatWatchStatusBarProps) {
  const isWaitingSchedule =
    status.running && status.phase === "waitingSchedule";
  const nowMs = useLiveClock({
    intervalMs: 1_000,
    enabled: isWaitingSchedule,
  });

  const countdownText = useMemo(
    () =>
      isWaitingSchedule
        ? formatScheduleCountdown(
            status.scheduledAtIso,
            status.serverOffsetMs,
            nowMs
          )
        : null,
    [isWaitingSchedule, status.scheduledAtIso, status.serverOffsetMs, nowMs]
  );

  const showCandidates =
    status.phase === "candidateFound" && status.candidates.length > 0;
  const showExpired = status.phase === "sessionExpired";

  if (!status.running && !showCandidates && !showExpired) {
    return null;
  }

  const scopeLabel = status.watchAllZones
    ? "全部 6 区"
    : status.targetZone ?? "指定楼层";

  return (
    <div
      className="seat-watch-stack"
      data-testid="library-watch-status-bar"
    >
      {status.running && (
        <section
          className="seat-watch-bar"
          aria-label="空位提醒运行状态"
          data-testid="library-watch-running"
        >
          <div className="seat-watch-bar__left">
            <span className="seat-watch-bar__pulse" aria-hidden="true" />
            <div className="seat-watch-bar__text">
              <strong className="seat-watch-bar__title">
                {isWaitingSchedule
                  ? `已定时提醒 · ${scopeLabel}`
                  : `正在盯「${scopeLabel}」空位`}
              </strong>
              <span className="seat-watch-bar__sub tabular">
                {isWaitingSchedule ? (
                  <>
                    <Clock size={12} strokeWidth={2} aria-hidden="true" />
                    <span>
                      将于 {extractClockLabel(status.scheduledAtIso)} 开始
                      {countdownText ? ` · 倒计时 ${countdownText}` : ""}
                    </span>
                  </>
                ) : (
                  "发现空位立即提醒并由你确认预约，不自动代订"
                )}
              </span>
            </div>
          </div>

          <button
            type="button"
            className="btn-secondary seat-watch-bar__stop"
            disabled={busy}
            onClick={onStop}
            data-testid="assist-stop-btn"
          >
            <Square size={13} strokeWidth={2} aria-hidden="true" />
            <span>停止</span>
          </button>
        </section>
      )}

      {showCandidates && (
        <section
          className="seat-candidates"
          aria-label="发现可预约空位"
          data-testid="library-auto-candidates"
        >
          <div className="seat-candidates__head">
            <BellRing size={15} strokeWidth={2} aria-hidden="true" />
            <strong>
              发现 {status.candidates.length} 个空位，请确认预约
            </strong>
          </div>

          <div className="seat-candidates__list">
            {status.candidates.map((seat) => (
              <div key={seat.seatId} className="seat-candidates__row">
                <div className="seat-candidates__info tabular">
                  <strong>
                    {seat.zone} · {seat.subarea}
                  </strong>
                  <span>
                    {seat.desk} 桌 {seat.seatNumber} 号
                  </span>
                </div>
                <button
                  type="button"
                  className="btn-primary seat-candidates__btn"
                  disabled={busy || hasMySeat}
                  onClick={() => onSelectCandidate(seat)}
                  data-testid={`library-candidate-reserve-${seat.seatId}`}
                >
                  确认预约
                </button>
              </div>
            ))}
          </div>
        </section>
      )}

      {showExpired && (
        <div className="seat-watch-expired" role="alert">
          <div className="seat-watch-expired__left">
            <AlertCircle size={15} strokeWidth={2} aria-hidden="true" />
            <span>校园服务登录已失效，空位提醒已暂停</span>
          </div>
          <button
            type="button"
            className="btn-secondary seat-watch-expired__btn"
            onClick={onOpenAccountCenter}
          >
            前往授权
          </button>
        </div>
      )}
    </div>
  );
}
