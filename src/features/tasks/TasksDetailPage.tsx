import { useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  ArrowLeft,
  BookOpen,
  ChevronDown,
  ChevronUp,
  Clock,
  ExternalLink,
  EyeOff,
  FolderX,
  Layers,
  LogIn,
  MoreHorizontal,
  RefreshCw,
  RotateCcw,
} from "lucide-react";
import { useViewportMode } from "../../platform/viewport";
import { listAccountStates } from "../account/api";
import type { AccountConnectionStatus } from "../account/types";
import {
  listTasks,
  openTaskActionUrl,
  refreshTasks,
  updateTaskIgnore,
} from "./api";
import {
  applyLocalIgnoreUpdate,
  groupPendingByUrgency,
  groupTasksByCourse,
  isCourseIgnoredByRules,
  normalizeCourseKey,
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
  filter: TaskFilterOption | "all";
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
          "账号会话已就绪，点击下方按钮即可快速拉取临近待办，或发起本学期在修课程完整实时同步。",
      };
    }

    return {
      kind: "unauthenticated",
      title: "暂无学习通任务数据",
      description:
        "在个人中心通过 WebView 授权登录学习通后，可获取每 4 小时更新的临近待办或发起本学期在修课程完整实时同步；倒计时均按绝对截止时间本地计算。",
    };
  }

  switch (filter) {
    case "overdue":
      return {
        kind: "filtered_empty",
        title: "暂无已逾期任务",
        description: "当前没有需要关注的已逾期学习通作业或考试。",
      };
    case "pending":
      return {
        kind: "filtered_empty",
        title: "暂无待完成任务",
        description:
          syncScope === "near"
            ? "当前临近待办均已处理完毕；如需核对本学期在修课程，可发起完整同步。"
            : "当前本学期在修课程下均无待完成的作业或考试。",
      };
    case "completed":
      return {
        kind: "filtered_empty",
        title: "暂无已完成任务",
        description:
          syncScope === "near"
            ? "当前为聚合临近口径，仅包含近期未完成项；点击「完整同步」可获取本学期在修课程已完成记录。"
            : "当前筛选条件下暂无已完成记录。",
      };
    case "ignored":
      return {
        kind: "filtered_empty",
        title: "暂无已忽略内容",
        description:
          "在任意任务右侧点击「⋯」或在「按课程」视图中，可忽略选做题、调查表或无需处理的整门课程。",
      };
    case "all":
    default:
      return {
        kind: "filtered_empty",
        title: "当前暂无学习通任务",
        description:
          syncScope === "near"
            ? "已完成临近待办同步，当前无临近待处理项；可点击「完整同步」核对本学期在修课程。"
            : "已完成本学期在修课程实时同步，当前暂无作业或考试任务。",
      };
  }
}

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

function createEmptyListResponse(): TasksListResponse {
  return {
    syncScope: null,
    items: [],
    pendingCount: null,
    overdueCount: null,
    completedCount: null,
    ignoredCount: 0,
    ignoredCourses: [],
    ignoredTasks: [],
    cacheGenerateTime: null,
    lastSyncedAt: null,
    failedCourses: 0,
    syncWarning: null,
  };
}

