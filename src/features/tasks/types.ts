export type TaskStatus = "pending" | "overdue" | "completed";

export type TaskEventType = "work" | "exam" | "other";

export type TaskSyncScope = "near" | "full";

export type TaskFilterOption = "pending" | "overdue" | "completed" | "ignored";

export type TaskQueryFilter =
  | TaskFilterOption
  | "all"
  | "all_including_ignored";

export type TaskViewMode = "timeline" | "course";

export interface IgnoredCourseRule {
  key: string;
  courseId?: string | null;
  courseName: string;
  ignoredAt: string;
}

export interface IgnoredTaskRule {
  taskId: string;
  aggregateId?: boolean | null;
  title: string;
  courseName?: string | null;
  courseId?: string | null;
  eventType?: TaskEventType | null;
  dueAt?: string | null;
  ignoredAt: string;
}

export type TaskIgnoreAction =
  | "ignoreTask"
  | "restoreTask"
  | "ignoreCourse"
  | "restoreCourse"
  | "ignoreTasksBatch"
  | "restoreTasksBatch";

export interface UpdateTaskIgnoreInput {
  action: TaskIgnoreAction;
  taskId?: string | null;
  taskIds?: string[];
  title?: string | null;
  courseId?: string | null;
  courseName?: string | null;
  courseKey?: string | null;
}

export interface TaskItem {
  id: string;
  eventType: TaskEventType;
  title: string;
  courseName: string | null;
  /** 可选所属课程 ID */
  courseId?: string | null;
  sourceProvider: string;
  /** 权威截止时间 ISO 8601 (+08:00)，所有倒计时与逾期判断必须基于此字段 */
  dueAt: string | null;
  /** 展示用起止时间文本 */
  timeRange: string | null;
  /** 纯展示用列表页剩余时间参考（仅当 dueAt 为空且未完成时提示，不参与逾期计算） */
  remainHint?: string | null;
  /** 题目数量（作业常见） */
  questionNum: number | null;
  /** 去完成跳转链接 */
  actionUrl: string | null;
  status: TaskStatus;
  /** 当前是否已被忽略（单条忽略或整门课程忽略） */
  ignored?: boolean;
  /** 是否由整门课程忽略规则命中 */
  ignoredByCourse?: boolean;
}

/**
 * 首页待办摘要：
 * - pendingCount 严格统计未忽略的“待完成”；
 * - overdueCount 严格统计未忽略的“已逾期”；
 * - 首页主数字展示 pendingCount + overdueCount，并按 syncScope 区分“临近待办 / 全部待办”。
 */
export interface TasksSummary {
  syncScope: TaskSyncScope | null;
  pendingCount: number | null;
  overdueCount: number | null;
  nearestPendingTitle: string | null;
  nearestPendingDueAt: string | null;
  nearestOverdueTitle: string | null;
  nearestOverdueDueAt: string | null;
  /** 学习通服务端 4 小时缓存生成时间 */
  cacheGenerateTime: string | null;
  lastSyncedAt: string | null;
  /** 最近一次完整同步失败的课程数 */
  failedCourses?: number | null;
  /** 同步部分失败或降级告警 */
  syncWarning?: string | null;
}

export interface TasksQuery {
  filter?: TaskQueryFilter;
}

export interface TasksRefreshInput {
  mode: TaskSyncScope;
}

export interface TasksSyncProgress {
  mode: TaskSyncScope;
  phase: "running" | "completed" | "failed";
  current: number | null;
  total: number | null;
  percent: number | null;
  message: string;
}

export interface OpenTaskActionInput {
  url: string;
  title?: string | null;
}

export interface TasksListResponse {
  syncScope: TaskSyncScope | null;
  items: TaskItem[];
  pendingCount: number | null;
  overdueCount: number | null;
  completedCount?: number | null;
  ignoredCount?: number | null;
  ignoredCourses?: IgnoredCourseRule[];
  ignoredTasks?: IgnoredTaskRule[];
  cacheGenerateTime: string | null;
  lastSyncedAt: string | null;
  /** 最近一次完整同步失败的课程数 */
  failedCourses?: number | null;
  /** 同步部分失败或降级告警 */
  syncWarning?: string | null;
}
