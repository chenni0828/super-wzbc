import type { ApiResponse } from "../../platform/contracts";
import { getCloudRuntimeConfig, SCHOOL_MANIFEST } from "../../platform/schoolConfig";
import { invokeBackend } from "../../platform/tauriBridge";
import type { AnnouncementScope, PublicFeed } from "./types";

const WEB_META_KEY = "superwzbc_v3_web_meta";

export function readSyncDefaultAnnouncementScope(): AnnouncementScope {
  const defaults = getCloudRuntimeConfig();
  let coreApiUrl = defaults.coreApiUrl;
  let projectId = defaults.appwriteProjectId;

  // 网页端可同步读取已保存节点配置，保证首帧命中正确 scope 缓存而不闪空或串节点
  if (typeof window !== "undefined") {
    try {
      const raw = window.localStorage?.getItem(WEB_META_KEY);
      if (raw) {
        const parsed = JSON.parse(raw) as {
          runtimeConfig?: { coreApiUrl?: string; appwriteProjectId?: string };
        };
        if (parsed?.runtimeConfig?.coreApiUrl?.trim()) {
          coreApiUrl = parsed.runtimeConfig.coreApiUrl.trim();
        }
        if (parsed?.runtimeConfig?.appwriteProjectId?.trim()) {
          projectId = parsed.runtimeConfig.appwriteProjectId.trim();
        }
      }
    } catch {
      // 忽略本机配置损坏，回退到 manifest 默认值
    }
  }

  return {
    coreApiUrl,
    projectId,
    schoolId: SCHOOL_MANIFEST.schoolId,
  };
}

export async function getAnnouncementRuntimeScope(): Promise<AnnouncementScope> {
  const fallback = readSyncDefaultAnnouncementScope();
  const res = await invokeBackend<AnnouncementScope>(
    "announcements_get_scope",
    undefined,
    () => ({
      ok: true,
      code: "OK",
      message: "使用默认公告服务范围",
      data: fallback,
    })
  );
  if (res.ok && res.data) {
    return {
      coreApiUrl: res.data.coreApiUrl?.trim() || fallback.coreApiUrl,
      projectId: res.data.projectId?.trim() || fallback.projectId,
      schoolId: res.data.schoolId?.trim() || fallback.schoolId,
    };
  }
  return fallback;
}

export function getPublicAnnouncements(
  schoolId: string = SCHOOL_MANIFEST.schoolId
): Promise<ApiResponse<PublicFeed>> {
  return invokeBackend<PublicFeed>(
    "announcements_get_feed",
    { schoolId },
    () => ({
      ok: false,
      code: "NOT_IMPLEMENTED",
      message: "当前环境暂不支持公告读取",
      data: null,
    })
  );
}
