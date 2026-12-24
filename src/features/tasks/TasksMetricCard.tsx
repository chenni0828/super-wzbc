import { useEffect, useMemo, useState } from "react";
import { ChevronRight } from "lucide-react";
import {
  readMemorySnapshot,
  writeMemorySnapshot,
} from "../../shared/snapshotCache";
import { useLiveClock } from "../../shared/useLiveClock";
import { useMetricValueMotion } from "../../shared/useMetricValueMotion";
import type { MetricCardUrgency } from "../../shared/metricCardPriority";
import { getTasksSummary, listTasks } from "./api";
import {
  TASKS_SNAPSHOT_CACHE_KEY,
  TASKS_SUMMARY_CACHE_KEY,
  countTaskViewStatuses,
  getNextTaskDeadlineTransitionMs,
  normalizeTasksSnapshot,
  resolveTaskViewStatus,
} from "./taskViewUtils";
import { formatCompactCountdown, formatShortDeadline } from "./timeUtils";
import type { TaskItem, TasksListResponse, TasksSummary } from "./types";
import "../../shared/metricCard.css";

export interface TasksCardStatusReport {
  urgent: { title: string; detail: string } | null;
  lastSyncedAt: string | null;
  urgency: MetricCardUrgency;
}

interface TasksMetricCardProps {
  refreshKey?: number;
  onOpenDetail: () => void;
  /** 可选外部传入摘要，便于精确验证不同口径状态渲染 */
  summaryOverride?: TasksSummary | null;
  /** 可选向首页上报紧急告警与同步时间，避免首页重复请求 */
  onStatusChange?: (report: TasksCardStatusReport) => void;
}

const ONE_DAY_MS = 24 * 60 * 60 * 1000;

