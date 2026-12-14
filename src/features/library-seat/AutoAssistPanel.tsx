import { useMemo, useState } from "react";
import {
  AlertCircle,
  BellRing,
  ChevronDown,
  Clock,
  Play,
  Radar,
  Square,
} from "lucide-react";
import { useLiveClock } from "../../shared/useLiveClock";
import { VALID_LIBRARY_ZONE_CATALOG } from "./api";
import {
  buildNextShanghaiLocalInput,
  extractClockLabel,
  formatScheduleCountdown,
  formatServerOffsetHint,
  localInputToShanghaiIso,
} from "./seatViewUtils";
import type {
  AutoAssistStartInput,
  AutoAssistStatus,
  AutoAssistTrigger,
  SeatItem,
  ZoneSeatsSnapshot,
} from "./types";

interface AutoAssistPanelProps {
  status: AutoAssistStatus;
  activeZone: ZoneSeatsSnapshot | null;
  hasMySeat: boolean;
  busy: boolean;
  onStart: (input: AutoAssistStartInput) => void;
  onStop: () => void;
  onSelectCandidate: (seat: SeatItem) => void;
  onOpenAccountCenter: () => void;
}

function getPhaseLabel(phase: AutoAssistStatus["phase"]): string {
  switch (phase) {
    case "waitingSchedule":
      return "等待准点触发";
    case "polling":
      return "安全低频监控中";
    case "candidateFound":
      return "已发现可预约空座";
    case "sessionExpired":
      return "会话已失效";
    case "stopped":
      return "已停止";
    case "error":
      return "异常已熔断";
    case "idle":
    default:
      return "未启动";
  }
}

