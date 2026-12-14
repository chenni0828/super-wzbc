import { invoke, isTauri } from "@tauri-apps/api/core";
import { recordClientLog } from "../shared/clientLogger";
import type { ApiResponse } from "./contracts";

/**
 * 统一调用 Tauri 2 Rust Command 的跨端桥接函数。
 * - 在 Windows / Android Tauri 运行时中，直接通过 IPC 调用 Rust 后端。
 * - 在纯浏览器开发预览或单元测试环境中，回退到显式声明的空结构/未接入响应，绝不返回模拟数据。
 */
export async function invokeBackend<T>(
  command: string,
  args: Record<string, unknown> | undefined,
  browserFallback: () => ApiResponse<T>
): Promise<ApiResponse<T>> {
  if (!isTauri()) {
    return browserFallback();
  }

  try {
    const res = await invoke<ApiResponse<T>>(command, args);
    if (!res.ok) {
      recordClientLog(
        "WARN",
        `ipc.${command}`,
        `code=${res.code} message=${res.message}`
      );
    }
    return res;
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    recordClientLog("ERROR", `ipc.${command}`, detail);
    return {
      ok: false,
      code: "INTERNAL_ERROR",
      message: `后端指令 ${command} 调用失败：${detail}`,
      data: null,
    };
  }
}

export function isTauriRuntime(): boolean {
  return isTauri();
}
