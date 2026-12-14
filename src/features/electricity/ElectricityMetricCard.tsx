import { useEffect, useMemo, useState } from "react";
import { ChevronRight } from "lucide-react";
import {
  readMemorySnapshot,
  writeMemorySnapshot,
} from "../../shared/snapshotCache";
import { useLiveClock } from "../../shared/useLiveClock";
import { getElectricitySummary } from "./api";
import {
  computeElectricityPrediction,
  formatElectricityForecastHint,
  formatEstimatedKwhCompact,
} from "./predictionUtils";
import type { ElectricitySummary } from "./types";
import "../../shared/metricCard.css";

export const ELECTRICITY_SUMMARY_CACHE_KEY = "electricity.summary";

export interface ElectricityCardStatusReport {
  urgent: { title: string; detail: string } | null;
  lastSyncedAt: string | null;
}

interface ElectricityMetricCardProps {
  refreshKey?: number;
  onOpenDetail: () => void;
  /** 可选外部传入摘要，便于精确验证离线推算与各边界态 */
  summaryOverride?: ElectricitySummary | null;
  /** 可选覆盖当前时间戳（毫秒），便于确定性冒烟测试 */
  nowMsOverride?: number;
  /** 可选向首页上报紧急告警与同步时间，避免首页重复请求 */
  onStatusChange?: (report: ElectricityCardStatusReport) => void;
}

export function ElectricityMetricCard({
  refreshKey = 0,
  onOpenDetail,
  summaryOverride,
  nowMsOverride,
  onStatusChange,
}: ElectricityMetricCardProps) {
  const [fetchedSummary, setFetchedSummary] =
    useState<ElectricitySummary | null>(() =>
      summaryOverride !== undefined
        ? null
        : readMemorySnapshot<ElectricitySummary>(ELECTRICITY_SUMMARY_CACHE_KEY, refreshKey)
    );

  useEffect(() => {
    if (summaryOverride !== undefined) return;
    let active = true;
    void getElectricitySummary().then((res) => {
      if (!active || !res.ok) return;
      setFetchedSummary(res.data);
      if (res.data) {
        writeMemorySnapshot(
          ELECTRICITY_SUMMARY_CACHE_KEY,
          res.data,
          refreshKey
        );
      }
    });
    return () => {
      active = false;
    };
  }, [refreshKey, summaryOverride]);

  const summary =
    summaryOverride !== undefined ? summaryOverride : fetchedSummary;
  const needsLiveTick = Boolean(
    summary?.remainingKwh != null &&
      summary.remainingKwh > 0 &&
      summary.avgDailyKwh != null &&
      summary.avgDailyKwh > 0
  );
  const effectiveNowMs = useLiveClock({
    intervalMs: 60_000,
    enabled: needsLiveTick,
    overrideMs: nowMsOverride,
  });

  const prediction = useMemo(
    () => computeElectricityPrediction(summary, effectiveNowMs),
    [summary, effectiveNowMs]
  );

  const forecastHint = formatElectricityForecastHint(prediction);
  const isUrgent =
    prediction.status === "depleted" ||
    (prediction.status === "counting" && (prediction.days ?? 0) === 0);

  const urgentTitle = (() => {
    if (!isUrgent) return null;
    if (prediction.status === "depleted") {
      const isArrears =
        summary?.remainingKwh != null && summary.remainingKwh < 0;
      return isArrears ? "宿舍电费已欠费" : "宿舍电量预计已用完";
    }
    return "宿舍电量不足 24 小时";
  })();

  const urgentDetail = (() => {
    if (!isUrgent) return null;
    if (prediction.status === "depleted") {
      const isArrears =
        summary?.remainingKwh != null && summary.remainingKwh < 0;
      return isArrears ? "请尽快充值以免断电" : "请联网核对并及时充值";
    }
    return forecastHint ? `${forecastHint} · 请及时充值` : "请及时充值";
  })();

  const reportedSyncedAt = summary?.lastSyncedAt ?? null;
  useEffect(() => {
    onStatusChange?.({
      urgent:
        urgentTitle && urgentDetail
          ? { title: urgentTitle, detail: urgentDetail }
          : null,
      lastSyncedAt: reportedSyncedAt,
    });
  }, [onStatusChange, urgentTitle, urgentDetail, reportedSyncedAt]);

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
      const actualRemaining = summary?.remainingKwh;
      const isArrears = actualRemaining != null && actualRemaining < 0;
      return (
        <>
          {!isArrears && prediction.isExtrapolated && (
            <span className="metric-card__prefix">约</span>
          )}
          <span className="metric-card__value">
            {isArrears ? actualRemaining.toFixed(1) : "0"}
          </span>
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
      const isArrears =
        summary?.remainingKwh != null && summary.remainingKwh < 0;
      return (
        <div className="metric-card__foot metric-card__foot--meta metric-card__foot--urgent tabular">
          <span>{isArrears ? "当前已欠费" : "预计已用完"}</span>
          <span className="metric-card__foot-sep" aria-hidden="true">
            ·
          </span>
          <span>{isArrears ? "请及时充值" : "请联网核对"}</span>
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
      const actualRemaining = summary?.remainingKwh;
      if (actualRemaining != null && actualRemaining < 0) {
        return `宿舍电费，当前欠费 ${Math.abs(actualRemaining).toFixed(1)} 度，请及时充值`;
      }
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
      className={`metric-card${isUrgent ? " metric-card--urgent" : ""}`}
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
