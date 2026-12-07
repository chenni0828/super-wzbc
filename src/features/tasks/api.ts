import type { ApiResponse } from "../../platform/contracts";
import { invokeBackend } from "../../platform/tauriBridge";
import type {
  TasksListResponse,
  TasksQuery,
  TasksRefreshInput,
  TasksSummary,
} from "./types";

export function getTasksSummary(): Promise<ApiResponse<TasksSummary>> {
  return invokeBackend<TasksSummary>("tasks_get_summary", undefined, () => ({
    ok: true,
    code: "EMPTY",
    message: "尚未同步学习通待办数据",
    data: {
      syncScope: null,
      pendingCount: null,
      overdueCount: null,
      nearestPendingTitle: null,
      nearestPendingDueAt: null,
      nearestOverdueTitle: null,
      nearestOverdueDueAt: null,
      cacheGenerateTime: null,
      lastSyncedAt: null,
    },
  }));
}

export function listTasks(
  query: TasksQuery = {}
): Promise<ApiResponse<TasksListResponse>> {
  return invokeBackend<TasksListResponse>("tasks_list", { query }, () => ({
    ok: true,
    code: "EMPTY",
    message: "尚未同步任务列表",
    data: {
      syncScope: null,
      items: [],
      pendingCount: null,
      overdueCount: null,
      cacheGenerateTime: null,
      lastSyncedAt: null,
    },
  }));
}

export function refreshTasks(
  input: TasksRefreshInput = { mode: "near" }
): Promise<ApiResponse<TasksListResponse>> {
  const modeLabel =
    input.mode === "full"
      ? "完整实时同步（课程作业与考试遍历）"
      : "临近聚合同步（4 小时缓存接口）";
  return invokeBackend<TasksListResponse>("tasks_refresh", { input }, () => ({
    ok: false,
    code: "NOT_IMPLEMENTED",
    message: `学习通${modeLabel}接口已预留，待接入 Cookie 会话与抓取解析服务`,
    data: null,
  }));
}
