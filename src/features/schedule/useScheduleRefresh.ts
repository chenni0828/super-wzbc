import { useEffect } from "react";
import { listen } from "@tauri-apps/api/event";
import { isTauriRuntime } from "../../platform/tauriBridge";
import { invalidateMemorySnapshot } from "../../shared/snapshotCache";
import {
  SCHEDULE_OVERVIEW_CACHE_KEY,
  SCHEDULE_SNAPSHOT_CACHE_KEY,
} from "./useScheduleEntryStatus";

export function useScheduleRefresh() {
  useEffect(() => {
    const format = new Intl.DateTimeFormat("zh-CN", { timeZone: "Asia/Shanghai" });
    let day = format.format(Date.now());
    const syncDate = () => {
      const today = format.format(Date.now());
      if (today === day) return;
      day = today;
      invalidateMemorySnapshot(SCHEDULE_SNAPSHOT_CACHE_KEY);
      invalidateMemorySnapshot(SCHEDULE_OVERVIEW_CACHE_KEY);
    };
    document.addEventListener("visibilitychange", syncDate);
    const timer = window.setInterval(syncDate, 60000);
    const subscription = isTauriRuntime()
      ? listen<boolean>("schedule-updated", event => {
          invalidateMemorySnapshot(SCHEDULE_OVERVIEW_CACHE_KEY);
          if (event.payload) invalidateMemorySnapshot(SCHEDULE_SNAPSHOT_CACHE_KEY);
          else window.dispatchEvent(new Event("schedule-progress"));
        }).catch(() => undefined)
      : undefined;
    return () => {
      document.removeEventListener("visibilitychange", syncDate);
      window.clearInterval(timer);
      void subscription?.then(remove => remove?.());
    };
  }, []);
}
