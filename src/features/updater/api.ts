import { listen } from "@tauri-apps/api/event";
import type { ApiResponse } from "../../platform/contracts";
import { invokeBackend, isTauriRuntime } from "../../platform/tauriBridge";
import type {
  UpdateCheckResult,
  UpdateProgressPayload,
  UpdaterRuntimeStatus,
} from "./types";

export const UPDATE_PROGRESS_EVENT = "updater://progress";

export async function getUpdaterStatus(): Promise<
  ApiResponse<UpdaterRuntimeStatus>
> {
  return invokeBackend<UpdaterRuntimeStatus>(
    "updater_get_status",
    undefined,
    () => ({
      ok: true,
      code: "EMPTY",
      message: "纯浏览器预览环境不提供客户端更新能力",
      data: {
        currentVersion: "",
        platform: "other",
        channel: "stable",
        configured: false,
        installStrategy: "unsupported",
        providerName: "CrabNebula Cloud",
      },
    })
  );
}

export async function checkForAppUpdate(): Promise<
  ApiResponse<UpdateCheckResult>
> {
  return invokeBackend<UpdateCheckResult>("updater_check", undefined, () => ({
    ok: true,
    code: "EMPTY",
    message: "请在 Windows、Android 或 iOS 客户端中检查更新",
    data: {
      status: "unsupported",
      hasUpdate: false,
      currentVersion: "",
      latestVersion: null,
      notes: null,
      pubDate: null,
      downloadUrl: null,
      sha256: null,
      fileSize: null,
      installStrategy: "unsupported",
      checkedAt: new Date().toISOString(),
    },
  }));
}

export async function installOrOpenUpdate(): Promise<
  ApiResponse<UpdateProgressPayload>
> {
  return invokeBackend<UpdateProgressPayload>(
    "updater_install_or_open",
    undefined,
    () => ({
      ok: false,
      code: "NOT_IMPLEMENTED",
      message: "纯浏览器预览环境不支持执行客户端更新",
      data: null,
    })
  );
}

export async function relaunchApp(): Promise<ApiResponse<boolean>> {
  return invokeBackend<boolean>("updater_relaunch", undefined, () => ({
    ok: false,
    code: "NOT_IMPLEMENTED",
    message: "纯浏览器预览环境不支持重启客户端",
    data: null,
  }));
}

export async function subscribeUpdateProgress(
  handler: (payload: UpdateProgressPayload) => void
): Promise<() => void> {
  if (!isTauriRuntime()) {
    return () => {};
  }

  try {
    return await listen<UpdateProgressPayload>(
      UPDATE_PROGRESS_EVENT,
      (event) => {
        handler(event.payload);
      }
    );
  } catch {
    return () => {};
  }
}
