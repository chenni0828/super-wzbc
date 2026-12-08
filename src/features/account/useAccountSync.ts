import { useCallback, useEffect, useRef, useState } from "react";
import {
  subscribeAccountSyncProgress,
  syncAccountProvider,
} from "./api";
import { getProviderDescriptor } from "./providers";
import type {
  AccountSyncController,
  AccountSyncInput,
  AccountSyncProgress,
  SyncStepProgress,
} from "./types";

const AUTO_DISMISS_DELAY_MS = 8000;

function createOptimisticProgress(input: AccountSyncInput): AccountSyncProgress {
  const provider = getProviderDescriptor(input.providerId);
  const providerName = provider?.name ?? input.providerId;
  const allSteps: SyncStepProgress[] =
    input.providerId === "portal"
      ? [
          {
            id: "schedule",
            label: "教务课表",
            status: "pending",
            detail: "等待开始",
            current: null,
            total: null,
          },
          {
            id: "exams",
            label: "考试安排",
            status: "pending",
            detail: "等待开始",
            current: null,
            total: null,
          },
          {
            id: "electricity",
            label: "宿舍电费",
            status: "pending",
            detail: "等待开始",
            current: null,
            total: null,
          },
        ]
      : [
          {
            id: "tasks_near",
            label: "临近待办",
            status: "pending",
            detail: "等待开始",
            current: null,
            total: null,
          },
          {
            id: "tasks_full",
            label: "全部课程待办",
            status: "pending",
            detail: "等待开始",
            current: null,
            total: null,
          },
        ];

  const allowed =
    input.stepIds && input.stepIds.length > 0 ? new Set(input.stepIds) : null;
  const steps = allowed
    ? allSteps.filter((step) => allowed.has(step.id))
    : allSteps;

  return {
    syncId: `pending-${input.providerId}-${Date.now()}`,
    providerId: input.providerId,
    providerName,
    status: "running",
    percent: 0,
    summary: `正在准备同步${providerName}数据…`,
    steps,
    updatedAt: new Date().toISOString(),
  };
}

function countSucceededSteps(progress: AccountSyncProgress): number {
  return progress.steps.filter((step) => step.status === "succeeded").length;
}

export function useAccountSync(): AccountSyncController {
  const [progress, setProgress] = useState<AccountSyncProgress | null>(null);
  const [visible, setVisible] = useState(false);
  const [minimized, setMinimized] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [dataRevision, setDataRevision] = useState(0);

  const mountedRef = useRef(true);
  const lastSucceededSignatureRef = useRef<string>("");
  const autoDismissTimerRef = useRef<number | null>(null);

  const clearAutoDismiss = useCallback(() => {
    if (autoDismissTimerRef.current !== null) {
      window.clearTimeout(autoDismissTimerRef.current);
      autoDismissTimerRef.current = null;
    }
  }, []);

  const applyProgressUpdate = useCallback(
    (incoming: AccountSyncProgress) => {
      if (!mountedRef.current) return;

      clearAutoDismiss();
      setProgress(incoming);
      setVisible(true);

      const isRunning = incoming.status === "running";
      setSyncing(isRunning);

      // 每当有新步骤同步成功或整体结束时递增 dataRevision，触发首页/账号页无缝刷新
      const succeededCount = countSucceededSteps(incoming);
      const sig = `${incoming.syncId}:${succeededCount}:${incoming.status}`;
      if (sig !== lastSucceededSignatureRef.current) {
        if (succeededCount > 0 || !isRunning) {
          setDataRevision((prev) => prev + 1);
        }
        lastSucceededSignatureRef.current = sig;
      }

      const allCleanSucceeded =
        incoming.status === "completed" &&
        incoming.steps.every((step) => step.status === "succeeded");
      if (allCleanSucceeded) {
        autoDismissTimerRef.current = window.setTimeout(() => {
          if (mountedRef.current) {
            setVisible(false);
          }
        }, AUTO_DISMISS_DELAY_MS);
      }
    },
    [clearAutoDismiss]
  );

  useEffect(() => {
    mountedRef.current = true;
    let unlisten: (() => void) | null = null;

    void subscribeAccountSyncProgress((payload) => {
      applyProgressUpdate(payload);
    }).then((dispose) => {
      if (!mountedRef.current) {
        dispose();
      } else {
        unlisten = dispose;
      }
    });

    return () => {
      mountedRef.current = false;
      clearAutoDismiss();
      if (unlisten) {
        unlisten();
      }
    };
  }, [applyProgressUpdate, clearAutoDismiss]);

  const startSync = useCallback(
    async (input: AccountSyncInput) => {
      clearAutoDismiss();
      setMinimized(false);
      setVisible(true);
      setSyncing(true);
      setProgress(createOptimisticProgress(input));

      const res = await syncAccountProvider(input);
      if (!mountedRef.current) return;

      if (res.data) {
        applyProgressUpdate(res.data);
        return;
      }

      setSyncing(false);
      setProgress((prev) => {
        if (!prev) return null;
        return {
          ...prev,
          status: "failed",
          percent: 100,
          summary: res.message,
          steps: prev.steps.map((step) =>
            step.status === "pending" || step.status === "running"
              ? { ...step, status: "failed", detail: res.message }
              : step
          ),
          updatedAt: new Date().toISOString(),
        };
      });
    },
    [applyProgressUpdate, clearAutoDismiss]
  );

  const retryFailed = useCallback(async () => {
    if (!progress || syncing) return;
    const failedIds = progress.steps
      .filter((step) => step.status === "failed")
      .map((step) => step.id);
    if (failedIds.length === 0) return;

    await startSync({
      providerId: progress.providerId,
      stepIds: failedIds,
    });
  }, [progress, startSync, syncing]);

  const toggleMinimized = useCallback(() => {
    clearAutoDismiss();
    setMinimized((prev) => !prev);
  }, [clearAutoDismiss]);

  const dismiss = useCallback(() => {
    clearAutoDismiss();
    setVisible(false);
  }, [clearAutoDismiss]);

  return {
    progress,
    visible,
    minimized,
    syncing,
    dataRevision,
    startSync,
    retryFailed,
    toggleMinimized,
    dismiss,
  };
}
