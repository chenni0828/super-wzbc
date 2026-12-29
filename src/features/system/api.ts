import type { ApiResponse } from "../../platform/contracts";
import { invokeBackend, isTauriRuntime } from "../../platform/tauriBridge";
import {
  clearClientLogs,
  getClientLogs,
  sanitizeClientLogText,
} from "../../shared/clientLogger";
import { clearMemorySnapshots } from "../../shared/snapshotCache";
import type {
  ClearLocalDataInput,
  ClearLocalDataResult,
  ExportLogsInput,
  ExportLogsResult,
  FriendLinkItem,
} from "./types";

const PRESERVED_STORAGE_KEYS = new Set<string>([
  "superwzbc.theme",
  // 网页端持久层元信息与降级空间由 webBackend.ts 按用户勾选范围精确管理，避免误删保留题库
  "superwzbc_v3_web_meta",
]);
const PRESERVED_STORAGE_PREFIXES = [
  "superwzbc_v3_web_space:",
  "superwzbc_v3_space_rev:",
];

function shouldPreserveStorageKey(key: string): boolean {
  if (PRESERVED_STORAGE_KEYS.has(key)) return true;
  return PRESERVED_STORAGE_PREFIXES.some((prefix) => key.startsWith(prefix));
}

/** 清理前端非主题的 localStorage、内存快照与前端日志缓冲。 */
export function clearFrontendLocalStorage(
  includeLogs = true
): { ok: boolean; failedKeys: string[] } {
  clearMemorySnapshots();
  if (includeLogs) {
    clearClientLogs();
  }
  if (typeof window === "undefined") {
    return { ok: true, failedKeys: [] };
  }
  const failedKeys: string[] = [];
  let keysToRemove: string[] = [];
  try {
    for (let i = 0; i < window.localStorage.length; i += 1) {
      const key = window.localStorage.key(i);
      if (key && !shouldPreserveStorageKey(key)) {
        keysToRemove.push(key);
      }
    }
  } catch {
    return { ok: false, failedKeys: ["*"] };
  }
  for (const key of keysToRemove) {
    try {
      window.localStorage.removeItem(key);
    } catch {
      failedKeys.push(key);
    }
  }
  return { ok: failedKeys.length === 0, failedKeys };
}

export function clearAllLocalData(
  input: ClearLocalDataInput = { includeLogs: true, includeQuestionBanks: false }
): Promise<ApiResponse<ClearLocalDataResult>> {
  const includeLogs = input.includeLogs ?? true;
  const includeQuestionBanks = input.includeQuestionBanks ?? false;
  return invokeBackend<ClearLocalDataResult>(
    "system_clear_local_data",
    { input: { includeLogs, includeQuestionBanks } },
    () => ({
      ok: true,
      code: "OK",
      message: includeQuestionBanks
        ? "已清除当前浏览器预览环境中的全部本地数据（含题库）"
        : "已清除当前浏览器预览环境中的本地数据（已保留本地题库）",
      data: {
        clearedDataFiles: 0,
        clearedVaultFiles: 0,
        clearedLogFiles: 0,
        clearedCacheFiles: 0,
        webviewCleared: true,
        webviewDeferredClear: false,
        questionBanksCleared: includeQuestionBanks,
        clearedAt: new Date().toISOString(),
      },
    })
  );
}

function buildBrowserPreviewLogContent(): {
  fileName: string;
  content: string;
  lineCount: number;
} {
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  const fileName = `SuperWZBC-logs-${stamp}.txt`;
  const logs = getClientLogs();
  const lines: string[] = [
    "===== SuperWZBC Diagnostic Log =====",
    "Platform: Browser Preview",
    `Exported At: ${now.toISOString()}`,
    "Privacy Notice: Sensitive credentials and tokens are redacted.",
    "",
    `--- Frontend Logs (${logs.length}) ---`,
    ...(logs.length > 0
      ? logs.map(
          (entry) =>
            `[${sanitizeClientLogText(entry.timestamp)}] [${entry.level}] [${entry.scope}] ${sanitizeClientLogText(entry.message)}`
        )
      : ["(no frontend log entries yet)"]),
  ];
  return {
    fileName,
    content: `${lines.join("\n")}\n`,
    lineCount: lines.length,
  };
}

