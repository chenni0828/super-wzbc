import { useEffect, useMemo, useState } from "react";
import { ChevronRight } from "lucide-react";
import { readMemorySnapshot } from "../../shared/snapshotCache";
import { useMetricValueMotion } from "../../shared/useMetricValueMotion";
import type { MetricCardUrgency } from "../../shared/metricCardPriority";
import type { QuestionBankOverviewSummary } from "./types";
import {
  fetchSharedQuestionBankOverview,
  QB_OVERVIEW_CACHE_KEY,
} from "./useQuestionBankEntryStatus";
import "../../shared/metricCard.css";

export interface QuestionBankCardStatusReport {
  hasBanks: boolean;
  urgency: MetricCardUrgency;
}

interface QuestionBankMetricCardProps {
  refreshKey?: number;
  onOpenDetail: (primaryBankId?: string | null) => void;
  onStatusChange?: (report: QuestionBankCardStatusReport) => void;
  dataOverride?: QuestionBankOverviewSummary | null;
}

/**
 * 首页「题库复习」指标卡（复用 .metric-card 视觉体系）：
 * - 仅当本地存在题库时渲染，零题库用户首页保持安静零打扰；
 * - 优先展示今日艾宾浩斯待复习题数，无待复习时展示错题或题库总量。
 */
export function QuestionBankMetricCard({
  refreshKey = 0,
  onOpenDetail,
  onStatusChange,
  dataOverride,
}: QuestionBankMetricCardProps) {
  const [fetched, setFetched] = useState<QuestionBankOverviewSummary | null>(
    () =>
      dataOverride !== undefined
        ? null
        : readMemorySnapshot<QuestionBankOverviewSummary>(
            QB_OVERVIEW_CACHE_KEY,
            refreshKey
          )
  );

  useEffect(() => {
    if (dataOverride !== undefined) return;
    const cached = readMemorySnapshot<QuestionBankOverviewSummary>(
      QB_OVERVIEW_CACHE_KEY,
      refreshKey
    );
    if (cached) {
      setFetched(cached);
      return;
    }
    let active = true;
    void fetchSharedQuestionBankOverview(refreshKey).then((res) => {
      if (!active || !res) return;
      setFetched(res);
    });
    return () => {
      active = false;
    };
  }, [refreshKey, dataOverride]);

  const data = dataOverride !== undefined ? dataOverride : fetched;
  const hasBanks = Boolean(data && data.bankCount > 0);
  const todayTotal = data
    ? (data.todayTotalRemaining ?? data.dueCount + (data.todayNewRemaining ?? 0))
    : 0;
  const urgency: MetricCardUrgency = hasBanks
    ? todayTotal > 0
      ? "attention"
      : "normal"
    : "empty";

  useEffect(() => {
    onStatusChange?.({ hasBanks, urgency });
  }, [hasBanks, urgency, onStatusChange]);

  const view = useMemo(() => {
    if (!data || data.bankCount === 0) {
      return null;
    }
    const todayNew = data.todayNewRemaining ?? 0;
    const todayTotal = data.todayTotalRemaining ?? data.dueCount + todayNew;
    if (todayTotal > 0) {
      const parts = [
        data.dueCount > 0 ? `复习 ${data.dueCount}` : null,
        todayNew > 0 ? `新学 ${todayNew}` : null,
      ].filter(Boolean);
      const footer = data.primaryBankName
        ? data.primaryBankName
        : parts.join(" · ") || `今日已刷 ${data.answeredToday} 题`;
      return {
        label: todayNew > 0 ? "今日待学" : "待复习",
        valueText: String(todayTotal),
        unitText: "题",
        isNotice: true,
        footerText: footer,
        ellipsisFooter: Boolean(data.primaryBankName),
        accessibleSummary: `题库复习，今日待学 ${todayTotal} 题（${parts.join("，")}），${footer}`,
      };
    }
    if (data.wrongCount > 0) {
      return {
        label: "错题待清",
        valueText: String(data.wrongCount),
        unitText: "题",
        isNotice: false,
        footerText: data.primaryBankName || `共 ${data.totalQuestions} 题`,
        ellipsisFooter: Boolean(data.primaryBankName),
        accessibleSummary: `题库复习，当前有 ${data.wrongCount} 道错题待巩固`,
      };
    }
    return {
      label: "题库复习",
      valueText: String(data.totalQuestions),
      unitText: "题",
      isNotice: false,
      footerText:
        data.answeredToday > 0
          ? `今日已刷 ${data.answeredToday} 题`
          : `${data.bankCount} 个本地题库`,
      ellipsisFooter: false,
      accessibleSummary: `题库复习，共 ${data.bankCount} 个题库 ${data.totalQuestions} 题`,
    };
  }, [data]);

  const valueMotion = useMetricValueMotion(
    view ? `${view.valueText}|${view.unitText}` : "empty"
  );

  if (!view) {
    return null;
  }

  return (
    <button
      type="button"
      className="metric-card"
      onClick={() => onOpenDetail(data?.primaryBankId ?? null)}
      aria-label={view.accessibleSummary}
      data-testid="metric-card-question-bank"
    >
      <div className="metric-card__head">
        <span className="metric-card__label">{view.label}</span>
        <ChevronRight
          size={16}
          strokeWidth={1.8}
          className="metric-card__chevron"
          aria-hidden="true"
        />
      </div>

      <div
        className="metric-card__value-row tabular"
        data-testid="qb-metric-value"
      >
        <span
          key={valueMotion.motionKey}
          className={`metric-card__value-swap${valueMotion.animate ? " is-animating" : ""}`}
        >
          <span className="metric-card__value">{view.valueText}</span>
          <span className="metric-card__unit">{view.unitText}</span>
        </span>
      </div>

      <div
        className={`metric-card__foot tabular${view.isNotice ? " metric-card__foot--notice" : ""}${view.ellipsisFooter ? " metric-card__foot--ellipsis" : ""}`}
      >
        <span className="metric-card__foot-text">{view.footerText}</span>
      </div>
    </button>
  );
}
