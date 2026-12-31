import { listen } from "@tauri-apps/api/event";
import type { ApiResponse } from "../../platform/contracts";
import { invokeBackend, isTauriRuntime } from "../../platform/tauriBridge";
import type {
  UpdateChannel,
  UpdateCheckResult,
  UpdateMode,
  UpdateProgressPayload,
  UpdaterRuntimeStatus,
} from "./types";

export const UPDATE_PROGRESS_EVENT = "updater://progress";

const WEB_BUILD_VERSION =
  typeof __APP_VERSION__ === "string" ? __APP_VERSION__.trim() : "";

interface ParsedSemver {
  major: number;
  minor: number;
  patch: number;
  prerelease: string[];
}

interface WebVersionManifest {
  version?: string;
  channel?: string;
  updateMode?: string;
  minSupportedVersion?: string | null;
  forceMessage?: string | null;
  notes?: string | null;
  builtAt?: string | null;
}

export function parseSemver(raw: string | null | undefined): ParsedSemver | null {
  if (!raw) return null;
  const cleaned = raw.trim().replace(/^v/i, "").split("+")[0];
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(cleaned);
  if (!match) return null;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] ? match[4].split(".") : [],
  };
}

/**
 * 按 SemVer 2.0 规则比较两个版本号：
 * 返回负数表示 a < b，0 表示相等，正数表示 a > b；任一非法返回 null。
 */
export function compareSemver(
  a: string | null | undefined,
  b: string | null | undefined
): number | null {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) return null;
  if (pa.major !== pb.major) return pa.major - pb.major;
  if (pa.minor !== pb.minor) return pa.minor - pb.minor;
  if (pa.patch !== pb.patch) return pa.patch - pb.patch;

  const aPre = pa.prerelease;
  const bPre = pb.prerelease;
  if (aPre.length === 0 && bPre.length === 0) return 0;
  if (aPre.length === 0) return 1;
  if (bPre.length === 0) return -1;

  const maxLen = Math.max(aPre.length, bPre.length);
  for (let i = 0; i < maxLen; i += 1) {
    const idA = aPre[i];
    const idB = bPre[i];
    if (idA === undefined) return -1;
    if (idB === undefined) return 1;
    if (idA === idB) continue;
    const numA = /^\d+$/.test(idA);
    const numB = /^\d+$/.test(idB);
    if (numA && numB) return Number(idA) - Number(idB);
    if (numA) return -1;
    if (numB) return 1;
    return idA < idB ? -1 : 1;
  }
  return 0;
}

function normalizeWebUpdateMode(raw: unknown): UpdateMode {
  if (raw === "optional" || raw === "force") return raw;
  return "recommended";
}

function normalizeWebChannel(raw: unknown, fallbackVersion: string): UpdateChannel {
  if (raw === "beta") return "beta";
  if (raw === "stable") return "stable";
  return fallbackVersion.includes("-") ? "beta" : "stable";
}