export function AutoAssistPanel({
  status,
  activeZone,
  hasMySeat,
  busy,
  onStart,
  onStop,
  onSelectCandidate,
  onOpenAccountCenter,
}: AutoAssistPanelProps) {
  const [expanded, setExpanded] = useState(
    () => status.running || status.phase === "candidateFound"
  );
  const [trigger, setTrigger] = useState<AutoAssistTrigger>("watch");
  const [targetZone, setTargetZone] = useState<string>(
    () => activeZone?.zone ?? VALID_LIBRARY_ZONE_CATALOG[0].zone
  );
  const [subareaText, setSubareaText] = useState("");
  const [keywordText, setKeywordText] = useState("");
  const [pollIntervalSecs, setPollIntervalSecs] = useState<number>(10);
  const [scheduledLocal, setScheduledLocal] = useState<string>(() =>
    buildNextShanghaiLocalInput(9, 0)
  );
  const [formError, setFormError] = useState<string | null>(null);

  const isCountdownActive =
    status.running && status.phase === "waitingSchedule";
  const nowMs = useLiveClock({
    intervalMs: 1_000,
    enabled: isCountdownActive,
  });

  const countdownText = useMemo(
    () =>
      isCountdownActive
        ? formatScheduleCountdown(
            status.scheduledAtIso,
            status.serverOffsetMs,
            nowMs
          )
        : null,
    [isCountdownActive, status.scheduledAtIso, status.serverOffsetMs, nowMs]
  );

  const showCandidates =
    status.phase === "candidateFound" && status.candidates.length > 0;
  const isOpen =
    expanded ||
    status.running ||
    showCandidates ||
    status.phase === "sessionExpired";

  const handleSubmitStart = () => {
    setFormError(null);
    const clampedInterval = Math.min(120, Math.max(5, Math.round(pollIntervalSecs || 10)));
    let scheduledAtIso: string | null = null;
    if (trigger === "scheduled") {
      scheduledAtIso = localInputToShanghaiIso(scheduledLocal);
      if (!scheduledAtIso) {
        setFormError("请选择有效的准点日期与时间");
        return;
      }
    }

    const preferredSubareas = subareaText
      .split(/[,，\s]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    const preferredKeywords = keywordText
      .split(/[,，\s]+/)
      .map((s) => s.trim())
      .filter(Boolean);

    onStart({
      trigger,
      targetZone,
      preferredSubareas,
      preferredKeywords,
      pollIntervalSecs: clampedInterval,
      scheduledAtIso,
    });
  };

  return (
    <section
      className={`seat-assist${status.running ? " is-running" : ""}${showCandidates ? " has-candidates" : ""}`}
      aria-label="半自动余座辅助与准点校时"
      data-testid="library-auto-assist-panel"
    >
      <button
        type="button"
        className="seat-assist__toggle"
        aria-expanded={isOpen}
        onClick={() => setExpanded((prev) => !prev)}
        data-testid="library-auto-assist-toggle"
      >
        <span className="seat-assist__toggle-left">
          <Radar size={16} strokeWidth={1.9} aria-hidden="true" />
          <span className="seat-assist__title">半自动余座辅助（只读监控 · 准点校时）</span>
        </span>

        <span className="seat-assist__toggle-right">
          <span
            className={`seat-assist__phase-pill seat-assist__phase-pill--${status.phase}`}
            data-testid="library-auto-assist-phase"
          >
            {getPhaseLabel(status.phase)}
          </span>
          <ChevronDown
            size={16}
            strokeWidth={1.9}
            className={`seat-assist__chevron${isOpen ? " is-open" : ""}`}
            aria-hidden="true"
          />
        </span>
      </button>

      {showCandidates && (
        <div
          className="seat-assist__candidates"
          role="region"
          aria-label="命中可预约候选座位"
          data-testid="library-auto-candidates"
        >
          <div className="seat-assist__candidates-head">
            <BellRing size={16} strokeWidth={2} aria-hidden="true" />
            <strong>
              已发现 {status.candidates.length} 个符合偏好的可预约座位（监控已自动暂停，请由你亲自确认提交）
            </strong>
          </div>

          <div className="seat-assist__candidate-list">
            {status.candidates.map((seat) => (
              <div key={seat.seatId} className="seat-assist__candidate-item">
                <div className="seat-assist__candidate-info tabular">
                  <strong>
                    {seat.zone} · {seat.subarea}
                  </strong>
                  <span>
                    {seat.desk} 桌 {seat.seatNumber} 号
                  </span>
                </div>
                <button
                  type="button"
                  className="btn-primary seat-assist__candidate-btn"
                  disabled={busy || hasMySeat}
                  onClick={() => onSelectCandidate(seat)}
                  data-testid={`library-candidate-reserve-${seat.seatId}`}
                >
                  一键确认预约
                </button>
              </div>
            ))}
          </div>
        </div>
      )}

      {status.phase === "sessionExpired" && (
        <div className="seat-assist__expired" role="alert">
          <AlertCircle size={15} strokeWidth={2} aria-hidden="true" />
          <span>{status.summary}</span>
          <button
            type="button"
            className="btn-secondary seat-assist__reauth-btn"
            onClick={onOpenAccountCenter}
          >
            前往重新授权
          </button>
        </div>
      )}

      {isOpen && (
        <div className="seat-assist__body">
          <p className="seat-assist__notice">
            安全边界：严格只读监控，命中空座后弹窗交由本人确认提交（不自动代发写请求，最小轮询 5 秒以保护同域电费与座位服务）。前台拾漏仅在 07:00~21:00 运行，单次最长 2 小时、每 5 分钟复查是否已持座并在 21:00 自动停止；夜间如需盯次日放号请使用「准点放号校时」（期间自动定期验活，移动端请保持前台亮屏）。
          </p>

          <div className="seat-assist__mode-tabs" role="tablist" aria-label="辅助模式">
            <button
              type="button"
              role="tab"
              aria-selected={trigger === "watch"}
              className={`seat-assist__mode-tab${trigger === "watch" ? " is-active" : ""}`}
              disabled={status.running}
              onClick={() => setTrigger("watch")}
              data-testid="assist-mode-watch"
            >
              前台拾漏监控
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={trigger === "scheduled"}
              className={`seat-assist__mode-tab${trigger === "scheduled" ? " is-active" : ""}`}
              disabled={status.running}
              onClick={() => setTrigger("scheduled")}
              data-testid="assist-mode-scheduled"
            >
              准点放号校时
            </button>
          </div>

          <div className="seat-assist__grid">
            <label className="seat-field">
              <span className="seat-field__label">目标楼层区域</span>
              <select
                className="seat-field__control"
                value={targetZone}
                disabled={status.running}
                onChange={(e) => setTargetZone(e.target.value)}
                data-testid="assist-target-zone"
              >
                {VALID_LIBRARY_ZONE_CATALOG.map((item) => (
                  <option key={item.zone} value={item.zone}>
                    {item.zone}
                  </option>
                ))}
              </select>
            </label>

            <label className="seat-field">
              <span className="seat-field__label">轮询间隔（5~120 秒）</span>
              <input
                type="number"
                className="seat-field__control tabular"
                min={5}
                max={120}
                step={1}
                value={pollIntervalSecs}
                disabled={status.running}
                onChange={(e) =>
                  setPollIntervalSecs(Number.parseInt(e.target.value, 10) || 5)
                }
                data-testid="assist-poll-interval"
              />
            </label>

            <label className="seat-field">
              <span className="seat-field__label">偏好分区（可选，逗号分隔）</span>
              <input
                type="text"
                className="seat-field__control"
                placeholder="如 T4 或 G(B438)，留空匹配全区"
                value={subareaText}
                disabled={status.running}
                onChange={(e) => setSubareaText(e.target.value)}
              />
            </label>

            <label className="seat-field">
              <span className="seat-field__label">偏好桌号 / 座号（可选）</span>
              <input
                type="text"
                className="seat-field__control"
                placeholder="如 1-001 或 004，留空不限"
                value={keywordText}
                disabled={status.running}
                onChange={(e) => setKeywordText(e.target.value)}
              />
            </label>

            {trigger === "scheduled" && (
              <div className="seat-field seat-field--span2">
                <span className="seat-field__label">
                  目标准点时刻（北京时间，将参考校方 HTTP Date 秒级偏移，误差约 ±1s）
                </span>
                <div className="seat-assist__schedule-row">
                  <input
                    type="datetime-local"
                    className="seat-field__control tabular"
                    value={scheduledLocal}
                    disabled={status.running}
                    onChange={(e) => setScheduledLocal(e.target.value)}
                    data-testid="assist-scheduled-input"
                  />
                  <button
                    type="button"
                    className="btn-ghost"
                    disabled={status.running}
                    onClick={() =>
                      setScheduledLocal(buildNextShanghaiLocalInput(7, 0))
                    }
                  >
                    下一 07:00
                  </button>
                  <button
                    type="button"
                    className="btn-ghost"
                    disabled={status.running}
                    onClick={() =>
                      setScheduledLocal(buildNextShanghaiLocalInput(9, 0))
                    }
                  >
                    下一 09:00
                  </button>
                </div>
              </div>
            )}
          </div>

          {formError && (
            <p className="seat-assist__form-error" role="alert">
              {formError}
            </p>
          )}

          <div className="seat-assist__status-bar">
            <div className="seat-assist__status-meta tabular">
              <span>{status.summary}</span>
              <div className="seat-assist__metrics">
                {countdownText && (
                  <span className="seat-assist__chip">
                    <Clock size={12} strokeWidth={2} aria-hidden="true" />
                    <span>倒计时 {countdownText}</span>
                  </span>
                )}
                {formatServerOffsetHint(status.serverOffsetMs) && (
                  <span className="seat-assist__chip">
                    {formatServerOffsetHint(status.serverOffsetMs)}
                  </span>
                )}
                {status.lastSessionVerifiedAt && (
                  <span className="seat-assist__chip">
                    最近验活 {extractClockLabel(status.lastSessionVerifiedAt)}
                  </span>
                )}
                {status.pollCount > 0 && (
                  <span className="seat-assist__chip">
                    已检 {status.pollCount} 次
                  </span>
                )}
              </div>
            </div>

            <div className="seat-assist__actions">
              {status.running ? (
                <button
                  type="button"
                  className="btn-secondary"
                  disabled={busy}
                  onClick={onStop}
                  data-testid="assist-stop-btn"
                >
                  <Square size={14} strokeWidth={2} aria-hidden="true" />
                  <span>停止辅助</span>
                </button>
              ) : (
                <button
                  type="button"
                  className="btn-primary"
                  disabled={busy || hasMySeat}
                  onClick={handleSubmitStart}
                  data-testid="assist-start-btn"
                >
                  <Play size={14} strokeWidth={2} aria-hidden="true" />
                  <span>
                    {hasMySeat
                      ? "已有座位无需监控"
                      : trigger === "scheduled"
                        ? "启动准点辅助"
                        : "启动拾漏监控"}
                  </span>
                </button>
              )}
            </div>
          </div>

          {status.logs.length > 0 && (
            <ul className="seat-assist__logs tabular" aria-label="辅助运行日志">
              {status.logs
                .slice(-5)
                .reverse()
                .map((entry, idx) => (
                  <li key={`${entry.timestamp}-${idx}`}>
                    <span className="seat-assist__log-time">
                      {extractClockLabel(entry.timestamp)}
                    </span>
                    <span>{entry.message}</span>
                  </li>
                ))}
            </ul>
          )}
        </div>
      )}
    </section>
  );
}
