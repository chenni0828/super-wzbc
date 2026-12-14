import { useCallback, useEffect, useRef, useState } from "react";
import {
  subscribeAccountSyncProgress,
  syncAccountProvider,
} from "./api";
import { getProviderDescriptor } from "./providers";
import type {
  AccountProviderId,
  AccountSyncController,
  AccountSyncInput,
  AccountSyncProgress,
  SyncOverallStatus,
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
          {
            id: "library_seat",
            label: "图书馆座位",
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
  const syncingRef = useRef(false);
  const activeRunSeqRef = useRef(0);
  const activeInputRef = useRef<AccountSyncInput | null>(null);
  const latestSyncIdRef = useRef<string | null>(null);
  const progressRef = useRef<AccountSyncProgress | null>(null);
  const lastStatusRef = useRef<SyncOverallStatus | null>(null);
  const dismissedRunSeqRef = useRef<number | null>(null);
  const dismissedSyncIdRef = useRef<string | null>(null);
  const pendingQueueRef = useRef<AccountSyncInput[]>([]);
  const lastSucceededSignatureRef = useRef<string>("");
  const autoDismissTimerRef = useRef<number | null>(null);

  const clearAutoDismiss = useCallback(() => {
    if (autoDismissTimerRef.current !== null) {
      window.clearTimeout(autoDismissTimerRef.current);
      autoDismissTimerRef.current = null;
    }
  }, []);

  const applyProgressUpdate = useCallback(
    (incoming: AccountSyncProgress, expectedRunSeq?: number) => {
      if (!mountedRef.current) return;
      if (
        expectedRunSeq !== undefined &&
        expectedRunSeq !== activeRunSeqRef.current
      ) {
        return;
      }
      // 若当前有明确活跃同步任务且事件来自其他平台，忽略串扰事件（防止双平台事件互相覆盖）
      if (
        syncingRef.current &&
        activeInputRef.current &&
        incoming.providerId !== activeInputRef.current.providerId
      ) {
        return;
      }

      clearAutoDismiss();
      const prevStatus = lastStatusRef.current;
      lastStatusRef.current = incoming.status;
      latestSyncIdRef.current = incoming.syncId;
      progressRef.current = incoming;
      setProgress(incoming);

      const escalatedFailure =
        prevStatus === "running" &&
        (incoming.status === "failed" || incoming.status === "partial");
      if (escalatedFailure) {
        dismissedRunSeqRef.current = null;
        dismissedSyncIdRef.current = null;
      }

      const isDismissed =
        (activeRunSeqRef.current > 0 &&
          dismissedRunSeqRef.current === activeRunSeqRef.current) ||
        (dismissedSyncIdRef.current !== null &&
          dismissedSyncIdRef.current === incoming.syncId);
      if (!isDismissed) {
        setVisible(true);
      }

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
      if (allCleanSucceeded && !isDismissed) {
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
    let cancelled = false;
    let unlisten: (() => void) | null = null;

    void subscribeAccountSyncProgress((payload) => {
      if (cancelled) return;
      applyProgressUpdate(payload);
    }).then((dispose) => {
      if (cancelled) {
        dispose();
      } else {
        unlisten = dispose;
      }
    });

    return () => {
      cancelled = true;
      mountedRef.current = false;
      clearAutoDismiss();
      if (unlisten) {
        unlisten();
      }
    };
  }, [applyProgressUpdate, clearAutoDismiss]);

  const executeSync = useCallback(
    async (input: AccountSyncInput) => {
      syncingRef.current = true;
      const runSeq = activeRunSeqRef.current + 1;
      activeRunSeqRef.current = runSeq;
      activeInputRef.current = input;
      dismissedRunSeqRef.current = null;
      dismissedSyncIdRef.current = null;

      clearAutoDismiss();
      setMinimized(false);
      setVisible(true);
      setSyncing(true);
      const optimistic = createOptimisticProgress(input);
      lastStatusRef.current = "running";
      latestSyncIdRef.current = optimistic.syncId;
      progressRef.current = optimistic;
      setProgress(optimistic);

      try {
        const res = await syncAccountProvider(input);
        if (!mountedRef.current || activeRunSeqRef.current !== runSeq) return;

        if (res.data) {
          applyProgressUpdate(res.data, runSeq);
          return;
        }

        lastStatusRef.current = "failed";
        dismissedRunSeqRef.current = null;
        dismissedSyncIdRef.current = null;
        setVisible(true);
        setSyncing(false);
        setProgress((prev) => {
          if (!prev) return null;
          const next: AccountSyncProgress = {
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
          progressRef.current = next;
          return next;
        });
      } catch (err: unknown) {
        if (!mountedRef.current || activeRunSeqRef.current !== runSeq) return;
        const message =
          err instanceof Error && err.message ? err.message : "数据同步请求异常";
        lastStatusRef.current = "failed";
        dismissedRunSeqRef.current = null;
        dismissedSyncIdRef.current = null;
        setVisible(true);
        setSyncing(false);
        setProgress((prev) => {
          if (!prev) return null;
          const next: AccountSyncProgress = {
            ...prev,
            status: "failed",
            percent: 100,
            summary: message,
            steps: prev.steps.map((step) =>
              step.status === "pending" || step.status === "running"
                ? { ...step, status: "failed", detail: message }
                : step
            ),
            updatedAt: new Date().toISOString(),
          };
          progressRef.current = next;
          return next;
        });
      } finally {
        if (activeRunSeqRef.current === runSeq) {
          syncingRef.current = false;
          activeInputRef.current = null;
          if (mountedRef.current) {
            setSyncing(false);
            const nextTask = pendingQueueRef.current.shift();
            if (nextTask) {
              void executeSync(nextTask);
            }
          }
        }
      }
    },
    [applyProgressUpdate, clearAutoDismiss]
  );

  const startSync = useCallback(
    async (input: AccountSyncInput) => {
      if (syncingRef.current) {
        // 当前请求可能属于旧会话，只合并还没开始的同步。全量覆盖局部，局部取并集。
        const queued = pendingQueueRef.current.find((q) => q.providerId === input.providerId);
        if (queued) {
          queued.stepIds = queued.stepIds?.length && input.stepIds?.length
            ? [...new Set([...queued.stepIds, ...input.stepIds])]
            : undefined;
        } else {
          pendingQueueRef.current.push({ ...input });
        }
        return;
      }
      await executeSync(input);
    },
    [executeSync]
  );

  const retryFailed = useCallback(async () => {
    if (!progress || syncingRef.current) return;
    const failedIds = progress.steps
      .filter((step) => step.status === "failed")
      .map((step) => step.id);
    if (failedIds.length === 0) return;

    await startSync({
      providerId: progress.providerId,
      stepIds: failedIds,
    });
  }, [progress, startSync]);

  const toggleMinimized = useCallback(() => {
    clearAutoDismiss();
    setMinimized((prev) => !prev);
  }, [clearAutoDismiss]);

  const dismiss = useCallback(() => {
    clearAutoDismiss();
    dismissedRunSeqRef.current = activeRunSeqRef.current;
    dismissedSyncIdRef.current = latestSyncIdRef.current;
    setVisible(false);
  }, [clearAutoDismiss]);

  const clearProviderSync = useCallback(
    (providerId?: AccountProviderId) => {
      pendingQueueRef.current = providerId
        ? pendingQueueRef.current.filter((item) => item.providerId !== providerId)
        : [];
      const activeMatches =
        !providerId ||
        activeInputRef.current?.providerId === providerId ||
        progressRef.current?.providerId === providerId;
      if (!activeMatches) return;

      activeRunSeqRef.current += 1;
      syncingRef.current = false;
      activeInputRef.current = null;
      latestSyncIdRef.current = null;
      dismissedRunSeqRef.current = null;
      dismissedSyncIdRef.current = null;
      lastStatusRef.current = null;
      progressRef.current = null;
      clearAutoDismiss();
      setSyncing(false);
      setVisible(false);
      setProgress(null);

      if (mountedRef.current) {
        const nextTask = pendingQueueRef.current.shift();
        if (nextTask) {
          void executeSync(nextTask);
        }
      }
    },
    [clearAutoDismiss, executeSync]
  );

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
    clearProviderSync,
  };
}
