import { useEffect, useMemo, useRef, useState } from "react";
import { useSnapshotRequests } from "../../shared/useSnapshotRequests";
import {
  AlertTriangle,
  BookOpen,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  Clock,
  EyeOff,
  FolderX,
  Layers,
  ListChecks,
  LogIn,
  MoreHorizontal,
  RefreshCw,
  RotateCcw,
} from "lucide-react";
import { useViewportMode } from "../../platform/viewport";
import {
  EmptyStateCard,
  type EmptyStateAction,
} from "../../shared/EmptyStateCard";
import {
  FloatingNotice,
  type FloatingNoticeAction,
  type FloatingNoticeTone,
} from "../../shared/FloatingNotice";
import { InlineSyncProgress } from "../../shared/InlineSyncProgress";
import { ModalSheet } from "../../shared/ModalSheet";
import {
  invalidateMemorySnapshot,
  readMemorySnapshot,
  writeMemorySnapshot,
} from "../../shared/snapshotCache";
import { isSafeChaoxingActionUrl } from "../../shared/time";
import { useLiveClock } from "../../shared/useLiveClock";
import { listAccountStates } from "../account/api";
import type { AccountConnectionStatus } from "../account/types";
import {
  listTasks,
  openTaskActionUrl,
  refreshTasks,
  subscribeTasksSyncProgress,
  updateTaskIgnore,
} from "./api";
import {
  applyLocalIgnoreUpdate,
  countTaskViewStatuses,
  courseIdsByName,
  findTaskForIgnoredRule,
  getNextTaskDeadlineTransitionMs,
  groupPendingByUrgency,
  groupTasksByCourse,
  isCourseIgnoredByRules,
  isJustOverdueTask,
  normalizeTasksSnapshot,
  normalizeCourseKey,
  normalizeMatchText,
  resolveTasksEmptyView,
  resolveTaskViewStatus,
  TASKS_LOADING_EMPTY_VIEW,
  TASKS_SNAPSHOT_CACHE_KEY,
  TASKS_SUMMARY_CACHE_KEY,
} from "./taskViewUtils";
import {
  formatCompactCountdown,
  formatShortDeadline,
  formatSyncedAtShort,
  getTaskEventTypeLabel,
  getTaskStatusLabel,
  getTaskUrgency,
  isNearCacheStale,
} from "./timeUtils";
import type {
  IgnoredCourseRule,
  IgnoredTaskRule,
  TaskFilterOption,
  TaskItem,
  TasksListResponse,
  TasksSyncProgress,
  TaskSyncScope,
  TaskViewMode,
  UpdateTaskIgnoreInput,
} from "./types";
import "./tasks.css";

interface TasksDetailPageProps {
  refreshKey?: number;
  onBack: () => void;
  onOpenAccountCenter: () => void;
  /** 可选外部注入任务响应，便于精确验证分组、告警与忽略交互 */
  listOverride?: TasksListResponse | null;
  /** 可选覆盖学习通账号连接状态，便于确定性验证登录失效/未授权顶栏交互 */
  accountStatusOverride?: AccountConnectionStatus;
  /** 可选覆盖当前时间戳（毫秒），便于确定性验证 24h / 7天 紧迫度分桶 */
  nowMsOverride?: number;
  /** 可选覆盖任务跳转处理，默认经后端在应用内 WebView 打开 */
  onOpenTaskAction?: (item: TaskItem) => void | Promise<void>;
  /** 可选覆盖忽略规则更新回调 */
  onUpdateIgnore?: (input: UpdateTaskIgnoreInput) => void | Promise<void>;
}

const VIEW_MODE_STORAGE_KEY = "superwzbc.tasks.viewMode";

const FILTER_OPTIONS: readonly { id: TaskFilterOption; label: string }[] = [
  { id: "pending", label: "待完成" },
  { id: "overdue", label: "已逾期" },
  { id: "completed", label: "已完成" },
  { id: "ignored", label: "已忽略" },
];

// 空态解析为纯函数，统一放在 taskViewUtils.ts；此处保留再导出以兼容既有模块入口
export { resolveTasksEmptyView };
export type { TasksEmptyStateKind, TasksEmptyViewModel } from "./taskViewUtils";

function readStoredViewMode(): TaskViewMode {
  try {
    const raw = window.localStorage.getItem(VIEW_MODE_STORAGE_KEY);
    return raw === "course" ? "course" : "timeline";
  } catch {
    return "timeline";
  }
}

function writeStoredViewMode(mode: TaskViewMode): void {
  try {
    window.localStorage.setItem(VIEW_MODE_STORAGE_KEY, mode);
  } catch {
    // 忽略受限环境写入失败
  }
}

interface UndoActionState {
  label: string;
  input: UpdateTaskIgnoreInput;
}

const DEFAULT_LOAD_ERROR_MESSAGE = "读取本地任务列表失败";

