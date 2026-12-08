import { useEffect, useState } from "react";
import { ArrowLeft, Layers, RefreshCw } from "lucide-react";
import { listAccountStates } from "../account/api";
import type { AccountConnectionStatus } from "../account/types";
import { listTasks, refreshTasks } from "./api";
import {
  formatLiveCountdown,
  formatShortDeadline,
  getTaskEventTypeLabel,
  getTaskStatusLabel,
  isNearCacheStale,
} from "./timeUtils";
import type {
  TaskFilterOption,
  TaskItem,
  TaskSyncScope,
} from "./types";
import "./tasks.css";

interface TasksDetailPageProps {
  refreshKey?: number;
  onBack: () => void;
  onOpenAccountCenter: () => void;
}

const FILTER_OPTIONS: readonly { id: TaskFilterOption; label: string }[] = [
  { id: "all", label: "全部" },
  { id: "pending", label: "待完成" },
  { id: "overdue", label: "已逾期" },
  { id: "completed", label: "已完成" },
];

export type TasksEmptyStateKind =
  | "expired"
  | "unauthenticated"
  | "unsynced"
  | "filtered_empty";

export interface TasksEmptyViewModel {
  kind: TasksEmptyStateKind;
  title: string;
  description: string;
}

export function resolveTasksEmptyView(params: {
  accountStatus: AccountConnectionStatus;
  syncScope: TaskSyncScope | null;
  lastSyncedAt: string | null;
  filter: TaskFilterOption;
}): TasksEmptyViewModel {
  const { accountStatus, syncScope, lastSyncedAt, filter } = params;
  const hasSynced = lastSyncedAt !== null || syncScope !== null;

  if (accountStatus === "expired") {
    return {
      kind: "expired",
      title: "学习通会话已失效",
      description:
        "当前学习通登录凭证已过期，请前往个人中心重新授权登录以继续同步作业与考试。",
    };
  }

  if (!hasSynced) {
    if (accountStatus === "authenticated") {
      return {
        kind: "unsynced",
        title: "已连接学习通，尚未同步任务",
        description:
          "账号会话已就绪，点击下方按钮即可快速拉取临近待办，或发起全课程完整实时同步。",
      };
    }

    return {
      kind: "unauthenticated",
      title: "暂无学习通任务数据",
      description:
        "在个人中心通过 WebView 授权登录学习通后，可获取每 4 小时更新的临近待办或发起完整实时同步；倒计时均按绝对截止时间本地计算。",
    };
  }

  switch (filter) {
    case "overdue":
      return {
        kind: "filtered_empty",
        title: "暂无已逾期任务",
        description: "当前没有已逾期的学习通作业或考试。",
      };
    case "pending":
      return {
        kind: "filtered_empty",
        title: "暂无待完成任务",
        description:
          syncScope === "near"
            ? "当前临近待办均已处理完毕；如需核对全部课程，可发起完整同步。"
            : "当前全部课程下均无待完成的作业或考试。",
      };
    case "completed":
      return {
        kind: "filtered_empty",
        title: "暂无已完成任务",
        description:
          syncScope === "near"
            ? "当前为聚合临近口径，仅包含近期未完成项；点击「完整同步」可获取全部课程历史记录。"
            : "当前筛选条件下暂无已完成记录。",
      };
    case "all":
    default:
      return {
        kind: "filtered_empty",
        title: "当前暂无学习通任务",
        description:
          syncScope === "near"
            ? "已完成临近待办同步，当前无临近待处理项；可点击「完整同步」核对全部课程。"
            : "已完成全课程实时同步，当前暂无作业或考试任务。",
      };
  }
}

function applyTaskFilter(items: TaskItem[], filter: TaskFilterOption): TaskItem[] {
  if (filter === "all") {
    return items;
  }
  return items.filter((item) => item.status === filter);
}

