import { useEffect, useState } from "react";
import { ArrowLeft, Layers, RefreshCw } from "lucide-react";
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
  onBack: () => void;
  onOpenAccountCenter: () => void;
}

const FILTER_OPTIONS: readonly { id: TaskFilterOption; label: string }[] = [
  { id: "all", label: "全部" },
  { id: "pending", label: "待完成" },
  { id: "overdue", label: "已逾期" },
  { id: "completed", label: "已完成" },
];

export function TasksDetailPage({
  onBack,
  onOpenAccountCenter,
}: TasksDetailPageProps) {
  const [filter, setFilter] = useState<TaskFilterOption>("all");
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
  }, [filter]);

  const handleRefresh = async (mode: TaskSyncScope) => {
    setBusyMode(mode);
    const res = await refreshTasks({ mode });
    setBusyMode(null);
    if (res.data) {
      setSyncScope(res.data.syncScope);
      setItems(res.data.items);
      setPendingCount(res.data.pendingCount);
      setOverdueCount(res.data.overdueCount);
      setCacheGenerateTime(res.data.cacheGenerateTime);
      setLastSyncedAt(res.data.lastSyncedAt);
    }
    setFeedback(res.message);
  };

  const staleNearCache =
    syncScope === "near" && isNearCacheStale(cacheGenerateTime, nowMs);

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
          <div className="tasks-empty">
            <p className="tasks-empty__title">暂无学习通任务数据</p>
            <p className="tasks-empty__desc">
              在个人中心通过 WebView 授权登录学习通后，可获取每 4 小时更新的临近待办或发起完整实时同步；倒计时均按绝对截止时间本地计算。
            </p>
            <button
              type="button"
              className="btn-primary"
              onClick={onOpenAccountCenter}
            >
              前往个人中心授权
            </button>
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