function normalizeSnapshot(
  raw: TasksListResponse | null | undefined
): TasksListResponse {
  if (!raw) return createEmptyListResponse();
  return {
    ...raw,
    items: raw.items ?? [],
    ignoredCourses: raw.ignoredCourses ?? [],
    ignoredTasks: raw.ignoredTasks ?? [],
    failedCourses: raw.failedCourses ?? 0,
    syncWarning: raw.syncWarning ?? null,
  };
}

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
  const [snapshot, setSnapshot] = useState<TasksListResponse>(() =>
    normalizeSnapshot(listOverride)
  );
  const [feedback, setFeedback] = useState<string | null>(null);
  const [undoAction, setUndoAction] = useState<UndoActionState | null>(null);
  const [busyMode, setBusyMode] = useState<TaskSyncScope | null>(null);
  const [mutatingIgnore, setMutatingIgnore] = useState(false);
  const [openingTaskId, setOpeningTaskId] = useState<string | null>(null);
  const [menuTask, setMenuTask] = useState<TaskItem | null>(null);
  const [liveNowMs, setLiveNowMs] = useState(() => Date.now());
  const activePopoverRef = useRef<HTMLDivElement | null>(null);

  const nowMs = nowMsOverride ?? liveNowMs;

  useEffect(() => {
    if (nowMsOverride !== undefined) return;
    const timer = window.setInterval(() => setLiveNowMs(Date.now()), 60_000);
    return () => window.clearInterval(timer);
  }, [nowMsOverride]);

  useEffect(() => {
    if (!menuTask) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setMenuTask(null);
      }
    };
    const onPointerDown = (event: PointerEvent) => {
      if (viewport === "mobile") return;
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
      setSnapshot(normalizeSnapshot(listOverride));
      return;
    }

    let active = true;
    void listTasks({ filter: "all_including_ignored" }).then((res) => {
      if (!active) return;
      setSnapshot(normalizeSnapshot(res.data));
    });
    return () => {
      active = false;
    };
  }, [refreshKey, listOverride]);

  const handleChangeViewMode = (mode: TaskViewMode) => {
    setViewMode(mode);
    writeStoredViewMode(mode);
    setMenuTask(null);
  };

  const handleRefresh = async (mode: TaskSyncScope) => {
    setBusyMode(mode);
    setMenuTask(null);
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
      setSnapshot(normalizeSnapshot(res.data));
    }
    setUndoAction(null);
    setFeedback(res.message);
  };

  const handleOpenAction = async (item: TaskItem) => {
    if (!item.actionUrl) return;
    if (onOpenTaskAction) {
      await onOpenTaskAction(item);
      return;
    }
    setOpeningTaskId(item.id);
    const res = await openTaskActionUrl({
      url: item.actionUrl,
      title: item.title,
    });
    setOpeningTaskId(null);
    if (!res.ok) {
      setUndoAction(null);
      setFeedback(res.message);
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
      setFeedback(message);
      setUndoAction(undo);
      return;
    }

    setMutatingIgnore(true);
    const res = await updateTaskIgnore(input);
    setMutatingIgnore(false);
    if (res.data) {
      setSnapshot(normalizeSnapshot(res.data));
    }
    setFeedback(res.message);
    setUndoAction(res.ok ? undo : null);
  };

  const handleIgnoreSingleTask = (item: TaskItem) => {
    void handleIgnoreMutation(
      {
        action: "ignoreTask",
        taskId: item.id,
        title: item.title,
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

  const cachedById = useMemo(
    () => new Map(allItems.map((item) => [item.id, item])),
    [allItems]
  );

  const activePendingItems = useMemo(
    () => allItems.filter((item) => !item.ignored && item.status === "pending"),
    [allItems]
  );
  const activeOverdueItems = useMemo(
    () => allItems.filter((item) => !item.ignored && item.status === "overdue"),
    [allItems]
  );
  const activeCompletedItems = useMemo(
    () =>
      allItems.filter((item) => !item.ignored && item.status === "completed"),
    [allItems]
  );

  const hasSynced = lastSyncedAt !== null || syncScope !== null;

  const tabCounts: Record<TaskFilterOption, number | null> = {
    pending:
      snapshot.pendingCount != null
        ? snapshot.pendingCount
        : hasSynced
          ? activePendingItems.length
          : null,
    overdue:
      snapshot.overdueCount != null
        ? snapshot.overdueCount
        : hasSynced
          ? activeOverdueItems.length
          : null,
    completed:
      snapshot.completedCount != null
        ? snapshot.completedCount
        : hasSynced
          ? activeCompletedItems.length
          : null,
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

  const courseGroups = useMemo(
    () =>
      filter !== "ignored" && viewMode === "course"
        ? groupTasksByCourse(currentTabItems)
        : [],
    [filter, viewMode, currentTabItems]
  );

  const hiddenCountByCourseKey = useMemo(() => {
    const counts = new Map<string, number>();
    for (const rule of ignoredCourses) {
      const matchedCount = allItems.filter((item) =>
        isCourseIgnoredByRules(item.courseId, item.courseName, [rule])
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

  const emptyView = resolveTasksEmptyView({
    accountStatus: effectiveAccountStatus,
    syncScope,
    lastSyncedAt,
    filter,
  });

  const subtitleText =
    syncScope === "full"
      ? `实时同步（本学期在修课程）${failedCourses > 0 ? ` · ${failedCourses} 门失败` : ""}${formattedSyncedAt ? ` · 上次同步 ${formattedSyncedAt}` : ""}${cacheGenerateTime ? ` · 已融合快捷刷新 ${cacheGenerateTime}` : ""}`
      : syncScope === "near"
        ? `临近待办聚合口径 · 缓存更新于 ${cacheGenerateTime ?? "--"}（每 4 小时更新${staleNearCache ? "，可能延迟" : ""}，请勿卡点）`
        : "聚合临近待办每 4 小时更新一次；点击「完整同步」遍历本学期在修课程获取实时清单";

  const hasIgnoredRules =
    ignoredCourses.length > 0 || ignoredTasks.length > 0;
  const isCurrentViewEmpty =
    filter === "ignored" ? !hasIgnoredRules : currentTabItems.length === 0;

  const renderTaskRow = (item: TaskItem, hideCourseName: boolean) => {
    const shortDue = formatShortDeadline(item.dueAt);
    const compactCountdown = formatCompactCountdown(
      item.dueAt,
      item.status,
      nowMs
    );
    const urgency = getTaskUrgency(item, nowMs);
    const showRemainHint =
      !shortDue && item.status !== "completed" && Boolean(item.remainHint);
    const actionLabel = item.status === "completed" ? "查看" : "去完成";
    const canIgnoreCourse = Boolean(
      normalizeCourseKey(item.courseId, item.courseName)
    );
    const menuOpen = menuTask?.id === item.id;

    return (
      <li
        key={item.id}
        className={`tasks-row tasks-row--${item.status}`}
        data-testid={`task-row-${item.id}`}
        data-urgency={urgency}
      >
        <div className="tasks-row__main">
          <div className="tasks-row__title-row">
            <span className={`tasks-type tasks-type--${item.eventType}`}>
              {getTaskEventTypeLabel(item.eventType)}
            </span>
            <span className="tasks-row__title">{item.title}</span>
          </div>

          <div className="tasks-row__meta tabular">
            {!hideCourseName && <span>{item.courseName ?? "未分类课程"}</span>}
            <span>
              {shortDue
                ? `${shortDue} 截止`
                : showRemainHint
                  ? `参考：${item.remainHint}（以页面为准）`
                  : "无截止时间"}
            </span>
            {item.questionNum != null && <span>{item.questionNum} 题</span>}
          </div>
        </div>

        <div className="tasks-row__side">
          {compactCountdown && (
            <span
              className={`tasks-urgency tasks-urgency--${urgency} tabular`}
              data-testid={`task-urgency-${item.id}`}
            >
              {compactCountdown}
            </span>
          )}

          <div className="tasks-row__actions">
            {item.actionUrl && (
              <button
                type="button"
                className="tasks-row__action-btn"
                disabled={openingTaskId === item.id}
                data-testid={`task-action-btn-${item.id}`}
                onClick={() => void handleOpenAction(item)}
              >
                <span>{openingTaskId === item.id ? "打开中" : actionLabel}</span>
                <ExternalLink size={13} strokeWidth={1.9} aria-hidden="true" />
              </button>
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
                disabled={mutatingIgnore}
                data-testid={`task-more-btn-${item.id}`}
                onClick={() => setMenuTask(menuOpen ? null : item)}
              >
                <MoreHorizontal size={16} strokeWidth={1.9} aria-hidden="true" />
              </button>

              {menuOpen && viewport === "desktop" && (
                <div
                  className="tasks-popover"
                  role="menu"
                  data-testid={`task-menu-${item.id}`}
                >
                  <button
                    type="button"
                    role="menuitem"
                    className="tasks-popover__item"
                    data-testid={`task-ignore-one-${item.id}`}
                    onClick={() => handleIgnoreSingleTask(item)}
                  >
                    <EyeOff size={14} strokeWidth={1.8} aria-hidden="true" />
                    <span>忽略此任务</span>
                  </button>

                  {canIgnoreCourse && (
                    <button
                      type="button"
                      role="menuitem"
                      className="tasks-popover__item"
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
          </div>
        </div>
      </li>
    );
  };

  return (
    <div className="tasks-detail">
      <div className="subpage-topbar">
        <button type="button" className="subpage-topbar__back" onClick={onBack}>
          <ArrowLeft size={18} strokeWidth={1.9} aria-hidden="true" />
          <span>返回功能</span>
        </button>

        <div className="tasks-topbar-actions">
          {canSync && (
            <>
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
            </>
          )}

          {isExpired && (
            <button
              type="button"
              className="btn-primary"
              onClick={onOpenAccountCenter}
              data-testid="tasks-reauth-btn"
            >
              <LogIn size={15} strokeWidth={1.9} aria-hidden="true" />
              <span>重新授权</span>
            </button>
          )}

          {isUnauthenticated && allItems.length > 0 && (
            <button
              type="button"
              className="btn-secondary"
              onClick={onOpenAccountCenter}
              data-testid="tasks-auth-btn"
            >
              <LogIn size={15} strokeWidth={1.9} aria-hidden="true" />
              <span>去授权登录</span>
            </button>
          )}
        </div>
      </div>

      <header className="page-header">
        <div>
          <h1 className="page-header__title">临近任务</h1>
          <p
            className="page-header__subtitle tabular"
            data-testid="tasks-subtitle"
          >
            {subtitleText}
          </p>
        </div>
      </header>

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
              disabled={busyMode !== null}
              onClick={() => handleRefresh("full")}
            >
              重新同步
            </button>
          )}
        </div>
      )}

      {feedback && (
        <div className="feedback-banner" role="status">
          <span>{feedback}</span>
          <div className="tasks-feedback-actions">
            {undoAction && (
              <button
                type="button"
                className="tasks-feedback-undo"
                disabled={mutatingIgnore}
                data-testid="tasks-feedback-undo"
                onClick={() => void handleIgnoreMutation(undoAction.input, null)}
              >
                {undoAction.label}
              </button>
            )}
            <button
              type="button"
              className="feedback-banner__close"
              onClick={() => {
                setFeedback(null);
                setUndoAction(null);
              }}
            >
              关闭
            </button>
          </div>
        </div>
      )}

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
        {isCurrentViewEmpty ? (
          <div
            className="tasks-empty"
            data-testid="tasks-empty-state"
            data-empty-kind={emptyView.kind}
          >
            <p className="tasks-empty__title">{emptyView.title}</p>
            <p className="tasks-empty__desc">{emptyView.description}</p>
            {emptyView.kind === "unauthenticated" && (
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
                {filter !== "pending" && (tabCounts.pending ?? 0) > 0 && (
                  <button
                    type="button"
                    className="btn-secondary"
                    onClick={() => setFilter("pending")}
                  >
                    查看待完成（{tabCounts.pending}）
                  </button>
                )}
                {filter === "pending" && (tabCounts.overdue ?? 0) > 0 && (
                  <button
                    type="button"
                    className="btn-secondary"
                    onClick={() => setFilter("overdue")}
                  >
                    查看已逾期（{tabCounts.overdue}）
                  </button>
                )}
                {filter !== "ignored" && (tabCounts.ignored ?? 0) > 0 && (
                  <button
                    type="button"
                    className="btn-ghost"
                    onClick={() => setFilter("ignored")}
                  >
                    管理已忽略（{tabCounts.ignored}）
                  </button>
                )}
                {syncScope === "near" && canSync && (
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
                            disabled={mutatingIgnore}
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
                    const cached = cachedById.get(rule.taskId);
                    const shortDue = cached
                      ? formatShortDeadline(cached.dueAt)
                      : null;
                    const courseAlsoIgnored = cached
                      ? Boolean(cached.ignoredByCourse)
                      : isCourseIgnoredByRules(
                          null,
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
                            disabled={mutatingIgnore}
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
                  disabled={mutatingIgnore}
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
                        disabled={mutatingIgnore}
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

      {menuTask && viewport === "mobile" && (
        <div
          className="tasks-sheet-backdrop"
          role="presentation"
          onClick={() => setMenuTask(null)}
        >
          <div
            className="tasks-sheet"
            role="dialog"
            aria-modal="true"
            aria-label="任务操作菜单"
            data-testid="tasks-mobile-sheet"
            onClick={(event) => event.stopPropagation()}
          >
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
                data-testid={`task-ignore-one-${menuTask.id}`}
                onClick={() => handleIgnoreSingleTask(menuTask)}
              >
                <EyeOff size={16} strokeWidth={1.8} aria-hidden="true" />
                <span>忽略此任务</span>
              </button>

              {Boolean(
                normalizeCourseKey(menuTask.courseId, menuTask.courseName)
              ) && (
                <button
                  type="button"
                  className="tasks-sheet__btn"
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
                onClick={() => setMenuTask(null)}
              >
                取消
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
