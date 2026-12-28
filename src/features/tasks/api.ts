import { listen } from "@tauri-apps/api/event";
import type { ApiResponse } from "../../platform/contracts";
import { invokeBackend, isTauriRuntime } from "../../platform/tauriBridge";
import type {
  OpenTaskActionInput,
  TasksListResponse,
  TasksQuery,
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
      pendingCount: null,
      overdueCount: null,
      nearestPendingTitle: null,
      nearestPendingDueAt: null,
      nearestOverdueTitle: null,
      nearestOverdueDueAt: null,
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
      items: [],
      pendingCount: null,
      overdueCount: null,
      completedCount: null,
      ignoredCount: 0,
      ignoredCourses: [],
      ignoredTasks: [],
      lastSyncedAt: null,
      failedCourses: null,
      syncWarning: null,
    },
  }));
}

export function refreshTasks(): Promise<ApiResponse<TasksListResponse>> {
  return invokeBackend<TasksListResponse>("tasks_refresh", undefined, () => ({
    ok: false,
    code: "NOT_IMPLEMENTED",
    message: "请在 Windows、Android 或 iOS 客户端中同步学习通待办",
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
      message: "请在 Windows、Android 或 iOS 客户端中保存任务忽略设置",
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
    message: "请在 Windows、Android 或 iOS 客户端内直接打开学习通任务页面",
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
