import { useEffect, useState } from "react";

export type ViewportMode = "desktop" | "mobile";

export const DESKTOP_BREAKPOINT_PX = 768;

function detectViewportMode(): ViewportMode {
  if (typeof window === "undefined") {
    return "desktop";
  }
  if (typeof window.matchMedia === "function") {
    return window.matchMedia(`(min-width: ${DESKTOP_BREAKPOINT_PX}px)`).matches
      ? "desktop"
      : "mobile";
  }
  return window.innerWidth >= DESKTOP_BREAKPOINT_PX ? "desktop" : "mobile";
}

/**
 * 响应窗口与设备屏幕宽度的实时布局模式钩子。
 * >= 768px 判定为桌面端（左侧导航 + 默认周课表）；
 * < 768px 判定为移动端（底部导航 + 默认日课表与滑动日期条）。
 */
export function useViewportMode(): ViewportMode {
  const [mode, setMode] = useState<ViewportMode>(detectViewportMode);

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
      return;
    }

    const query = window.matchMedia(`(min-width: ${DESKTOP_BREAKPOINT_PX}px)`);
    const syncMode = () => {
      setMode(query.matches ? "desktop" : "mobile");
    };

    syncMode();
    query.addEventListener("change", syncMode);

    return () => {
      query.removeEventListener("change", syncMode);
    };
  }, []);

  return mode;
}
