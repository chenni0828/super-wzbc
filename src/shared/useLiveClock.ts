import { useEffect, useState } from "react";

export interface UseLiveClockOptions {
  /** 更新间隔（毫秒），midnight 仅在本地零点更新 */
  intervalMs?: number | "midnight";
  /** 是否启用定时器；为 false 时不挂载定时器和监听，避免空跑 */
  enabled?: boolean;
  /** 可选外部注入固定时间戳（毫秒），用于确定性冒烟测试 */
  overrideMs?: number;
}

/**
 * 共享实时时钟 Hook：
 * - 页面切至后台（document.visibilityState === "hidden"）时真正暂停定时器；
 * - 切回前台或窗口重新获得焦点时立即补同步当前时间；
 * - 支持 `enabled: false` 与 `overrideMs` 零开销短路。
 */
export function useLiveClock(options: UseLiveClockOptions = {}): number {
  const { intervalMs = 60_000, enabled = true, overrideMs } = options;
  const [clockNowMs, setClockNowMs] = useState(() => overrideMs ?? Date.now());

  useEffect(() => {
    if (overrideMs !== undefined || !enabled || typeof window === "undefined") {
      return;
    }

    let timer: number | null = null;
    const syncClock = () => setClockNowMs(Date.now());

    const startTimer = () => {
      if (timer !== null) return;
      if (intervalMs === "midnight") {
        const midnight = new Date();
        midnight.setHours(24, 0, 0, 0);
        timer = window.setTimeout(() => {
          timer = null;
          syncClock();
          startTimer();
        }, Math.max(1, midnight.getTime() - Date.now()));
      } else {
        timer = window.setInterval(syncClock, intervalMs);
      }
    };

    const stopTimer = () => {
      if (timer === null) return;
      if (intervalMs === "midnight") window.clearTimeout(timer);
      else window.clearInterval(timer);
      timer = null;
    };

    if (document.visibilityState !== "hidden") {
      syncClock();
      startTimer();
    }

    const handleVisibility = () => {
      if (document.visibilityState === "hidden") {
        stopTimer();
      } else {
        syncClock();
        startTimer();
      }
    };

    const handleFocus = () => {
      if (document.visibilityState !== "hidden") {
        syncClock();
      }
    };

    document.addEventListener("visibilitychange", handleVisibility);
    window.addEventListener("focus", handleFocus);

    return () => {
      stopTimer();
      document.removeEventListener("visibilitychange", handleVisibility);
      window.removeEventListener("focus", handleFocus);
    };
  }, [intervalMs, enabled, overrideMs]);

  return overrideMs ?? clockNowMs;
}