export function TasksDetailPage({
  refreshKey = 0,
  onBack,
  onOpenAccountCenter,
  listOverride,
  accountStatusOverride,
  nowMsOverride,
  onOpenTaskAction,
  onUpdateIgnore,
}: TasksDetailPageProps) {
  const viewport = useViewportMode();
  const [filter, setFilter] = useState<TaskFilterOption>("pending");
  const [viewMode, setViewMode] = useState<TaskViewMode>(readStoredViewMode);
  const [noDeadlineCollapsed, setNoDeadlineCollapsed] = useState(false);

  const [accountStatus, setAccountStatus] =
    useState<AccountConnectionStatus | null>(
      accountStatusOverride ??
        (listOverride !== undefined ? "authenticated" : null)
    );
  const [snapshot, setSnapshot] = useState<TasksListResponse>(() => {
    if (listOverride !== undefined) {
      return normalizeTasksSnapshot(listOverride);
    }
    const cached = readMemorySnapshot<TasksListResponse>(
      TASKS_SNAPSHOT_CACHE_KEY, refreshKey
    );
    return normalizeTasksSnapshot(cached);
  });
  const [feedback, setFeedback] = useState<string | null>(null);
  const [feedbackTone, setFeedbackTone] = useState<FloatingNoticeTone>("info");
  const [syncProgress, setSyncProgress] = useState<TasksSyncProgress | null>(
    null
  );
  const [hasLoadError, setHasLoadError] = useState(false);
  const [loadErrorMessage, setLoadErrorMessage] = useState<string | null>(null);
  /** 首次读取本地任务列表是否已有结论（成功或失败）；有内存快照时首帧即为 true，不显示加载态 */
  const [hasResolvedList, setHasResolvedList] = useState(() => {
    if (listOverride !== undefined) return true;
    return (
      readMemorySnapshot<TasksListResponse>(
        TASKS_SNAPSHOT_CACHE_KEY,
        refreshKey
      ) != null
    );
  });
  const loadErrorRef = useRef<string | null>(null);
  const { mountedRef, busyMode, beginRead, runAction, reloadTick, reload } =
    useSnapshotRequests<TaskSyncScope | "ignore">();
  const [undoAction, setUndoAction] = useState<UndoActionState | null>(null);
  const [openingTaskId, setOpeningTaskId] = useState<string | null>(null);
  const [menuTask, setMenuTask] = useState<TaskItem | null>(null);
  const [syncMenuOpen, setSyncMenuOpen] = useState(false);
  const [popoverDirection, setPopoverDirection] = useState<"down" | "up">(
    "down"
  );
  const activePopoverRef = useRef<HTMLDivElement | null>(null);
  const syncPopoverRef = useRef<HTMLDivElement | null>(null);

  const updating = busyMode !== null;
  const hasTimedActiveTasks = useMemo(
    () =>
      snapshot.items.some(
        (item) => !item.ignored && item.status !== "completed" && Boolean(item.dueAt)
      ) || snapshot.syncScope === "near",
    [snapshot.items, snapshot.syncScope]
  );

  const liveNowMs = useLiveClock({
    intervalMs: 60_000,
    enabled: hasTimedActiveTasks,
    overrideMs: nowMsOverride,
  });
  const [boundaryNowMs, setBoundaryNowMs] = useState<number | null>(null);
  const nowMs =
    nowMsOverride !== undefined
      ? nowMsOverride
      : boundaryNowMs !== null
        ? Math.max(liveNowMs, boundaryNowMs)
        : liveNowMs;

  useEffect(() => {
    if (nowMsOverride !== undefined || !hasTimedActiveTasks || typeof window === "undefined") {
      return;
    }
    const nextDelay = getNextTaskDeadlineTransitionMs(snapshot.items, nowMs);
    if (nextDelay === null) return;
    const timer = window.setTimeout(() => {
      setBoundaryNowMs(Date.now());
    }, Math.max(50, nextDelay + 50));
    return () => window.clearTimeout(timer);
  }, [snapshot.items, nowMs, nowMsOverride, hasTimedActiveTasks]);

  useEffect(() => {
    if (!syncMenuOpen || viewport === "mobile") return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setSyncMenuOpen(false);
      }
    };
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (
        syncPopoverRef.current &&
        target &&
        !syncPopoverRef.current.contains(target)
      ) {
        setSyncMenuOpen(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    document.addEventListener("pointerdown", onPointerDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      document.removeEventListener("pointerdown", onPointerDown);
    };
  }, [syncMenuOpen, viewport]);

  useEffect(() => {
    if (!menuTask || viewport === "mobile") return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setMenuTask(null);
      }
    };
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (
        activePopoverRef.current &&
        target &&
        !activePopoverRef.current.contains(target)
      ) {
        setMenuTask(null);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    document.addEventListener("pointerdown", onPointerDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      document.removeEventListener("pointerdown", onPointerDown);
    };
  }, [menuTask, viewport]);

  useEffect(() => {
    if (accountStatusOverride !== undefined) {
      setAccountStatus(accountStatusOverride);
      return;
    }
    if (listOverride !== undefined) {
      setAccountStatus("authenticated");
      return;
    }
    let active = true;
    void listAccountStates().then((res) => {
      if (!active) return;
      const cx = res.data?.find((acc) => acc.providerId === "chaoxing");
      setAccountStatus(cx ? cx.status : "unauthenticated");
    });
    return () => {
      active = false;
    };
  }, [refreshKey, listOverride, accountStatusOverride]);

  useEffect(() => {
    if (listOverride !== undefined) {
      setSnapshot(normalizeTasksSnapshot(listOverride));
      setHasLoadError(false);
      setLoadErrorMessage(null);
      loadErrorRef.current = null;
      setHasResolvedList(true);
      return;
    }

    const isCurrent = beginRead();
    if (!isCurrent) return;
    void listTasks({ filter: "all_including_ignored" }).then((res) => {
      if (!isCurrent()) return;
      setHasResolvedList(true);
      if (!res.ok) {
        const message = res.message || DEFAULT_LOAD_ERROR_MESSAGE;
        loadErrorRef.current = message;
        setHasLoadError(true);
        setLoadErrorMessage(message);
        setUndoAction(null);
        setFeedbackTone("error");
        setFeedback(message);
        return;
      }
      setHasLoadError(false);
      setLoadErrorMessage(null);
      // 重试成功后收起上一条读取失败提示，避免残留过期错误
      if (loadErrorRef.current !== null) {
        loadErrorRef.current = null;
        setFeedback(null);
      }
      const next = normalizeTasksSnapshot(res.data);
      setSnapshot(next);
      writeMemorySnapshot(TASKS_SNAPSHOT_CACHE_KEY, next, refreshKey);
    });
  }, [refreshKey, listOverride, reloadTick, beginRead]);

  const handleChangeViewMode = (mode: TaskViewMode) => {
    setViewMode(mode);
    writeStoredViewMode(mode);
    setMenuTask(null);
  };

  /** 读取失败结论被后续成功操作覆盖后，同步清空错误态与错误文案 */
  const clearLoadError = () => {
    loadErrorRef.current = null;
    setHasLoadError(false);
    setLoadErrorMessage(null);
  };

  useEffect(() => {
    if (listOverride !== undefined) return;
    let cancelled = false;
    let unlisten: (() => void) | null = null;

    void subscribeTasksSyncProgress((payload) => {
      if (cancelled) return;
      if (payload.phase === "running") {
        setSyncProgress(payload);
      } else {
        setSyncProgress(null);
      }
    }).then((dispose) => {
      if (cancelled) {
        dispose();
      } else {
        unlisten = dispose;
      }
    });

    return () => {
      cancelled = true;
      if (unlisten) {
        unlisten();
      }
    };
  }, [listOverride]);

  const handleRefresh = (mode: TaskSyncScope) =>
    runAction(mode, async () => {
      setMenuTask(null);
      setSyncMenuOpen(false);
      setSyncProgress({
        mode,
        phase: "running",
        current: null,
        total: null,
        percent: mode === "full" ? 8 : null,
        message:
          mode === "full"
            ? "正在获取学习通在修课程列表…"
            : "正在连接学习通同步近期待办…",
      });
      try {
        const res = await refreshTasks({ mode });
        if (!mountedRef.current) return;
        setHasResolvedList(true);
        if (res.ok) {
          setAccountStatus("authenticated");
        } else if (res.code === "SESSION_EXPIRED") {
          setAccountStatus("expired");
        } else if (res.code === "UNAUTHENTICATED") {
          setAccountStatus("unauthenticated");
        }
        if (res.data) {
          const next = normalizeTasksSnapshot(res.data);
          setSnapshot(next);
          writeMemorySnapshot(TASKS_SNAPSHOT_CACHE_KEY, next, refreshKey);
          invalidateMemorySnapshot(TASKS_SUMMARY_CACHE_KEY);
        }
        if (
          res.ok ||
          res.data != null ||
          res.code === "SESSION_EXPIRED" ||
          res.code === "UNAUTHENTICATED"
        ) {
          clearLoadError();
        }
        setUndoAction(null);
        setFeedbackTone(res.ok ? "info" : "error");
        setFeedback(res.message);
      } finally {
        if (mountedRef.current) {
          setSyncProgress(null);
        }
      }
    });

  const handleOpenAction = async (item: TaskItem) => {
    if (!item.actionUrl) return;
    if (!isSafeChaoxingActionUrl(item.actionUrl)) {
      setUndoAction(null);
      setFeedbackTone("error");
      setFeedback("仅允许打开学习通官方域名（https://*.chaoxing.com）的任务链接");
      return;
    }
    if (onOpenTaskAction) {
      await onOpenTaskAction(item);
      return;
    }
    setOpeningTaskId(item.id);
    try {
      const res = await openTaskActionUrl({
        url: item.actionUrl,
        title: item.title,
      });
      if (!mountedRef.current) return;
      if (!res.ok) {
        setUndoAction(null);
        setFeedbackTone("error");
        setFeedback(res.message);
      }
    } finally {
      if (mountedRef.current) {
        setOpeningTaskId(null);
      }
    }
  };

  const handleIgnoreMutation = async (
    input: UpdateTaskIgnoreInput,
    undo: UndoActionState | null
  ) => {
    setMenuTask(null);
    if (onUpdateIgnore) {
      await onUpdateIgnore(input);
    }

    if (listOverride !== undefined) {
      const { next, message } = applyLocalIgnoreUpdate(snapshot, input);
      setSnapshot(next);
      setFeedbackTone("info");
      setFeedback(message);
      setUndoAction(undo);
      return;
    }

    await runAction("ignore", async () => {
      const res = await updateTaskIgnore(input);
      if (!mountedRef.current) return;
      setHasResolvedList(true);
      if (res.data) {
        const next = normalizeTasksSnapshot(res.data);
        setSnapshot(next);
        writeMemorySnapshot(TASKS_SNAPSHOT_CACHE_KEY, next, refreshKey);
        invalidateMemorySnapshot(TASKS_SUMMARY_CACHE_KEY);
      }
      if (res.ok || res.data != null) {
        clearLoadError();
      }
      setFeedbackTone(res.ok ? "info" : "error");
      setFeedback(res.message);
      setUndoAction(res.ok ? undo : null);
    });
  };

  const handleIgnoreSingleTask = (item: TaskItem) => {
    void handleIgnoreMutation(
      {
        action: "ignoreTask",
        taskId: item.id,
        title: item.title,
        courseId: item.courseId ?? null,
        courseName: item.courseName,
      },
      {
        label: "撤销",
        input: {
          action: "restoreTask",
          taskId: item.id,
          title: item.title,
        },
      }
    );
  };

  const handleIgnoreCourse = (params: {
    courseId?: string | null;
    courseName?: string | null;
  }) => {
    const courseKey = normalizeCourseKey(params.courseId, params.courseName);
    if (!courseKey) return;
    void handleIgnoreMutation(
      {
        action: "ignoreCourse",
        courseId: params.courseId ?? null,
        courseName: params.courseName ?? null,
      },
      {
        label: "撤销",
        input: {
          action: "restoreCourse",
          courseId: params.courseId ?? null,
          courseName: params.courseName ?? null,
          courseKey,
        },
      }
    );
  };

  const handleIgnoreAllOverdue = (overdueItems: TaskItem[]) => {
    const ids = overdueItems.map((item) => item.id);
    if (ids.length === 0) return;
    void handleIgnoreMutation(
      {
        action: "ignoreTasksBatch",
        taskIds: ids,
      },
      {
        label: "撤销",
        input: {
          action: "restoreTasksBatch",
          taskIds: ids,
        },
      }
    );
  };

  const handleRestoreCourse = (rule: IgnoredCourseRule) => {
    void handleIgnoreMutation(
      {
        action: "restoreCourse",
        courseKey: rule.key,
        courseId: rule.courseId ?? null,
        courseName: rule.courseName,
      },
      null
    );
  };

  const handleRestoreTask = (rule: IgnoredTaskRule) => {
    void handleIgnoreMutation(
      {
        action: "restoreTask",
        taskId: rule.taskId,
        title: rule.title,
      },
      null
    );
  };

  const {
    syncScope,
    items: allItems,
    cacheGenerateTime,
    lastSyncedAt,
    syncWarning,
  } = snapshot;
  const failedCourses = snapshot.failedCourses ?? 0;
  const ignoredCourses = snapshot.ignoredCourses ?? [];
  const ignoredTasks = snapshot.ignoredTasks ?? [];

  // 实时时钟跨过绝对截止时间 dueAt 时，即时将待完成任务动态归类至已逾期，确保列表与 Tab 计数一致；
  // 刚翻转为逾期且在 60 秒宽限期内的条目保持 pending，继续留在「待完成」原位
  const effectiveItems = useMemo(
    () =>
      allItems.map((item) => {
        const status = resolveTaskViewStatus(item, nowMs);
        return status === item.status ? item : { ...item, status };
      }),
    [allItems, nowMs]
  );

  const cachedById = useMemo(
    () => new Map(effectiveItems.map((item) => [item.id, item])),
    [effectiveItems]
  );

  const activePendingItems = useMemo(
    () =>
      effectiveItems.filter(
        (item) => !item.ignored && item.status === "pending"
      ),
    [effectiveItems]
  );
  const activeOverdueItems = useMemo(
    () =>
      effectiveItems.filter(
        (item) => !item.ignored && item.status === "overdue"
      ),
    [effectiveItems]
  );
  const activeCompletedItems = useMemo(
    () =>
      effectiveItems.filter(
        (item) => !item.ignored && item.status === "completed"
      ),
    [effectiveItems]
  );

  const hasSynced = lastSyncedAt !== null || syncScope !== null;

  // Tab 计数与首页任务卡共用同一纯函数口径（不含已忽略，含 60 秒宽限期内的刚逾期条目）
  const viewCounts = useMemo(
    () => countTaskViewStatuses(allItems, nowMs),
    [allItems, nowMs]
  );

  const tabCounts: Record<TaskFilterOption, number | null> = {
    pending: hasSynced || snapshot.pendingCount != null ? viewCounts.pending : null,
    overdue: hasSynced || snapshot.overdueCount != null ? viewCounts.overdue : null,
    completed: hasSynced || snapshot.completedCount != null ? viewCounts.completed : null,
    ignored:
      snapshot.ignoredCount != null
        ? snapshot.ignoredCount
        : ignoredCourses.length + ignoredTasks.length,
  };

  const currentTabItems = useMemo(() => {
    switch (filter) {
      case "pending":
        return activePendingItems;
      case "overdue":
        return activeOverdueItems;
      case "completed":
        return activeCompletedItems;
      case "ignored":
        return [];
    }
  }, [filter, activePendingItems, activeOverdueItems, activeCompletedItems]);

  const urgencyGroups = useMemo(
    () =>
      filter === "pending" && viewMode === "timeline"
        ? groupPendingByUrgency(activePendingItems, nowMs)
        : [],
    [filter, viewMode, activePendingItems, nowMs]
  );

  const courseIds = useMemo(
    () => courseIdsByName([...allItems, ...(snapshot.ignoredCourses ?? [])]),
    [allItems, snapshot.ignoredCourses]
  );
  const canIgnoreCourse = (item: TaskItem) =>
    Boolean(item.courseId || (item.courseName && courseIds.get(normalizeMatchText(item.courseName)) !== null));

  const courseGroups = useMemo(
    () =>
      filter !== "ignored" && viewMode === "course"
        ? groupTasksByCourse(currentTabItems, courseIds)
        : [],
    [filter, viewMode, currentTabItems, courseIds]
  );

  const hiddenCountByCourseKey = useMemo(() => {
    const counts = new Map<string, number>();
    for (const rule of ignoredCourses) {
      const matchedCount = allItems.filter((item) =>
        item.ignoredByCourse && isCourseIgnoredByRules(item.courseId, item.courseName, [rule])
      ).length;
      counts.set(rule.key, matchedCount);
    }
    return counts;
  }, [allItems, ignoredCourses]);

  const staleNearCache =
    syncScope === "near" && isNearCacheStale(cacheGenerateTime, nowMs);
  const formattedSyncedAt = formatSyncedAtShort(lastSyncedAt);
  const warningText =
    syncWarning ??
    (failedCourses > 0
      ? `最近一次完整同步有 ${failedCourses} 门在修课程拉取失败，部分任务可能未更新`
      : null);

  const effectiveAccountStatus: AccountConnectionStatus =
    accountStatus ?? "unauthenticated";
  const isExpired = accountStatus === "expired";
  const isUnauthenticated = accountStatus === "unauthenticated";
  const canSync = accountStatus === "authenticated" || accountStatus === "error";

  // 首次读取完成前展示加载态；读取失败且当前视图为空时展示独立错误态
  const emptyView = !hasResolvedList
    ? TASKS_LOADING_EMPTY_VIEW
    : resolveTasksEmptyView({
        accountStatus: effectiveAccountStatus,
        syncScope,
        lastSyncedAt,
        filter,
        hasLoadError,
        loadErrorMessage,
      });

  const nearestPendingDueShort = useMemo(() => {
    let bestMs = Number.POSITIVE_INFINITY;
    let bestIso: string | null = null;
    for (const item of activePendingItems) {
      if (!item.dueAt) continue;
      const ms = Date.parse(item.dueAt);
      if (Number.isFinite(ms) && ms < bestMs) {
        bestMs = ms;
        bestIso = item.dueAt;
      }
    }
    return bestIso ? formatShortDeadline(bestIso) : null;
  }, [activePendingItems]);

  const subtitleText =
    activePendingItems.length > 0
      ? nearestPendingDueShort
        ? `${activePendingItems.length} 项待完成 · 最近截止 ${nearestPendingDueShort}`
        : `${activePendingItems.length} 项待完成`
      : activeOverdueItems.length > 0
        ? `${activeOverdueItems.length} 项已逾期`
        : hasSynced
          ? "当前无待完成任务"
          : "同步学习通作业与考试";

  const syncStatusSummary =
    syncScope === "full"
      ? `实时同步（在修课程）${failedCourses > 0 ? ` · ${failedCourses} 门失败` : ""}${formattedSyncedAt ? ` · ${formattedSyncedAt}` : ""}${cacheGenerateTime ? ` · 聚合 ${cacheGenerateTime}` : ""}`
      : syncScope === "near"
        ? `快捷聚合口径 · 缓存 ${cacheGenerateTime ?? "--"}${staleNearCache ? "（可能延迟）" : ""}`
        : "尚未同步学习通任务";

  const hasIgnoredRules =
    ignoredCourses.length > 0 || ignoredTasks.length > 0;
  const isCurrentViewEmpty =
    filter === "ignored" ? !hasIgnoredRules : currentTabItems.length === 0;
  const showEmptyState = !hasResolvedList || isCurrentViewEmpty;

  const renderTaskRow = (item: TaskItem, hideCourseName: boolean) => {
    const shortDue = formatShortDeadline(item.dueAt);
    const compactCountdown = formatCompactCountdown(
      item.dueAt,
      item.status,
      nowMs
    );
    const urgency = getTaskUrgency(item, nowMs);
    const justOverdue = isJustOverdueTask(item, nowMs);
    const showRemainHint =
      !shortDue && item.status !== "completed" && Boolean(item.remainHint);
    const menuOpen = menuTask?.id === item.id;
    const deadlineText = justOverdue
      ? "已到截止时间"
      : shortDue
        ? `${shortDue} 截止`
        : showRemainHint
          ? `参考：${item.remainHint}（以页面为准）`
          : "无截止时间";
    const metaParts = [
      !hideCourseName ? (item.courseName ?? "未分类课程") : null,
      deadlineText,
    ].filter(Boolean);

    const rowBody = (
      <>
        <div className="tasks-row__main">
          <div className="tasks-row__title-row">
            <span className={`tasks-type tasks-type--${item.eventType}`}>
              {getTaskEventTypeLabel(item.eventType)}
            </span>
            <span className="tasks-row__title">{item.title}</span>
          </div>

          <div className="tasks-row__meta tabular">
            {metaParts.join(" · ")}
          </div>
        </div>

        <div className="tasks-row__side">
          {justOverdue ? (
            <span
              className="tasks-urgency tasks-urgency--just-overdue tabular"
              data-testid={`task-urgency-${item.id}`}
            >
              刚刚逾期
            </span>
          ) : compactCountdown ? (
            <span
              className={`tasks-urgency tasks-urgency--${urgency} tabular`}
              data-testid={`task-urgency-${item.id}`}
            >
              {compactCountdown}
            </span>
          ) : null}

          {item.actionUrl && (
            <ChevronRight
              size={15}
              strokeWidth={1.9}
              className="tasks-row__chevron"
              aria-hidden="true"
            />
          )}
        </div>
      </>
    );

    return (
      <li
        key={item.id}
        className={`tasks-row tasks-row--${item.status}${justOverdue ? " tasks-row--just-overdue" : ""}`}
        data-testid={`task-row-${item.id}`}
        data-urgency={urgency}
        data-just-overdue={justOverdue ? "true" : undefined}
      >
        {item.actionUrl ? (
          <button
            type="button"
            className="tasks-row__trigger"
            disabled={openingTaskId === item.id}
            data-testid={`task-action-btn-${item.id}`}
            aria-label={`${item.status === "completed" ? "查看" : "去完成"}：${item.title}`}
            onClick={() => void handleOpenAction(item)}
          >
            {rowBody}
          </button>
        ) : (
          <div className="tasks-row__trigger tasks-row__trigger--static">
            {rowBody}
          </div>
        )}

        <div
          className="tasks-more-wrap"
          ref={menuOpen && viewport === "desktop" ? activePopoverRef : null}
        >
          <button
            type="button"
            className={`tasks-row__more-btn ${menuOpen ? "is-open" : ""}`}
            aria-label={`更多操作：${item.title}`}
            aria-haspopup="menu"
            aria-expanded={menuOpen}
            disabled={updating}
            data-testid={`task-more-btn-${item.id}`}
            onClick={(event) => {
              if (menuOpen) {
                setMenuTask(null);
                return;
              }
              if (viewport === "desktop" && typeof window !== "undefined") {
                const rect = event.currentTarget.getBoundingClientRect();
                setPopoverDirection(
                  window.innerHeight - rect.bottom < 140 ? "up" : "down"
                );
              } else {
                setPopoverDirection("down");
              }
              setMenuTask(item);
            }}
          >
            <MoreHorizontal size={16} strokeWidth={1.9} aria-hidden="true" />
          </button>

          {menuOpen && viewport === "desktop" && (
            <div
              className={`tasks-popover${popoverDirection === "up" ? " tasks-popover--up" : ""}`}
              role="menu"
              data-testid={`task-menu-${item.id}`}
            >
              <button
                type="button"
                role="menuitem"
                className="tasks-popover__item"
                disabled={updating}
                data-testid={`task-ignore-one-${item.id}`}
                onClick={() => handleIgnoreSingleTask(item)}
              >
                <EyeOff size={14} strokeWidth={1.8} aria-hidden="true" />
                <span>忽略此任务</span>
              </button>

              {canIgnoreCourse(item) && (
                <button
                  type="button"
                  role="menuitem"
                  className="tasks-popover__item"
                  disabled={updating}
                  data-testid={`task-ignore-course-${item.id}`}
                  onClick={() =>
                    handleIgnoreCourse({
                      courseId: item.courseId,
                      courseName: item.courseName,
                    })
                  }
                >
                  <FolderX size={14} strokeWidth={1.8} aria-hidden="true" />
                  <span>
                    忽略「{item.courseName ?? item.courseId}」全部任务
                  </span>
                </button>
              )}
            </div>
          )}
        </div>
      </li>
    );
  };

  return (
    <div className="tasks-detail">
      <header className="subpage-topbar">
        <button
          type="button"
          className="subpage-topbar__back"
          onClick={onBack}
          data-testid="subpage-back-btn"
        >
          <ChevronLeft size={18} strokeWidth={2} aria-hidden="true" />
          <span>功能</span>
        </button>

        <h1 className="subpage-topbar__title">临近任务</h1>

        <div
          className="subpage-topbar__right"
          ref={syncMenuOpen && viewport === "desktop" ? syncPopoverRef : null}
        >
          {canSync && (
            <>
              <button
                type="button"
                className="subpage-topbar__action"
                onClick={() => setSyncMenuOpen((prev) => !prev)}
                disabled={updating}
                aria-haspopup="menu"
                aria-expanded={syncMenuOpen}
                data-testid="tasks-sync-trigger"
              >
                <RefreshCw size={14} strokeWidth={1.9} aria-hidden="true" />
                <span>
                  {busyMode === "near" || busyMode === "full" ? "同步中" : "同步"}
                </span>
              </button>

              {syncMenuOpen && viewport === "desktop" && (
                <div
                  className="tasks-popover tasks-sync-popover"
                  role="menu"
                  data-testid="tasks-sync-menu"
                >
                  <button
                    type="button"
                    role="menuitem"
                    className="tasks-popover__item"
                    disabled={updating}
                    data-testid="tasks-refresh-near"
                    onClick={() => handleRefresh("near")}
                  >
                    <RefreshCw size={14} strokeWidth={1.8} aria-hidden="true" />
                    <span>快捷刷新</span>
                  </button>

                  <button
                    type="button"
                    role="menuitem"
                    className="tasks-popover__item"
                    disabled={updating}
                    data-testid="tasks-refresh-full"
                    onClick={() => handleRefresh("full")}
                  >
                    <Layers size={14} strokeWidth={1.8} aria-hidden="true" />
                    <span>完整同步</span>
                  </button>

                  <div
                    className="tasks-sync-meta tabular"
                    data-testid="tasks-sync-status"
                  >
                    {syncStatusSummary}
                  </div>
                </div>
              )}
            </>
          )}

          {isExpired && (
            <button
              type="button"
              className="subpage-topbar__action subpage-topbar__action--primary"
              onClick={onOpenAccountCenter}
              data-testid="tasks-reauth-btn"
            >
              <LogIn size={14} strokeWidth={1.9} aria-hidden="true" />
              <span>重新授权</span>
            </button>
          )}

          {isUnauthenticated && allItems.length > 0 && (
            <button
              type="button"
              className="subpage-topbar__action"
              onClick={onOpenAccountCenter}
              data-testid="tasks-auth-btn"
            >
              <LogIn size={14} strokeWidth={1.9} aria-hidden="true" />
              <span>去授权</span>
            </button>
          )}
        </div>
      </header>

      <p className="subpage-subtitle tabular" data-testid="tasks-subtitle">
        {subtitleText}
      </p>

      {syncProgress && syncProgress.phase === "running" && (
        <InlineSyncProgress
          message={syncProgress.message}
          percent={syncProgress.percent}
          counterLabel={
            syncProgress.current != null &&
            syncProgress.total != null &&
            syncProgress.total > 0
              ? `${syncProgress.current}/${syncProgress.total} 门`
              : null
          }
          testId="tasks-sync-progress"
        />
      )}

      {isExpired && allItems.length > 0 && (
        <div
          className="tasks-warning-banner"
          role="status"
          data-testid="tasks-expired-banner"
        >
          <div className="tasks-warning-banner__content">
            <AlertTriangle size={16} strokeWidth={1.9} aria-hidden="true" />
            <span>
              学习通会话已失效，当前展示为本地缓存数据，重新授权后可继续同步
            </span>
          </div>
        </div>
      )}

      {!isExpired && warningText && (
        <div
          className="tasks-warning-banner"
          role="status"
          data-testid="tasks-sync-warning"
        >
          <div className="tasks-warning-banner__content">
            <AlertTriangle size={16} strokeWidth={1.9} aria-hidden="true" />
            <span>{warningText}</span>
          </div>
          {canSync && (
            <button
              type="button"
              className="tasks-warning-banner__retry"
              disabled={updating}
              onClick={() => handleRefresh("full")}
            >
              重新同步
            </button>
          )}
        </div>
      )}

      <FloatingNotice
        message={feedback}
        tone={hasLoadError || feedbackTone === "error" ? "error" : "info"}
        actions={[
          ...(hasLoadError
            ? [
                {
                  label: "重试",
                  disabled: updating,
                  onClick: () => {
                    setFeedback(null);
                    reload();
                  },
                } satisfies FloatingNoticeAction,
              ]
            : []),
          ...(undoAction
            ? [
                {
                  label: undoAction.label,
                  disabled: updating,
                  testId: "tasks-feedback-undo",
                  onClick: () =>
                    void handleIgnoreMutation(undoAction.input, null),
                } satisfies FloatingNoticeAction,
              ]
            : []),
        ]}
        onClose={() => {
          setFeedback(null);
          setUndoAction(null);
        }}
      />

      <div className="tasks-toolbar">
        <div className="tasks-filter" role="tablist" aria-label="任务状态筛选">
          {FILTER_OPTIONS.map((option) => {
            const active = option.id === filter;
            const count = tabCounts[option.id];
            const showCount =
              count != null && (option.id !== "ignored" || count > 0);
            return (
              <button
                key={option.id}
                type="button"
                role="tab"
                aria-selected={active}
                className={`tasks-filter__tab ${active ? "is-active" : ""}`}
                data-testid={`tasks-filter-${option.id}`}
                onClick={() => {
                  setFilter(option.id);
                  setMenuTask(null);
                }}
              >
                <span>{option.label}</span>
                {showCount && (
                  <span
                    className="tasks-filter__count tabular"
                    data-testid={`tasks-filter-count-${option.id}`}
                  >
                    {count}
                  </span>
                )}
              </button>
            );
          })}
        </div>

        {filter !== "ignored" && (
          <div
            className="tasks-view-switch"
            role="group"
            aria-label="列表组织方式"
            data-testid="tasks-view-switch"
          >
            <button
              type="button"
              className={`tasks-view-switch__btn ${viewMode === "timeline" ? "is-active" : ""}`}
              aria-pressed={viewMode === "timeline"}
              data-testid="tasks-view-timeline"
              onClick={() => handleChangeViewMode("timeline")}
            >
              <Clock size={13} strokeWidth={1.9} aria-hidden="true" />
              <span>按时间</span>
            </button>
            <button
              type="button"
              className={`tasks-view-switch__btn ${viewMode === "course" ? "is-active" : ""}`}
              aria-pressed={viewMode === "course"}
              data-testid="tasks-view-course"
              onClick={() => handleChangeViewMode("course")}
            >
              <BookOpen size={13} strokeWidth={1.9} aria-hidden="true" />
              <span>按课程</span>
            </button>
          </div>
        )}
      </div>

      <section className="tasks-content" aria-label="任务清单">
        {showEmptyState ? (
          (() => {
            const emptyActions: EmptyStateAction[] = [];
            if (emptyView.kind === "load_error") {
              emptyActions.push({
                label: "重试",
                disabled: updating,
                testId: "tasks-empty-retry",
                showChevron: false,
                onClick: () => reload(),
              });
            } else if (emptyView.kind === "unauthenticated") {
              emptyActions.push({
                label: "前往个人中心授权",
                onClick: onOpenAccountCenter,
              });
            } else if (emptyView.kind === "unsynced") {
              emptyActions.push(
                {
                  label: "快捷刷新",
                  variant: "ghost",
                  disabled: updating,
                  onClick: () => handleRefresh("near"),
                },
                {
                  label: "完整同步",
                  variant: "primary",
                  disabled: updating,
                  showChevron: false,
                  onClick: () => handleRefresh("full"),
                }
              );
            } else if (emptyView.kind === "filtered_empty") {
              if (filter !== "pending" && (tabCounts.pending ?? 0) > 0) {
                emptyActions.push({
                  label: `查看待完成（${tabCounts.pending}）`,
                  variant: "ghost",
                  onClick: () => setFilter("pending"),
                });
              }
              if (filter === "pending" && (tabCounts.overdue ?? 0) > 0) {
                emptyActions.push({
                  label: `查看已逾期（${tabCounts.overdue}）`,
                  variant: "ghost",
                  onClick: () => setFilter("overdue"),
                });
              }
              if (filter !== "ignored" && (tabCounts.ignored ?? 0) > 0) {
                emptyActions.push({
                  label: `管理已忽略（${tabCounts.ignored}）`,
                  variant: "ghost",
                  onClick: () => setFilter("ignored"),
                });
              }
              if (syncScope === "near" && canSync) {
                emptyActions.push({
                  label: "发起完整同步",
                  variant: "primary",
                  disabled: updating,
                  showChevron: false,
                  onClick: () => handleRefresh("full"),
                });
              }
            }

            const emptyIcon =
              emptyView.kind === "load_error" ? (
                <AlertTriangle size={17} strokeWidth={1.9} />
              ) : emptyView.kind === "unauthenticated" ? (
                <LogIn size={17} strokeWidth={1.8} />
              ) : emptyView.kind === "unsynced" ? (
                <RefreshCw size={17} strokeWidth={1.8} />
              ) : (
                <ListChecks size={17} strokeWidth={1.8} />
              );

            return (
              <EmptyStateCard
                tone={emptyView.kind === "load_error" ? "error" : "surface"}
                role={emptyView.kind === "load_error" ? "alert" : undefined}
                icon={emptyIcon}
                title={emptyView.title}
                description={emptyView.description}
                actions={emptyActions}
                testId="tasks-empty-state"
                dataEmptyKind={emptyView.kind}
              />
            );
          })()
        ) : filter === "ignored" ? (
          <div className="tasks-groups" data-testid="tasks-ignored-view">
            {ignoredCourses.length > 0 && (
              <div
                className="tasks-group"
                data-testid="tasks-ignored-courses-section"
              >
                <div className="tasks-group__header">
                  <h2 className="tasks-group__title">
                    <span>已忽略课程</span>
                    <span className="tasks-group__count tabular">
                      {ignoredCourses.length}
                    </span>
                  </h2>
                </div>

                <ul className="tasks-group__card">
                  {ignoredCourses.map((rule) => {
                    const hiddenCount =
                      hiddenCountByCourseKey.get(rule.key) ?? 0;
                    return (
                      <li
                        key={rule.key}
                        className="tasks-row tasks-row--ignored"
                        data-testid={`ignored-course-row-${rule.key}`}
                      >
                        <div className="tasks-row__main">
                          <div className="tasks-row__title-row">
                            <span className="tasks-type tasks-type--course">
                              课程
                            </span>
                            <span className="tasks-row__title">
                              {rule.courseName}
                            </span>
                          </div>
                          <div className="tasks-row__meta tabular">
                            <span>完整同步时自动跳过</span>
                            {hiddenCount > 0 && (
                              <span>当前缓存已屏蔽 {hiddenCount} 项</span>
                            )}
                          </div>
                        </div>

                        <div className="tasks-row__side">
                          <button
                            type="button"
                            className="tasks-restore-btn"
                            disabled={updating}
                            data-testid={`restore-course-btn-${rule.key}`}
                            onClick={() => handleRestoreCourse(rule)}
                          >
                            <RotateCcw
                              size={13}
                              strokeWidth={1.9}
                              aria-hidden="true"
                            />
                            <span>恢复课程</span>
                          </button>
                        </div>
                      </li>
                    );
                  })}
                </ul>
              </div>
            )}

            {ignoredTasks.length > 0 && (
              <div
                className="tasks-group"
                data-testid="tasks-ignored-tasks-section"
              >
                <div className="tasks-group__header">
                  <h2 className="tasks-group__title">
                    <span>已忽略任务</span>
                    <span className="tasks-group__count tabular">
                      {ignoredTasks.length}
                    </span>
                  </h2>
                </div>

                <ul className="tasks-group__card">
                  {ignoredTasks.map((rule) => {
                    const cached = findTaskForIgnoredRule(
                      rule,
                      effectiveItems,
                      cachedById
                    );
                    const shortDue = cached
                      ? formatShortDeadline(cached.dueAt)
                      : null;
                    const courseAlsoIgnored = cached
                      ? Boolean(cached.ignoredByCourse)
                      : isCourseIgnoredByRules(
                          rule.courseId ?? null,
                          rule.courseName,
                          ignoredCourses
                        );

                    return (
                      <li
                        key={rule.taskId}
                        className="tasks-row tasks-row--ignored"
                        data-testid={`ignored-task-row-${rule.taskId}`}
                      >
                        <div className="tasks-row__main">
                          <div className="tasks-row__title-row">
                            <span
                              className={`tasks-type tasks-type--${cached?.eventType ?? "other"}`}
                            >
                              {getTaskEventTypeLabel(
                                cached?.eventType ?? "other"
                              )}
                            </span>
                            <span className="tasks-row__title">
                              {cached?.title ?? rule.title}
                            </span>
                          </div>
                          <div className="tasks-row__meta tabular">
                            <span>
                              {cached?.courseName ??
                                rule.courseName ??
                                "未分类课程"}
                            </span>
                            {cached && (
                              <span>{getTaskStatusLabel(cached.status)}</span>
                            )}
                            {shortDue && <span>{shortDue} 截止</span>}
                            {courseAlsoIgnored && <span>所属课程已忽略</span>}
                          </div>
                        </div>

                        <div className="tasks-row__side">
                          <button
                            type="button"
                            className="tasks-restore-btn"
                            disabled={updating}
                            data-testid={`restore-task-btn-${rule.taskId}`}
                            onClick={() => handleRestoreTask(rule)}
                          >
                            <RotateCcw
                              size={13}
                              strokeWidth={1.9}
                              aria-hidden="true"
                            />
                            <span>恢复</span>
                          </button>
                        </div>
                      </li>
                    );
                  })}
                </ul>
              </div>
            )}
          </div>
        ) : (
          <div className="tasks-groups">
            {filter === "overdue" && activeOverdueItems.length > 0 && (
              <div className="tasks-overdue-bar">
                <span className="tasks-overdue-bar__text tabular">
                  共 {activeOverdueItems.length} 项已逾期任务，不再补交的条目可批量忽略
                </span>
                <button
                  type="button"
                  className="tasks-overdue-bar__btn"
                  disabled={updating}
                  data-testid="tasks-ignore-all-overdue"
                  onClick={() => handleIgnoreAllOverdue(activeOverdueItems)}
                >
                  <EyeOff size={13} strokeWidth={1.9} aria-hidden="true" />
                  <span>一键忽略全部已逾期</span>
                </button>
              </div>
            )}

            {viewMode === "course" ? (
              courseGroups.map((group) => (
                <div
                  key={group.key}
                  className="tasks-group"
                  data-testid={`tasks-course-group-${group.key}`}
                >
                  <div className="tasks-group__header">
                    <h2 className="tasks-group__title">
                      <span>{group.courseName}</span>
                      <span className="tasks-group__count tabular">
                        {group.items.length}
                      </span>
                    </h2>

                    {group.canIgnoreCourse && (
                      <button
                        type="button"
                        className="tasks-group__action"
                        disabled={updating}
                        data-testid={`ignore-course-btn-${group.key}`}
                        onClick={() =>
                          handleIgnoreCourse({
                            courseId: group.courseId,
                            courseName: group.courseName,
                          })
                        }
                      >
                        <FolderX
                          size={13}
                          strokeWidth={1.8}
                          aria-hidden="true"
                        />
                        <span>忽略此课程</span>
                      </button>
                    )}
                  </div>

                  <ul className="tasks-group__card">
                    {group.items.map((item) => renderTaskRow(item, true))}
                  </ul>
                </div>
              ))
            ) : filter === "pending" ? (
              urgencyGroups.map((group) => {
                const collapsed =
                  group.collapsible && noDeadlineCollapsed;
                return (
                  <div
                    key={group.id}
                    className="tasks-group"
                    data-testid={`tasks-group-${group.id}`}
                  >
                    <div className="tasks-group__header">
                      <h2 className="tasks-group__title">
                        <span>{group.title}</span>
                        <span className="tasks-group__count tabular">
                          {group.items.length}
                        </span>
                      </h2>

                      {group.collapsible && (
                        <button
                          type="button"
                          className="tasks-group__action"
                          aria-expanded={!collapsed}
                          data-testid="tasks-toggle-no-deadline"
                          onClick={() =>
                            setNoDeadlineCollapsed((prev) => !prev)
                          }
                        >
                          <span>{collapsed ? "展开" : "收起"}</span>
                          {collapsed ? (
                            <ChevronDown
                              size={14}
                              strokeWidth={1.8}
                              aria-hidden="true"
                            />
                          ) : (
                            <ChevronUp
                              size={14}
                              strokeWidth={1.8}
                              aria-hidden="true"
                            />
                          )}
                        </button>
                      )}
                    </div>

                    {!collapsed && (
                      <ul className="tasks-group__card">
                        {group.items.map((item) => renderTaskRow(item, false))}
                      </ul>
                    )}
                  </div>
                );
              })
            ) : (
              <div className="tasks-group">
                <ul className="tasks-group__card">
                  {currentTabItems.map((item) => renderTaskRow(item, false))}
                </ul>
              </div>
            )}
          </div>
        )}
      </section>

      <p className="tasks-footnote">来源：学习通作业与考试</p>

      <ModalSheet
        open={Boolean(syncMenuOpen && viewport === "mobile")}
        onClose={() => setSyncMenuOpen(false)}
        disableDismiss={busyMode === "near" || busyMode === "full"}
        ariaLabel="同步学习通任务"
        panelTestId="tasks-sync-menu"
        variant="sheet"
      >
        <div className="tasks-sheet__head">
          <p className="tasks-sheet__title">同步学习通任务</p>
          <p
            className="tasks-sheet__subtitle tabular"
            data-testid="tasks-sync-status"
          >
            {syncStatusSummary}
          </p>
        </div>

        <div className="tasks-sheet__actions">
          <button
            type="button"
            className="tasks-sheet__btn"
            disabled={updating}
            data-testid="tasks-refresh-near"
            onClick={() => handleRefresh("near")}
          >
            <RefreshCw size={16} strokeWidth={1.8} aria-hidden="true" />
            <span>快捷刷新（临近聚合）</span>
          </button>

          <button
            type="button"
            className="tasks-sheet__btn"
            disabled={updating}
            data-testid="tasks-refresh-full"
            onClick={() => handleRefresh("full")}
          >
            <Layers size={16} strokeWidth={1.8} aria-hidden="true" />
            <span>完整同步（遍历在修课程）</span>
          </button>

          <button
            type="button"
            className="tasks-sheet__cancel"
            disabled={updating}
            onClick={() => setSyncMenuOpen(false)}
          >
            取消
          </button>
        </div>
      </ModalSheet>

      <ModalSheet
        open={Boolean(menuTask && viewport === "mobile")}
        onClose={() => setMenuTask(null)}
        disableDismiss={busyMode === "ignore"}
        ariaLabel="任务操作菜单"
        backdropClassName="tasks-sheet-backdrop"
        panelClassName="tasks-sheet"
        panelTestId="tasks-mobile-sheet"
      >
        {menuTask && (
          <>
            <div className="tasks-sheet__head">
              <p className="tasks-sheet__title">{menuTask.title}</p>
              {menuTask.courseName && (
                <p className="tasks-sheet__subtitle">{menuTask.courseName}</p>
              )}
            </div>

            <div className="tasks-sheet__actions">
              <button
                type="button"
                className="tasks-sheet__btn"
                disabled={updating}
                data-testid={`task-ignore-one-${menuTask.id}`}
                onClick={() => handleIgnoreSingleTask(menuTask)}
              >
                <EyeOff size={16} strokeWidth={1.8} aria-hidden="true" />
                <span>忽略此任务</span>
              </button>

              {canIgnoreCourse(menuTask) && (
                <button
                  type="button"
                  className="tasks-sheet__btn"
                  disabled={updating}
                  data-testid={`task-ignore-course-${menuTask.id}`}
                  onClick={() =>
                    handleIgnoreCourse({
                      courseId: menuTask.courseId,
                      courseName: menuTask.courseName,
                    })
                  }
                >
                  <FolderX size={16} strokeWidth={1.8} aria-hidden="true" />
                  <span>
                    忽略「{menuTask.courseName ?? menuTask.courseId}」全部任务
                  </span>
                </button>
              )}

              <button
                type="button"
                className="tasks-sheet__cancel"
                disabled={updating}
                onClick={() => setMenuTask(null)}
              >
                取消
              </button>
            </div>
          </>
        )}
      </ModalSheet>
    </div>
  );
}
