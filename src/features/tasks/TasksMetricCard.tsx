import { useEffect, useState } from "react";
import { ChevronRight } from "lucide-react";
import { getTasksSummary } from "./api";
import { formatLiveCountdown, formatShortDeadline } from "./timeUtils";
import type { TasksSummary } from "./types";
import "../electricity/electricity.css";

interface TasksMetricCardProps {
  refreshKey?: number;
  onOpenDetail: () => void;
  /** 可选外部传入摘要，便于精确验证不同口径状态渲染 */
  summaryOverride?: TasksSummary | null;
}

export function TasksMetricCard({
  refreshKey = 0,
  onOpenDetail,
  summaryOverride,
}: TasksMetricCardProps) {
  const [fetchedSummary, setFetchedSummary] = useState<TasksSummary | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    if (summaryOverride !== undefined) return;
    let active = true;
    void getTasksSummary().then((res) => {
      if (!active) return;
      setFetchedSummary(res.data);
    });
    return () => {
      active = false;
    };
  }, [summaryOverride, refreshKey]);

  useEffect(() => {
    const timer = window.setInterval(() => setNowMs(Date.now()), 60_000);
    return () => window.clearInterval(timer);
  }, []);

  const summary = summaryOverride !== undefined ? summaryOverride : fetchedSummary;

  const hasCount =
    summary != null &&
    (summary.pendingCount != null || summary.overdueCount != null);

  // 主数字展示 pendingCount + overdueCount，保持两字段严格拆分语义
  const totalActionable = hasCount
    ? (summary.pendingCount ?? 0) + (summary.overdueCount ?? 0)
    : null;

  const titleLabel = summary?.syncScope === "full" ? "全部待办" : "临近待办";

  let footerText = "等待学习通同步";
  if (summary?.nearestPendingDueAt) {
    const deadline = formatShortDeadline(summary.nearestPendingDueAt);
    const live = formatLiveCountdown(summary.nearestPendingDueAt, "pending", nowMs);
    footerText = deadline
      ? live
        ? `${deadline} 截止（${live}）`
        : `${deadline} 截止`
      : summary.nearestPendingTitle ?? "存在待完成任务";
  } else if (summary?.nearestPendingTitle) {
    footerText = summary.nearestPendingTitle;
  } else if (summary?.nearestOverdueTitle || summary?.nearestOverdueDueAt) {
    const overdueTitle = summary.nearestOverdueTitle ?? "临近任务";
    footerText = `${overdueTitle}（已逾期）`;
  } else if (hasCount && totalActionable === 0) {
    footerText =
      summary?.syncScope === "full" ? "当前无待处理任务" : "当前无临近待办";
  }

  return (
    <button
      type="button"
      className="metric-card"
      onClick={onOpenDetail}
      data-testid="metric-card-tasks"
    >
      <div className="metric-card__head">
        <span className="metric-card__label">{titleLabel}</span>
        <ChevronRight
          size={16}
          strokeWidth={1.8}
          className="metric-card__chevron"
          aria-hidden="true"
        />
      </div>

      <div className="metric-card__value-row tabular">
        <span className="metric-card__value">
          {totalActionable != null ? String(totalActionable) : "--"}
        </span>
        <span className="metric-card__unit">项</span>
      </div>

      <div className="metric-card__foot tabular">{footerText}</div>
    </button>
  );
}
