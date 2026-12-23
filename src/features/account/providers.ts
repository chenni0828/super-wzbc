import { SCHOOL_MANIFEST } from "../../platform/schoolConfig";
import type { AccountProviderDescriptor, AccountProviderId } from "./types";

/**
 * 外部校园账号源注册表（完全由 `schools/<school_id>/school.manifest.json` 驱动，零硬编码）。
 * 其他学校二次开发只需修改学校清单即可自动切换入口 URL、文案与子会话。
 */
export const ACCOUNT_PROVIDERS: readonly AccountProviderDescriptor[] = (() => {
  const list: AccountProviderDescriptor[] = [];
  const { portal, chaoxing } = SCHOOL_MANIFEST.providers;

  if (portal.enabled) {
    list.push({
      id: "portal",
      name: portal.name,
      scopeSummary: portal.scopeSummary,
      loginEntryUrl: portal.loginUrl,
      authSteps: portal.authSteps,
      defaultSubSessions: portal.subServices.map((s) => ({
        serviceId: s.serviceId,
        label: s.label,
        host: s.host,
      })),
    });
  }

  if (chaoxing.enabled) {
    list.push({
      id: "chaoxing",
      name: chaoxing.name,
      scopeSummary: chaoxing.scopeSummary,
      loginEntryUrl: chaoxing.loginUrl,
      authSteps: chaoxing.authSteps,
      defaultSubSessions: [],
    });
  }

  return list;
})();

export function getProviderDescriptor(
  providerId: AccountProviderId
): AccountProviderDescriptor | undefined {
  return ACCOUNT_PROVIDERS.find((item) => item.id === providerId);
}
