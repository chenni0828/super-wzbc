import { invoke, isTauri } from "@tauri-apps/api/core";
import { recordClientLog } from "../shared/clientLogger";
import type { ApiResponse } from "./contracts";
import { handleWebCommand } from "./webBackend";

/**
 * 统一调用 Tauri 2 Rust Command 的跨端桥接函数。
 * - 在 Windows / Android Tauri 运行时中，直接通过 IPC 调用 Rust 后端。
 * - 在网页版浏览器运行时中，通过 WebBackend（本地存储 + Appwrite SDK + Core API）提供真实功能，未命中命令则安全回退。
 */
export async function invokeBackend<T>(
  command: string,
  args: Record<string, unknown> | undefined,
  browserFallback: () => ApiResponse<T>
): Promise<ApiResponse<T>> {
  if (!isTauri()) {
    try {
      const handled = await handleWebCommand<T>(command, args);
      if (handled !== null) {
        return handled;
      }
    } catch (error) {
      return {
        ok: false,
        code: "INTERNAL_ERROR",
        message: `网页端本地数据操作失败：${error instanceof Error ? error.message : String(error)}`,
        data: null,
      };
    }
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
