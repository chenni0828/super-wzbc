import { useMemo } from "react";
import { ChevronRight } from "lucide-react";
import { useMetricValueMotion } from "../../shared/useMetricValueMotion";
import type { QuestionBankOverviewSummary } from "./types";
import { formatDailyTaskCounts } from "./useQuestionBankEntryStatus";
import "../../shared/metricCard.css";

interface QuestionBankMetricCardProps {
  data: QuestionBankOverviewSummary;
  onOpenDetail: (primaryBankId?: string | null) => void;
}

export function QuestionBankMetricCard({ data, onOpenDetail }: QuestionBankMetricCardProps) {
  const view = useMemo(() => {
    if (!data || data.bankCount === 0) {
      return null;
    }
    const todayNew = data.todayNewRemaining ?? 0;
    const todayTotal = data.todayTotalRemaining ?? data.dueCount + todayNew;
    if (todayTotal > 0) {
      const mixed = todayNew > 0 && data.dueCount > 0;
      const counts = formatDailyTaskCounts(todayNew, data.dueCount);
      return {
        label: mixed ? "今日任务" : todayNew > 0 ? "待学新题" : "待复习",
        valueText: String(todayTotal),
        unitText: "题",
        isNotice: true,
        footerText: mixed || !data.primaryBankName ? counts : data.primaryBankName,
        ellipsisFooter: !mixed && Boolean(data.primaryBankName),
        accessibleSummary: `题库今日任务，${counts}${data.primaryBankName ? `，进入${data.primaryBankName}` : ""}`,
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
