export type TaskStatus = "pending" | "overdue" | "completed";

export type TaskEventType = "work" | "exam" | "other";

export type TaskSyncScope = "near" | "full";

export type TaskFilterOption = "all" | "pending" | "overdue" | "completed";

export interface TaskItem {
  id: string;
  eventType: TaskEventType;
  title: string;
  courseName: string | null;
  sourceProvider: string;
  /** 权威截止时间 ISO 8601 (+08:00)，所有倒计时与逾期判断必须基于此字段 */
  dueAt: string | null;
  /** 展示用起止时间文本 */
  timeRange: string | null;
  /** 题目数量（作业常见） */
  questionNum: number | null;
  /** 去完成跳转链接 */
  actionUrl: string | null;
  status: TaskStatus;
}

/**
 * 首页待办摘要：
 * - pendingCount 严格统计“待完成”；
 * - overdueCount 严格统计“已逾期”；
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
  /** 仅 syncScope = "near" 时有效：学习通服务端 4 小时缓存生成时间 */
  cacheGenerateTime: string | null;
  lastSyncedAt: string | null;
}

export interface TasksQuery {
  filter?: TaskFilterOption;
}

export interface TasksRefreshInput {
  mode: TaskSyncScope;
}

export interface TasksListResponse {
  syncScope: TaskSyncScope | null;
  items: TaskItem[];
  pendingCount: number | null;
  overdueCount: number | null;
  cacheGenerateTime: string | null;
  lastSyncedAt: string | null;
}
