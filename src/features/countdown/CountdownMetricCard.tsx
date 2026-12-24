import { useEffect, useMemo } from "react";
import { ChevronRight } from "lucide-react";
import { useSharedSnapshot } from "../../shared/snapshotCache";
import { useLiveClock } from "../../shared/useLiveClock";
import { useMetricValueMotion } from "../../shared/useMetricValueMotion";
import type { MetricCardUrgency } from "../../shared/metricCardPriority";
import { resolveCountdownMetrics } from "./dateUtils";
import type { CountdownOverviewSummary } from "./types";
import {
  COUNTDOWN_OVERVIEW_CACHE_KEY,
  fetchSharedCountdownOverview,
} from "./useCountdownEntryStatus";
import "../../shared/metricCard.css";

export interface CountdownCardStatusReport {
  hasCountdowns: boolean;
  urgency: MetricCardUrgency;
}

interface CountdownMetricCardProps {
  refreshKey?: number;
  onOpenDetail: () => void;
  onStatusChange?: (report: CountdownCardStatusReport) => void;
  dataOverride?: CountdownOverviewSummary | null;
  nowMsOverride?: number;
}

/**
 * 首页「倒计时」条件指标卡（严格复用 .metric-card 墨白视觉体系）：
 * - 零倒计时用户首页完全隐藏零打扰；
 * - 有数据时优先展示置顶项或最近即将到来的关键日子，点击直达倒计时详情页。
 */
export function CountdownMetricCard({
  refreshKey = 0,
  onOpenDetail,
  onStatusChange,
  dataOverride,
  nowMsOverride,
}: CountdownMetricCardProps) {
  const fetched = useSharedSnapshot(
    COUNTDOWN_OVERVIEW_CACHE_KEY,
    refreshKey,
    fetchSharedCountdownOverview,
    dataOverride === undefined
  );
  const data = dataOverride !== undefined ? dataOverride : fetched;
  const hasCountdowns = Boolean(data && data.totalCount > 0 && data.featuredItem);

  const nowMs = useLiveClock({
    intervalMs: "midnight",
    enabled: hasCountdowns,
    overrideMs: nowMsOverride,
  });

  const view = useMemo(() => {
    if (!data || data.totalCount === 0 || !data.featuredItem) {
      return null;
    }
    const item = data.featuredItem;
    const metrics = resolveCountdownMetrics(item, nowMs);

    if (metrics.phase === "today") {
      return {
        prefixText: null,
        valueText: "今天",
        unitText: null,
        isStatusValue: true,
        isNotice: true,
        footerText: item.title,
        accessibleSummary: `倒计时，${item.title} 就是今天`,
      };
    }

    if (metrics.phase === "upcoming") {
      return {
        prefixText: null,
        valueText: String(metrics.displayDays),
        unitText: "天",
        isStatusValue: false,
        isNotice: metrics.signedDays <= 3,
        footerText: item.title,
        accessibleSummary: `倒计时，距离 ${item.title} 还有 ${metrics.displayDays} 天`,
      };
    }

    const prefix = item.includeStartDay ? "第" : "已过";
    return {
      prefixText: prefix,
      valueText: String(metrics.displayDays),
      unitText: "天",
      isStatusValue: false,
      isNotice: false,
      footerText: item.title,
      accessibleSummary: `倒计时，${item.title} ${prefix} ${metrics.displayDays} 天`,
    };
  }, [data, nowMs]);

  const urgency: MetricCardUrgency = !hasCountdowns
    ? "empty"
    : view?.isNotice
      ? "attention"
      : "normal";

  useEffect(() => {
    onStatusChange?.({ hasCountdowns, urgency });
  }, [hasCountdowns, urgency, onStatusChange]);

  const valueMotion = useMetricValueMotion(
    view ? `${view.prefixText ?? ""}|${view.valueText}|${view.unitText ?? ""}` : "empty"
  );

  if (!view) {
    return null;
  }

  return (
    <button
      type="button"
      className="metric-card"
      onClick={onOpenDetail}
      aria-label={view.accessibleSummary}
      data-testid="metric-card-countdown"
    >
      <div className="metric-card__head">
        <span className="metric-card__label">倒计时</span>
        <ChevronRight
          size={16}
          strokeWidth={1.8}
          className="metric-card__chevron"
          aria-hidden="true"
        />
      </div>

      <div
        className="metric-card__value-row tabular"
        data-testid="countdown-metric-value"
      >
        <span
          key={valueMotion.motionKey}
          className={`metric-card__value-swap${valueMotion.animate ? " is-animating" : ""}`}
        >
          {view.prefixText && (
            <span className="metric-card__prefix">{view.prefixText}</span>
          )}
          <span
            className={`metric-card__value${view.isStatusValue ? " metric-card__value--status" : ""}`}
          >
            {view.valueText}
          </span>
          {view.unitText && (
            <span className="metric-card__unit">{view.unitText}</span>
          )}
        </span>
      </div>

      <div
        className={`metric-card__foot metric-card__foot--ellipsis tabular${view.isNotice ? " metric-card__foot--notice" : ""}`}
      >
        <span className="metric-card__foot-text">{view.footerText}</span>
      </div>
    </button>
  );
}