export function TasksDetailPage({
  refreshKey = 0,
  onBack,
  onOpenAccountCenter,
}: TasksDetailPageProps) {
  const [filter, setFilter] = useState<TaskFilterOption>("all");
  const [accountStatus, setAccountStatus] =
    useState<AccountConnectionStatus>("unauthenticated");
  const [syncScope, setSyncScope] = useState<TaskSyncScope | null>(null);
  const [items, setItems] = useState<TaskItem[]>([]);
  const [pendingCount, setPendingCount] = useState<number | null>(null);
  const [overdueCount, setOverdueCount] = useState<number | null>(null);
  const [cacheGenerateTime, setCacheGenerateTime] = useState<string | null>(null);
  const [lastSyncedAt, setLastSyncedAt] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [busyMode, setBusyMode] = useState<TaskSyncScope | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    const timer = window.setInterval(() => setNowMs(Date.now()), 60_000);
    return () => window.clearInterval(timer);
  }, []);

  useEffect(() => {
    let active = true;
    void listAccountStates().then((res) => {
      if (!active || !res.data) return;
      const cx = res.data.find((acc) => acc.providerId === "chaoxing");
      if (cx) {
        setAccountStatus(cx.status);
      }
    });
    return () => {
      active = false;
    };
  }, [refreshKey]);

  useEffect(() => {
    let active = true;
    void listTasks({ filter }).then((res) => {
      if (!active) return;
      setSyncScope(res.data?.syncScope ?? null);
      setItems(res.data?.items ?? []);
      setPendingCount(res.data?.pendingCount ?? null);
      setOverdueCount(res.data?.overdueCount ?? null);
      setCacheGenerateTime(res.data?.cacheGenerateTime ?? null);
      setLastSyncedAt(res.data?.lastSyncedAt ?? null);
    });
    return () => {
      active = false;
    };
  }, [filter, refreshKey]);

  const handleRefresh = async (mode: TaskSyncScope) => {
    setBusyMode(mode);
    const res = await refreshTasks({ mode });
    setBusyMode(null);
    if (res.ok) {
      setAccountStatus("authenticated");
    } else if (res.code === "SESSION_EXPIRED") {
      setAccountStatus("expired");
    } else if (res.code === "UNAUTHENTICATED") {
      setAccountStatus("unauthenticated");
    }
    if (res.data) {
      setSyncScope(res.data.syncScope);
      setItems(applyTaskFilter(res.data.items, filter));
      setPendingCount(res.data.pendingCount);
      setOverdueCount(res.data.overdueCount);
      setCacheGenerateTime(res.data.cacheGenerateTime);
      setLastSyncedAt(res.data.lastSyncedAt);
    }
    setFeedback(res.message);
  };

  const staleNearCache =
    syncScope === "near" && isNearCacheStale(cacheGenerateTime, nowMs);
  const emptyView = resolveTasksEmptyView({
    accountStatus,
    syncScope,
    lastSyncedAt,
    filter,
  });

  return (
    <div className="tasks-detail">
      <div className="subpage-topbar">
        <button type="button" className="subpage-topbar__back" onClick={onBack}>
          <ArrowLeft size={18} strokeWidth={1.9} aria-hidden="true" />
          <span>返回功能</span>
        </button>

        <div className="tasks-topbar-actions">
          <button
            type="button"
            className="btn-secondary"
            onClick={() => handleRefresh("near")}
            disabled={busyMode !== null}
            data-testid="tasks-refresh-near"
          >
            <RefreshCw size={15} strokeWidth={1.8} aria-hidden="true" />
            <span>{busyMode === "near" ? "刷新中" : "快捷刷新"}</span>
          </button>

          <button
            type="button"
            className="btn-primary"
            onClick={() => handleRefresh("full")}
            disabled={busyMode !== null}
            data-testid="tasks-refresh-full"
          >
            <Layers size={15} strokeWidth={1.8} aria-hidden="true" />
            <span>{busyMode === "full" ? "完整同步中" : "完整同步"}</span>
          </button>
        </div>
      </div>

      <header className="page-header">
        <div>
          <h1 className="page-header__title">临近任务</h1>
          <p className="page-header__subtitle tabular">
            {syncScope === "full"
              ? `实时同步口径${lastSyncedAt ? `  上次同步 ${lastSyncedAt}` : ""}`
              : syncScope === "near"
                ? `临近待办聚合口径  数据更新于 ${cacheGenerateTime ?? "--"}（每 4 小时更新${staleNearCache ? "，当前缓存可能延迟" : ""}，请勿卡点）`
                : "聚合临近待办每 4 小时更新一次；点击「完整同步」遍历全部课程获取实时清单"}
          </p>
        </div>
      </header>

      <section className="tasks-metrics-strip" aria-label="任务统计">
        <div className="tasks-metric-pill">
          <span className="tasks-metric-pill__label">待完成</span>
          <strong className="tasks-metric-pill__value tabular">
            {pendingCount != null ? pendingCount : "--"}
          </strong>
        </div>
        <div className="tasks-metric-pill">
          <span className="tasks-metric-pill__label">已逾期</span>
          <strong className="tasks-metric-pill__value tabular">
            {overdueCount != null ? overdueCount : "--"}
          </strong>
        </div>
        <div className="tasks-metric-pill tasks-metric-pill--wide">
          <span className="tasks-metric-pill__label">数据口径</span>
          <strong className="tasks-metric-pill__text tabular">
            {syncScope === "full"
              ? "实时同步（全课程）"
              : syncScope === "near"
                ? `聚合缓存 ${cacheGenerateTime ?? "--"}`
                : "未同步（--）"}
          </strong>
        </div>
      </section>

      {feedback && (
        <div className="feedback-banner" role="status">
          <span>{feedback}</span>
          <button
            type="button"
            className="feedback-banner__close"
            onClick={() => setFeedback(null)}
          >
            关闭
          </button>
        </div>
      )}

      <div className="tasks-filter" role="tablist" aria-label="任务筛选">
        {FILTER_OPTIONS.map((option) => {
          const active = option.id === filter;
          return (
            <button
              key={option.id}
              type="button"
              role="tab"
              aria-selected={active}
              className={`tasks-filter__tab ${active ? "is-active" : ""}`}
              data-testid={`tasks-filter-${option.id}`}
              onClick={() => setFilter(option.id)}
            >
              {option.label}
            </button>
          );
        })}
      </div>

      <section className="tasks-panel" aria-label="任务清单">
        {items.length === 0 ? (
          <div
            className="tasks-empty"
            data-testid="tasks-empty-state"
            data-empty-kind={emptyView.kind}
          >
            <p className="tasks-empty__title">{emptyView.title}</p>
            <p className="tasks-empty__desc">{emptyView.description}</p>
            {(emptyView.kind === "unauthenticated" ||
              emptyView.kind === "expired") && (
              <button
                type="button"
                className="btn-primary"
                onClick={onOpenAccountCenter}
              >
                前往个人中心授权
              </button>
            )}
            {emptyView.kind === "unsynced" && (
              <div className="tasks-topbar-actions">
                <button
                  type="button"
                  className="btn-secondary"
                  disabled={busyMode !== null}
                  onClick={() => handleRefresh("near")}
                >
                  快捷刷新
                </button>
                <button
                  type="button"
                  className="btn-primary"
                  disabled={busyMode !== null}
                  onClick={() => handleRefresh("full")}
                >
                  完整同步
                </button>
              </div>
            )}
            {emptyView.kind === "filtered_empty" && (
              <div className="tasks-topbar-actions">
                {filter !== "all" && (
                  <button
                    type="button"
                    className="btn-secondary"
                    onClick={() => setFilter("all")}
                  >
                    查看全部任务
                  </button>
                )}
                {syncScope === "near" && (
                  <button
                    type="button"
                    className="btn-primary"
                    disabled={busyMode !== null}
                    onClick={() => handleRefresh("full")}
                  >
                    发起完整同步
                  </button>
                )}
              </div>
            )}
          </div>
        ) : (
          <ul className="tasks-list">
            {items.map((item) => {
              const shortDue = formatShortDeadline(item.dueAt);
              const liveCountdown = formatLiveCountdown(
                item.dueAt,
                item.status,
                nowMs
              );
              return (
                <li
                  key={item.id}
                  className={`tasks-list__item tasks-list__item--${item.status}`}
                >
                  <div className="tasks-list__main">
                    <div className="tasks-list__title-row">
                      <span className="tasks-list__type">
                        {getTaskEventTypeLabel(item.eventType)}
                      </span>
                      <span className="tasks-list__title">{item.title}</span>
                    </div>
                    <div className="tasks-list__meta tabular">
                      <span>{item.courseName ?? "课程 --"}</span>
                      <span>
                        {shortDue ? `${shortDue} 截止` : "截止时间 --"}
                      </span>
                      {liveCountdown && (
                        <span className="tasks-list__countdown">
                          {liveCountdown}
                        </span>
                      )}
                      {item.questionNum != null && (
                        <span>{item.questionNum} 题</span>
                      )}
                    </div>
                  </div>
                  <span
                    className={`tasks-list__badge tasks-list__badge--${item.status}`}
                  >
                    {getTaskStatusLabel(item.status)}
                  </span>
                </li>
              );
            })}
          </ul>
        )}
      </section>
    </div>
  );
}