function triggerBrowserDownload(fileName: string, content: string): boolean {
  if (
    typeof document === "undefined" ||
    typeof Blob === "undefined" ||
    typeof URL === "undefined" ||
    typeof URL.createObjectURL !== "function"
  ) {
    return false;
  }
  try {
    const blob = new Blob([content], { type: "text/plain;charset=utf-8" });
    const objectUrl = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = objectUrl;
    anchor.download = fileName;
    anchor.style.display = "none";
    document.body.appendChild(anchor);
    anchor.click();
    document.body.removeChild(anchor);
    window.setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
    return true;
  } catch {
    return false;
  }
}

export function exportDiagnosticLogs(
  input: ExportLogsInput = {}
): Promise<ApiResponse<ExportLogsResult>> {
  const frontendLogs = input.frontendLogs ?? getClientLogs();
  const shareOnMobile = input.shareOnMobile ?? true;
  return invokeBackend<ExportLogsResult>(
    "system_export_logs",
    { input: { frontendLogs, shareOnMobile } },
    () => {
      const built = buildBrowserPreviewLogContent();
      const downloaded = triggerBrowserDownload(built.fileName, built.content);
      return {
        ok: true,
        code: "OK",
        message: downloaded
          ? `已生成并下载脱敏日志：${built.fileName}`
          : "已生成脱敏诊断日志，可直接复制内容",
        data: {
          fileName: built.fileName,
          filePath: built.fileName,
          bytes: built.content.length,
          lineCount: built.lineCount,
          openedLocation: false,
          sharedViaSystem: false,
          exportedAt: new Date().toISOString(),
          content: built.content,
        },
      };
    }
  );
}

const BUILTIN_FRIEND_LINKS: readonly FriendLinkItem[] = [
  {
    id: "chaoxing-edge-toolbox",
    name: "学习工具箱",
    description: "面向学习通与浙学的浏览器扩展工具箱（Edge / Chrome）",
    url: "https://github.com/chenni0828/chaoxing-edge-toolbox",
    tag: "Edge 扩展",
  },
];

export function listFriendLinks(): Promise<ApiResponse<FriendLinkItem[]>> {
  return invokeBackend<FriendLinkItem[]>(
    "system_list_friend_links",
    undefined,
    () => ({
      ok: true,
      code: "OK",
      message: "已加载友情链接列表",
      data: BUILTIN_FRIEND_LINKS.map((item) => ({ ...item })),
    })
  );
}

export async function openFriendLink(
  item: FriendLinkItem
): Promise<ApiResponse<null>> {
  if (!isTauriRuntime()) {
    if (typeof window !== "undefined" && /^https:\/\//i.test(item.url)) {
      window.open(item.url, "_blank", "noopener,noreferrer");
      return {
        ok: true,
        code: "OK",
        message: `已在新标签页打开 ${item.name}`,
        data: null,
      };
    }
    return {
      ok: false,
      code: "VALIDATION_ERROR",
      message: "仅支持打开 https:// 链接",
      data: null,
    };
  }

  return invokeBackend<null>(
    "system_open_friend_link",
    { input: { id: item.id } },
    () => ({
      ok: false,
      code: "NOT_IMPLEMENTED",
      message: "当前环境暂不支持打开外部链接",
      data: null,
    })
  );
}

export async function copyTextToClipboard(text: string): Promise<boolean> {
  if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // 回退到 textarea 方案
    }
  }
  if (typeof document === "undefined") return false;
  try {
    const textarea = document.createElement("textarea");
    textarea.value = text;
    textarea.setAttribute("readonly", "true");
    textarea.style.position = "fixed";
    textarea.style.opacity = "0";
    textarea.style.pointerEvents = "none";
    document.body.appendChild(textarea);
    textarea.select();
    const ok = document.execCommand("copy");
    document.body.removeChild(textarea);
    return ok;
  } catch {
    return false;
  }
}
