import type { ApiResponse } from "../../platform/contracts";
import { invokeBackend } from "../../platform/tauriBridge";
import { createEmptyNavigationPreferencesSnapshot } from "./layout";
import type {
  NavigationPreferencesSnapshot,
  SaveNavigationLayoutInput,
} from "./types";

const NAV_PREFS_CHANGED_EVENT = "superwzbc:navigation-prefs-changed";

export function getNavigationPreferences(): Promise<
  ApiResponse<NavigationPreferencesSnapshot>
> {
  return invokeBackend<NavigationPreferencesSnapshot>(
    "navigation_get_preferences",
    undefined,
    () => ({
      ok: true,
      code: "OK",
      message: "已加载默认导航布局",
      data: createEmptyNavigationPreferencesSnapshot("local"),
    })
  );
}

export function saveNavigationLayout(
  input: SaveNavigationLayoutInput
): Promise<ApiResponse<NavigationPreferencesSnapshot>> {
  return invokeBackend<NavigationPreferencesSnapshot>(
    "navigation_save_layout",
    { input },
    () => ({
      ok: false,
      code: "NOT_IMPLEMENTED",
      message: "当前环境暂不支持保存导航布局",
      data: null,
    })
  );
}

export function notifyNavigationPreferencesChanged(): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new Event(NAV_PREFS_CHANGED_EVENT));
}

export function subscribeNavigationPreferencesChanged(
  listener: () => void
): () => void {
  if (typeof window === "undefined") return () => undefined;
  window.addEventListener(NAV_PREFS_CHANGED_EVENT, listener);
  return () => {
    window.removeEventListener(NAV_PREFS_CHANGED_EVENT, listener);
  };
}
