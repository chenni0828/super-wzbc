import { useEffect, useMemo, useState } from "react";
import { ChevronRight } from "lucide-react";
import { getElectricitySummary } from "./api";
import {
  computeElectricityPrediction,
  formatElectricityForecastHint,
  formatEstimatedKwhCompact,
} from "./predictionUtils";
import type { ElectricitySummary } from "./types";
import "./electricity.css";

interface ElectricityMetricCardProps {
  refreshKey?: number;
  onOpenDetail: () => void;
  /** 可选外部传入摘要，便于精确验证离线推算与各边界态 */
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

  const forecastHint = formatElectricityForecastHint(prediction);
  const isUrgent =
    prediction.status === "depleted" ||
    (prediction.status === "counting" && (prediction.days ?? 0) === 0);

  const renderValueRow = () => {
    if (prediction.status === "empty") {
      return (
        <>
          <span className="metric-card__value">--</span>
          <span className="metric-card__unit">度</span>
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
          {prediction.isExtrapolated && (
            <span className="metric-card__prefix">约</span>
          )}
          <span className="metric-card__value">0</span>
          <span className="metric-card__unit">度</span>
        </>
      );
    }

    if (prediction.isExtrapolated && prediction.estimatedRemainingKwh != null) {
      return (
        <>
          <span className="metric-card__prefix">约</span>
          <span className="metric-card__value">
            {formatEstimatedKwhCompact(prediction.estimatedRemainingKwh)}
          </span>
          <span className="metric-card__unit">度</span>
        </>
      );
    }

    const kwh = summary?.remainingKwh ?? 0;
    return (
      <>
        <span className="metric-card__value">{kwh.toFixed(1)}</span>
        <span className="metric-card__unit">度</span>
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
        <div className="metric-card__foot tabular">
          {summary?.avgDailyKwh === 0 ? "近 7 日零耗电" : "暂无 7 日均耗"}
        </div>
      );
    }

    if (prediction.status === "depleted") {
      return (
        <div className="metric-card__foot metric-card__foot--meta metric-card__foot--urgent tabular">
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
          : null;

    return (
      <div
        className={`metric-card__foot metric-card__foot--meta tabular${isUrgent ? " metric-card__foot--urgent" : ""}`}
      >
        <span>{forecastHint ?? "按近 7 日估算"}</span>
        {depleteSegment && (
          <span className="metric-card__foot-extra">
            <span className="metric-card__foot-sep" aria-hidden="true">
              ·
            </span>
            <span>{depleteSegment}</span>
          </span>
        )}
      </div>
    );
  };

  const accessibleSummary = (() => {
    if (prediction.status === "empty") {
      return "宿舍电费，尚未同步";
    }
    if (prediction.status === "no_usage") {
      const kwh = (summary?.remainingKwh ?? 0).toFixed(1);
      const reason =
        summary?.avgDailyKwh === 0 ? "近 7 日零耗电" : "暂无 7 日均耗";
      return `宿舍电费，剩余 ${kwh} 度，${reason}`;
    }
    if (prediction.status === "depleted") {
      return `宿舍电费，${prediction.isExtrapolated ? "估算剩余" : "剩余"} 0 度，预计已用完`;
    }
    const kwhText =
      prediction.isExtrapolated && prediction.estimatedRemainingKwh != null
        ? `估余约 ${formatEstimatedKwhCompact(prediction.estimatedRemainingKwh)} 度`
        : `剩余 ${(summary?.remainingKwh ?? 0).toFixed(1)} 度`;
    return `宿舍电费，${kwhText}${forecastHint ? `，${forecastHint}` : ""}`;
  })();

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
        className="metric-card__value-row metric-card__value-row--electricity tabular"
        data-testid="electricity-metric-value"
      >
        {renderValueRow()}
      </div>

      {renderFooter()}
    </button>
  );
}