export function TasksMetricCard({
  refreshKey = 0,
  onOpenDetail,
  summaryOverride,
  onStatusChange,
}: TasksMetricCardProps) {
  const [fetchedSummary, setFetchedSummary] = useState<TasksSummary | null>(
    () =>
      summaryOverride !== undefined
        ? null
        : readMemorySnapshot<TasksSummary>(TASKS_SUMMARY_CACHE_KEY, refreshKey)
  );

  useEffect(() => {
    if (summaryOverride !== undefined) return;
    let active = true;
    void getTasksSummary().then((res) => {
      if (!active || !res.ok) return;
      setFetchedSummary(res.data);
      if (res.data) {
        writeMemorySnapshot(TASKS_SUMMARY_CACHE_KEY, res.data, refreshKey);
      }
    });
    return () => {
      active = false;
    };
  }, [summaryOverride, refreshKey]);

  // 主数字与详情页同源：优先读详情页写入的内存快照，没有可用快照时自行读取全量列表并回写快照
  const [fetchedList, setFetchedList] = useState<{
    revision: number;
    data: TasksListResponse;
  } | null>(null);

  useEffect(() => {
    if (summaryOverride !== undefined) return;
    if (
      readMemorySnapshot<TasksListResponse>(
        TASKS_SNAPSHOT_CACHE_KEY,
        refreshKey
      )
    ) {
      return;
    }
    let active = true;
    void listTasks({ filter: "all_including_ignored" }).then((res) => {
      if (!active || !res.ok || !res.data) return;
      const next = normalizeTasksSnapshot(res.data);
      setFetchedList({ revision: refreshKey, data: next });
      writeMemorySnapshot(TASKS_SNAPSHOT_CACHE_KEY, next, refreshKey);
    });
    return () => {
      active = false;
    };
  }, [summaryOverride, refreshKey]);

  const cachedRaw =
    summaryOverride !== undefined
      ? null
      : readMemorySnapshot<TasksListResponse>(
          TASKS_SNAPSHOT_CACHE_KEY,
          refreshKey
        );
  // 快照可能来自测试或旧版本写入的半结构数据，统一补齐后再参与计数
  const cachedList = useMemo(
    () => (cachedRaw ? normalizeTasksSnapshot(cachedRaw) : null),
    [cachedRaw]
  );
  const listSnapshot =
    cachedList ??
    (fetchedList?.revision === refreshKey ? fetchedList.data : null);

  const summary = summaryOverride !== undefined ? summaryOverride : fetchedSummary;
  const hasTimedActiveTasks =
    listSnapshot?.items.some(
      (item) =>
        !item.ignored && item.status !== "completed" && Boolean(item.dueAt)
    ) ?? false;
  const liveNowMs = useLiveClock({
    intervalMs: 60_000,
    enabled: Boolean(summary?.nearestPendingDueAt) || hasTimedActiveTasks,
  });
  const [boundaryNowMs, setBoundaryNowMs] = useState<number | null>(null);
  const nowMs =
    boundaryNowMs !== null ? Math.max(liveNowMs, boundaryNowMs) : liveNowMs;

  useEffect(() => {
    if (!listSnapshot || !hasTimedActiveTasks || typeof window === "undefined") {
      return;
    }
    const nextDelay = getNextTaskDeadlineTransitionMs(listSnapshot.items, nowMs);
    if (nextDelay === null) return;
    const timer = window.setTimeout(() => {
      setBoundaryNowMs(Date.now());
    }, Math.max(50, nextDelay + 50));
    return () => window.clearTimeout(timer);
  }, [listSnapshot, nowMs, hasTimedActiveTasks]);

  const hasCount =
    summary != null &&
    (summary.pendingCount != null || summary.overdueCount != null);

  // 外部注入摘要（确定性验证）时保持 pendingCount + overdueCount 严格拆分语义
  const summaryActionable = hasCount
    ? (summary.pendingCount ?? 0) + (summary.overdueCount ?? 0)
    : null;

  const listCounts = useMemo(() => {
    if (!listSnapshot) return null;
    if (listSnapshot.lastSyncedAt === null) {
      return null;
    }
    return countTaskViewStatuses(listSnapshot.items, nowMs);
  }, [listSnapshot, nowMs]);

  // 与详情页 Tab 计数共用纯函数：不含已忽略，含 60 秒宽限期内的刚逾期条目；尚未同步过时显示 "--"
  const listActionable = listCounts
    ? listCounts.pending + listCounts.overdue
    : null;

  // 列表尚未返回或读取失败时回落到摘要计数，避免首帧闪「--」；列表就绪后以同源口径为准
  const totalActionable =
    summaryOverride !== undefined
      ? summaryActionable
      : (listActionable ?? summaryActionable);

  const titleLabel = "全部待办";

  const derivedHighlight = useMemo(() => {
    if (
      summaryOverride !== undefined ||
      summary != null ||
      listActionable === null ||
      !listSnapshot
    ) {
      return null;
    }
    let nearestPending: TaskItem | null = null;
    let nearestPendingDueMs = Number.POSITIVE_INFINITY;
    let nearestOverdue: TaskItem | null = null;
    let nearestOverdueDueMs = Number.POSITIVE_INFINITY;

    for (const item of listSnapshot.items) {
      if (item.ignored) continue;
      const viewStatus = resolveTaskViewStatus(item, nowMs);
      if (viewStatus === "pending") {
        const dueMs = item.dueAt ? Date.parse(item.dueAt) : Number.POSITIVE_INFINITY;
        const sortMs = Number.isNaN(dueMs) ? Number.POSITIVE_INFINITY : dueMs;
        if (!nearestPending || sortMs < nearestPendingDueMs) {
          nearestPending = item;
          nearestPendingDueMs = sortMs;
        }
      } else if (viewStatus === "overdue") {
        const dueMs = item.dueAt ? Date.parse(item.dueAt) : Number.POSITIVE_INFINITY;
        const sortMs = Number.isNaN(dueMs) ? Number.POSITIVE_INFINITY : dueMs;
        if (!nearestOverdue || sortMs < nearestOverdueDueMs) {
          nearestOverdue = item;
          nearestOverdueDueMs = sortMs;
        }
      }
    }
    return { nearestPending, nearestOverdue };
  }, [summaryOverride, summary, listActionable, listSnapshot, nowMs]);

  const effectivePendingDueAt =
    summary?.nearestPendingDueAt ?? derivedHighlight?.nearestPending?.dueAt ?? null;
  const effectivePendingTitle =
    summary?.nearestPendingTitle ?? derivedHighlight?.nearestPending?.title ?? null;
  const effectiveOverdueTitle =
    summary?.nearestOverdueTitle ?? derivedHighlight?.nearestOverdue?.title ?? null;
  const effectiveOverdueDueAt =
    summary?.nearestOverdueDueAt ?? derivedHighlight?.nearestOverdue?.dueAt ?? null;

  const effectiveOverdueCount =
    summaryOverride !== undefined
      ? (summary?.overdueCount ?? 0)
      : (listCounts?.overdue ?? summary?.overdueCount ?? 0);

  const hasCriticalPending = (() => {
    if (!effectivePendingDueAt) return false;
    const dueMs = Date.parse(effectivePendingDueAt);
    if (!Number.isFinite(dueMs)) return false;
    const diffMs = dueMs - nowMs;
    return diffMs > 0 && diffMs <= ONE_DAY_MS;
  })();

  // 严格按 §2.1.1 三档严重度：已逾期属紧急（红）；24h 内临近截止属注意（反色胶囊，不用红）
  const isUrgent = effectiveOverdueCount > 0;
  const isNotice = !isUrgent && hasCriticalPending;
  const urgency: MetricCardUrgency =
    !hasCount && listSnapshot === null
      ? "empty"
      : isUrgent
        ? "critical"
        : isNotice
          ? "attention"
          : "normal";

  const urgentTitle = isUrgent ? `${effectiveOverdueCount} 项任务已逾期` : null;

  const urgentDetail = (() => {
    if (!isUrgent) return null;
    if (hasCriticalPending) {
      return "另有待办将于 24 小时内截止";
    }
    return effectiveOverdueTitle ?? "请尽快前往学习通核对提交";
  })();

  const reportedSyncedAt =
    listSnapshot?.lastSyncedAt ?? summary?.lastSyncedAt ?? null;
  useEffect(() => {
    onStatusChange?.({
      urgent:
        urgentTitle && urgentDetail
          ? { title: urgentTitle, detail: urgentDetail }
          : null,
      lastSyncedAt: reportedSyncedAt,
      urgency,
    });
  }, [onStatusChange, urgentTitle, urgentDetail, reportedSyncedAt, urgency]);

  let footerText = "等待学习通同步";
  if (isUrgent) {
    footerText =
      totalActionable != null && totalActionable > effectiveOverdueCount
        ? `含 ${effectiveOverdueCount} 项已逾期`
        : `${effectiveOverdueCount} 项已逾期`;
  } else if (effectivePendingDueAt) {
    const deadline = formatShortDeadline(effectivePendingDueAt);
    const compact = isNotice
      ? formatCompactCountdown(effectivePendingDueAt, "pending", nowMs)
      : null;
    footerText = compact
      ? `${compact}后截止`
      : deadline
        ? `${deadline} 截止`
        : effectivePendingTitle ?? "存在待完成任务";
  } else if (effectivePendingTitle) {
    footerText = effectivePendingTitle;
  } else if (effectiveOverdueTitle || effectiveOverdueDueAt) {
    const overdueTitle = effectiveOverdueTitle ?? "待办任务";
    footerText = `${overdueTitle}（已逾期）`;
  } else if ((hasCount || listActionable !== null) && totalActionable === 0) {
    footerText = "当前无待处理任务";
  }

  const valueText = totalActionable != null ? String(totalActionable) : "--";
  const valueMotion = useMetricValueMotion(valueText);

  return (
    <button
      type="button"
      className={`metric-card${isUrgent ? " metric-card--urgent" : ""}`}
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
        <span
          key={valueMotion.motionKey}
          className={`metric-card__value-swap${valueMotion.animate ? " is-animating" : ""}`}
        >
          <span className="metric-card__value">{valueText}</span>
          <span className="metric-card__unit">项</span>
        </span>
      </div>

      <div
        className={`metric-card__foot tabular${isUrgent ? " metric-card__foot--urgent" : isNotice ? " metric-card__foot--notice" : ""}`}
      >
        {footerText}
      </div>
    </button>
  );
}