async function checkWebVersionManifest(): Promise<ApiResponse<UpdateCheckResult>> {
  const checkedAt = new Date().toISOString();
  const currentChannel: UpdateChannel = WEB_BUILD_VERSION.includes("-")
    ? "beta"
    : "stable";

  if (!WEB_BUILD_VERSION || typeof fetch !== "function") {
    return {
      ok: true,
      code: "EMPTY",
      message: "请在 Windows、Android 或 iOS 客户端中检查更新",
      data: {
        status: "unsupported",
        hasUpdate: false,
        currentVersion: WEB_BUILD_VERSION,
        latestVersion: null,
        channel: currentChannel,
        updateMode: "recommended",
        declaredUpdateMode: "recommended",
        minSupportedVersion: null,
        forceMessage: null,
        notes: null,
        pubDate: null,
        downloadUrl: null,
        sha256: null,
        fileSize: null,
        installStrategy: "unsupported",
        checkedAt,
      },
    };
  }

  try {
    const resp = await fetch("/version.json", { cache: "no-store" });
    if (!resp.ok) {
      return {
        ok: false,
        code: "INTERNAL_ERROR",
        message: `核验网页端版本失败（HTTP ${resp.status}）`,
        data: null,
      };
    }
    const manifest = (await resp.json()) as WebVersionManifest;
    const remoteVersion = manifest.version?.trim().replace(/^v/i, "") ?? "";
    const diff = compareSemver(WEB_BUILD_VERSION, remoteVersion);
    if (!remoteVersion || diff === null) {
      return {
        ok: false,
        code: "VALIDATION_ERROR",
        message: "网页端版本清单格式异常",
        data: null,
      };
    }

    const remoteChannel = normalizeWebChannel(manifest.channel, remoteVersion);
    const declaredMode = normalizeWebUpdateMode(manifest.updateMode);
    const minSupported =
      manifest.minSupportedVersion?.trim().replace(/^v/i, "") || null;
    const forceMessage = manifest.forceMessage?.trim() || null;

    if (diff >= 0) {
      return {
        ok: true,
        code: "OK",
        message: "当前网页端已是最新版本",
        data: {
          status: "up_to_date",
          hasUpdate: false,
          currentVersion: WEB_BUILD_VERSION,
          latestVersion: WEB_BUILD_VERSION,
          channel: remoteChannel,
          updateMode: "recommended",
          declaredUpdateMode: "recommended",
          minSupportedVersion: minSupported,
          forceMessage: null,
          notes: null,
          pubDate: manifest.builtAt ?? null,
          downloadUrl: null,
          sha256: null,
          fileSize: null,
          installStrategy: "webReload",
          checkedAt,
        },
      };
    }

    const belowMin =
      minSupported !== null && (compareSemver(WEB_BUILD_VERSION, minSupported) ?? 0) < 0;
    const effectiveMode: UpdateMode =
      declaredMode === "force" || belowMin ? "force" : declaredMode;

    const message =
      effectiveMode === "force"
        ? `网页端已发布必须更新的版本 v${remoteVersion}，请刷新页面`
        : effectiveMode === "optional"
          ? `网页端有可选更新 v${remoteVersion}，刷新页面即可体验`
          : `发现网页端新版本 v${remoteVersion}，刷新页面即可生效`;

    return {
      ok: true,
      code: "OK",
      message,
      data: {
        status: "available",
        hasUpdate: true,
        currentVersion: WEB_BUILD_VERSION,
        latestVersion: remoteVersion,
        channel: remoteChannel,
        updateMode: effectiveMode,
        declaredUpdateMode: declaredMode,
        minSupportedVersion: minSupported,
        forceMessage,
        notes:
          manifest.notes?.trim() ||
          "网页端已发布新版构建，刷新当前页面即可自动加载最新代码与界面优化。",
        pubDate: manifest.builtAt ?? null,
        downloadUrl: null,
        sha256: null,
        fileSize: null,
        installStrategy: "webReload",
        checkedAt,
      },
    };
  } catch {
    return {
      ok: false,
      code: "INTERNAL_ERROR",
      message: "核验网页端版本失败，请稍后重试",
      data: null,
    };
  }
}

export async function getUpdaterStatus(): Promise<
  ApiResponse<UpdaterRuntimeStatus>
> {
  return invokeBackend<UpdaterRuntimeStatus>(
    "updater_get_status",
    undefined,
    () => {
      const hasWebVersion = Boolean(WEB_BUILD_VERSION);
      return {
        ok: true,
        code: hasWebVersion ? "OK" : "EMPTY",
        message: hasWebVersion
          ? "已读取网页端版本状态"
          : "纯浏览器预览环境不提供客户端更新能力",
        data: {
          currentVersion: WEB_BUILD_VERSION,
          platform: "other",
          channel: WEB_BUILD_VERSION.includes("-") ? "beta" : "stable",
          supportedChannels: ["stable"],
          configured: hasWebVersion,
          installStrategy: hasWebVersion ? "webReload" : "unsupported",
          providerName: hasWebVersion ? "网页端" : "CrabNebula Cloud",
        },
      };
    }
  );
}

export async function setUpdateChannel(
  channel: UpdateChannel
): Promise<ApiResponse<UpdaterRuntimeStatus>> {
  return invokeBackend<UpdaterRuntimeStatus>(
    "updater_set_channel",
    { channel },
    () => ({
      ok: false,
      code: "NOT_IMPLEMENTED",
      message: "请在 Windows、Android 或 iOS 客户端中切换更新通道",
      data: null,
    })
  );
}

export async function checkForAppUpdate(): Promise<
  ApiResponse<UpdateCheckResult>
> {
  if (!isTauriRuntime()) {
    return checkWebVersionManifest();
  }
  return invokeBackend<UpdateCheckResult>("updater_check", undefined, () => ({
    ok: true,
    code: "EMPTY",
    message: "请在 Windows、Android 或 iOS 客户端中检查更新",
    data: {
      status: "unsupported",
      hasUpdate: false,
      currentVersion: WEB_BUILD_VERSION,
      latestVersion: null,
      channel: "stable",
      updateMode: "recommended",
      declaredUpdateMode: "recommended",
      minSupportedVersion: null,
      forceMessage: null,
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
  if (!isTauriRuntime()) {
    if (typeof window !== "undefined" && typeof window.location?.reload === "function") {
      window.location.reload();
      return {
        ok: true,
        code: "OK",
        message: "正在刷新页面加载最新版本...",
        data: {
          stage: "ready",
          downloadedBytes: 0,
          totalBytes: null,
          percent: 100,
          message: "正在刷新页面加载最新版本...",
        },
      };
    }
    return {
      ok: false,
      code: "NOT_IMPLEMENTED",
      message: "当前环境不支持执行客户端更新",
      data: null,
    };
  }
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
