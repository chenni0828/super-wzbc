import { useEffect, useMemo, useState } from "react";
import { ChevronRight } from "lucide-react";
import {
  readMemorySnapshot,
  writeMemorySnapshot,
} from "../../shared/snapshotCache";
import { useLiveClock } from "../../shared/useLiveClock";
import { getTasksSummary, listTasks } from "./api";
import {
  TASKS_SNAPSHOT_CACHE_KEY,
  countTaskViewStatuses,
  normalizeTasksSnapshot,
} from "./taskViewUtils";
import { formatLiveCountdown, formatShortDeadline } from "./timeUtils";
import type { TasksListResponse, TasksSummary } from "./types";
import "../../shared/metricCard.css";

const TASKS_SUMMARY_CACHE_KEY = "tasks.summary";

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
  const nowMs = useLiveClock({
    intervalMs: 60_000,
    enabled: Boolean(summary?.nearestPendingDueAt) || hasTimedActiveTasks,
  });

  const hasCount =
    summary != null &&
    (summary.pendingCount != null || summary.overdueCount != null);

  // 外部注入摘要（确定性验证）时保持 pendingCount + overdueCount 严格拆分语义
  const summaryActionable = hasCount
    ? (summary.pendingCount ?? 0) + (summary.overdueCount ?? 0)
    : null;

  // 与详情页 Tab 计数共用纯函数：不含已忽略，含 60 秒宽限期内的刚逾期条目；尚未同步过时显示 "--"
  const listActionable = useMemo(() => {
    if (!listSnapshot) return null;
    if (listSnapshot.lastSyncedAt === null && listSnapshot.syncScope === null) {
      return null;
    }
    const counts = countTaskViewStatuses(listSnapshot.items, nowMs);
    return counts.pending + counts.overdue;
  }, [listSnapshot, nowMs]);

  // 列表尚未返回或读取失败时回落到摘要计数，避免首帧闪「--」；列表就绪后以同源口径为准
  const totalActionable =
    summaryOverride !== undefined
      ? summaryActionable
      : (listActionable ?? summaryActionable);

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
