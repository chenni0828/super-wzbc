import { useEffect, useMemo, useState } from "react";
import { ChevronRight } from "lucide-react";
import { getElectricitySummary } from "./api";
import {
  computeElectricityPrediction,
  formatElectricityCountdownText,
  formatEstimatedKwhCompact,
} from "./predictionUtils";
import type { ElectricitySummary } from "./types";
import "./electricity.css";

interface ElectricityMetricCardProps {
  refreshKey?: number;
  onOpenDetail: () => void;
  /** 可选外部传入摘要，便于精确验证离线倒计时与各边界态 */
  summaryOverride?: ElectricitySummary | null;
  /** 可选覆盖当前时间戳（毫秒），便于确定性冒烟测试 */
  nowMsOverride?: number;
}

export function ElectricityMetricCard({
  refreshKey = 0,
  onOpenDetail,
  summaryOverride,
  nowMsOverride,
}: ElectricityMetricCardProps) {
  const [fetchedSummary, setFetchedSummary] =
    useState<ElectricitySummary | null>(null);
  const [clockNowMs, setClockNowMs] = useState(() => Date.now());

  useEffect(() => {
    if (summaryOverride !== undefined) return;
    let active = true;
    void getElectricitySummary().then((res) => {
      if (!active) return;
      setFetchedSummary(res.data);
    });
    return () => {
      active = false;
    };
  }, [refreshKey, summaryOverride]);

  useEffect(() => {
    if (nowMsOverride !== undefined) return;
    const syncClock = () => setClockNowMs(Date.now());
    const timer = window.setInterval(syncClock, 60_000);
    const handleVisibility = () => {
      if (document.visibilityState === "visible") {
        syncClock();
      }
    };
    window.addEventListener("focus", syncClock);
    document.addEventListener("visibilitychange", handleVisibility);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("focus", syncClock);
      document.removeEventListener("visibilitychange", handleVisibility);
    };
  }, [nowMsOverride]);

  const summary =
    summaryOverride !== undefined ? summaryOverride : fetchedSummary;
  const effectiveNowMs = nowMsOverride ?? clockNowMs;

  const prediction = useMemo(
    () => computeElectricityPrediction(summary, effectiveNowMs),
    [summary, effectiveNowMs]
  );

  const renderValueRow = () => {
    if (prediction.status === "empty") {
      return (
        <>
          <span className="metric-card__value">--</span>
          <span className="metric-card__unit">天</span>
        </>
      );
    }

    if (prediction.status === "no_usage") {
      const kwh = summary?.remainingKwh ?? 0;
      return (
        <>
          <span className="metric-card__value">{kwh.toFixed(1)}</span>
          <span className="metric-card__unit">度</span>
        </>
      );
    }

    if (prediction.status === "depleted") {
      return (
        <>
          <span className="metric-card__value">0</span>
          <span className="metric-card__unit">天</span>
        </>
      );
    }

    const days = prediction.days ?? 0;
    const hours = prediction.hours ?? 0;
    const minutes = prediction.minutes ?? 1;

    if (days >= 100) {
      return (
        <>
          <span className="metric-card__value">{days}</span>
          <span className="metric-card__unit">天</span>
        </>
      );
    }

    if (days >= 1) {
      return (
        <>
          <span className="metric-card__value">{days}</span>
          <span className="metric-card__unit">天</span>
          {hours > 0 && (
            <>
              <span className="metric-card__value metric-card__value--sub">
                {hours}
              </span>
              <span className="metric-card__unit">时</span>
            </>
          )}
        </>
      );
    }

    if (hours >= 1) {
      return (
        <>
          <span className="metric-card__value">{hours}</span>
          <span className="metric-card__unit">
            {minutes > 0 ? "时" : "小时"}
          </span>
          {minutes > 0 && (
            <>
              <span className="metric-card__value metric-card__value--sub">
                {minutes}
              </span>
              <span className="metric-card__unit">分</span>
            </>
          )}
        </>
      );
    }

    return (
      <>
        <span className="metric-card__value">{minutes}</span>
        <span className="metric-card__unit">分钟</span>
      </>
    );
  };

  const renderFooter = () => {
    if (prediction.status === "empty") {
      const roomText = summary?.customRoomAlias || summary?.roomLabel;
      return (
        <div className="metric-card__foot tabular">
          {roomText || "等待智慧门户同步"}
        </div>
      );
    }

    if (prediction.status === "no_usage") {
      return (
        <div className="metric-card__foot metric-card__foot--meta tabular">
          <span>
            {summary?.avgDailyKwh === 0 ? "近 7 日零耗电" : "暂无 7 日均耗"}
          </span>
        </div>
      );
    }

    if (prediction.status === "depleted") {
      return (
        <div className="metric-card__foot metric-card__foot--meta tabular">
          <span>预计已用完</span>
          <span className="metric-card__foot-sep" aria-hidden="true">
            ·
          </span>
          <span>请联网核对</span>
        </div>
      );
    }

    const dateLabel = prediction.depletionRelativeDateLabel;
    const depleteSegment =
      dateLabel === "今日" || dateLabel === "明日"
        ? `约${dateLabel}用完`
        : dateLabel
          ? `约 ${dateLabel} 用完`
          : "按近 7 日估算";
    const estKwhSegment =
      prediction.estimatedRemainingKwh != null
        ? `估余 ${formatEstimatedKwhCompact(prediction.estimatedRemainingKwh)} 度`
        : null;

    return (
      <div className="metric-card__foot metric-card__foot--meta tabular">
        <span>{depleteSegment}</span>
        {estKwhSegment && (
          <>
            <span className="metric-card__foot-sep" aria-hidden="true">
              ·
            </span>
            <span>{estKwhSegment}</span>
          </>
        )}
      </div>
    );
  };

  const accessibleSummary =
    prediction.status === "no_usage" && summary?.remainingKwh != null
      ? `宿舍电费，剩余 ${summary.remainingKwh.toFixed(1)} 度，近 7 日零耗电`
      : `宿舍电费，预计可用 ${formatElectricityCountdownText(prediction)}`;

  return (
    <button
      type="button"
      className="metric-card"
      onClick={onOpenDetail}
      aria-label={accessibleSummary}
      data-testid="metric-card-electricity"
    >
      <div className="metric-card__head">
        <span className="metric-card__label">宿舍电费</span>
        <ChevronRight
          size={16}
          strokeWidth={1.8}
          className="metric-card__chevron"
          aria-hidden="true"
        />
      </div>

      <div
        className="metric-card__value-row metric-card__value-row--countdown tabular"
        data-testid="electricity-countdown-value"
      >
        {renderValueRow()}
      </div>

      {renderFooter()}
    </button>
  );
}
