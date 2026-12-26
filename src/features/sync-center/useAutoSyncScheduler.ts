import { useEffect, useRef } from "react";
import { isTauriRuntime } from "../../platform/tauriBridge";
import { runDueCloudSyncs } from "../cloud/api";
import { runDueLocalFetches } from "./api";

const SCHEDULER_INTERVAL_MS = 60_000;

export function useAutoSyncScheduler(onChange: () => void) {
  const changed = useRef(onChange);
  changed.current = onChange;
  const nextCloudCheck = useRef(0);
  const runningRef = useRef(false);

  useEffect(() => {
    const run = async (trigger: "app_open" | "timer") => {
      if (runningRef.current) return;
      runningRef.current = true;
      try {
        if (isTauriRuntime()) {
          const local = await runDueLocalFetches(trigger);
          if (local.data?.executedModules.length || local.data?.failedModules.length) changed.current();
        }
        if (Date.now() < nextCloudCheck.current) return;
        nextCloudCheck.current = Date.now() + SCHEDULER_INTERVAL_MS;
        const cloud = await runDueCloudSyncs();
        if (cloud.data?.fullExecuted || cloud.data?.progressExecuted) changed.current();
        const retry = cloud.ok ? cloud.data?.retryAfterSeconds ?? 0 : 600;
        if (retry > 0) nextCloudCheck.current = Date.now() + retry * 1000;
      } catch {
        nextCloudCheck.current = Date.now() + 10 * SCHEDULER_INTERVAL_MS;
      } finally {
        runningRef.current = false;
      }
    };

    void run("app_open");
    const timer = window.setInterval(() => void run("timer"), SCHEDULER_INTERVAL_MS);
    const handleFocus = () => void run("app_open");
    const handleVisibility = () => {
      if (document.visibilityState === "visible") void run("app_open");
    };
    window.addEventListener("focus", handleFocus);
    document.addEventListener("visibilitychange", handleVisibility);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("focus", handleFocus);
      document.removeEventListener("visibilitychange", handleVisibility);
    };
  }, []);
}
