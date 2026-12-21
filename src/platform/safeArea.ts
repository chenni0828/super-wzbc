import { useEffect } from "react";
import { invokeBackend, isTauriRuntime } from "./tauriBridge";

export interface SafeAreaInsets {
  top: number;
  right: number;
  bottom: number;
  left: number;
}

const ZERO_INSETS: SafeAreaInsets = {
  top: 0,
  right: 0,
  bottom: 0,
  left: 0,
};

function sanitizeInset(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    return 0;
  }
  return Math.round(value * 100) / 100;
}

function applyNativeSafeAreaInsets(insets: SafeAreaInsets): void {
  if (typeof document === "undefined") return;
  const style = document.documentElement.style;
  style.setProperty("--native-safe-top", `${sanitizeInset(insets.top)}px`);
  style.setProperty("--native-safe-right", `${sanitizeInset(insets.right)}px`);
  style.setProperty("--native-safe-bottom", `${sanitizeInset(insets.bottom)}px`);
  style.setProperty("--native-safe-left", `${sanitizeInset(insets.left)}px`);
}

/**
 * 同步原生系统栏 / 挖孔安全区边距到 `:root` CSS 变量：
 * - 在 Android WebView 的 `env(safe-area-inset-*)` 返回 0 时提供真实 dp 兜底；
 * - 配合 `tokens.css` 中的 `max(env(...), var(--native-safe-*))`，绝不双重叠加。
 */
export function useNativeSafeAreaInsets(): void {
  useEffect(() => {
    if (!isTauriRuntime() || typeof window === "undefined") {
      return;
    }

    let active = true;
    const sync = () => {
      void invokeBackend<SafeAreaInsets>(
        "app_get_safe_area_insets",
        undefined,
        () => ({ ok: true, code: "OK", message: "", data: ZERO_INSETS })
      ).then((res) => {
        if (!active || !res.ok || !res.data) return;
        applyNativeSafeAreaInsets(res.data);
      });
    };

    sync();
    window.addEventListener("resize", sync);
    window.addEventListener("orientationchange", sync);
    return () => {
      active = false;
      window.removeEventListener("resize", sync);
      window.removeEventListener("orientationchange", sync);
    };
  }, []);
}
