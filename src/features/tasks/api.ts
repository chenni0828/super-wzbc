import { listen } from "@tauri-apps/api/event";
import type { ApiResponse } from "../../platform/contracts";
import { invokeBackend, isTauriRuntime } from "../../platform/tauriBridge";
import type {
  OpenTaskActionInput,
  TasksListResponse,
  TasksQuery,
  TasksRefreshInput,
  TasksSummary,
  TasksSyncProgress,
  UpdateTaskIgnoreInput,
} from "./types";

export const TASKS_SYNC_PROGRESS_EVENT = "tasks://sync-progress";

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
      failedCourses: null,
      syncWarning: null,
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
      completedCount: null,
      ignoredCount: 0,
      ignoredCourses: [],
      ignoredTasks: [],
      cacheGenerateTime: null,
      lastSyncedAt: null,
      failedCourses: null,
      syncWarning: null,
    },
  }));
}

export function refreshTasks(
  input: TasksRefreshInput = { mode: "near" }
): Promise<ApiResponse<TasksListResponse>> {
  const modeLabel =
    input.mode === "full"
      ? "完整实时同步（本学期在修课程作业与考试）"
      : "临近聚合同步（4 小时缓存接口）";
  return invokeBackend<TasksListResponse>("tasks_refresh", { input }, () => ({
    ok: false,
    code: "NOT_IMPLEMENTED",
    message: `学习通${modeLabel}接口已预留，待接入 Cookie 会话与抓取解析服务`,
    data: null,
  }));
}

export function updateTaskIgnore(
  input: UpdateTaskIgnoreInput
): Promise<ApiResponse<TasksListResponse>> {
  return invokeBackend<TasksListResponse>(
    "tasks_update_ignore",
    { input },
    () => ({
      ok: false,
      code: "NOT_IMPLEMENTED",
      message: "请在 Windows 或 Android 客户端中保存任务忽略设置",
      data: null,
    })
  );
}

export function openTaskActionUrl(
  input: OpenTaskActionInput
): Promise<ApiResponse<null>> {
  return invokeBackend<null>("tasks_open_action_url", { input }, () => ({
    ok: false,
    code: "NOT_IMPLEMENTED",
    message: "请在 Windows 或 Android 客户端内直接打开学习通任务页面",
    data: null,
  }));
}

export async function subscribeTasksSyncProgress(
  handler: (payload: TasksSyncProgress) => void
): Promise<() => void> {
  if (!isTauriRuntime()) {
    return () => {};
  }

  try {
    return await listen<TasksSyncProgress>(
      TASKS_SYNC_PROGRESS_EVENT,
      (event) => {
        handler(event.payload);
      }
    );
  } catch {
    return () => {};
  }
}
