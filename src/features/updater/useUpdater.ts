import { useCallback, useEffect, useRef, useState } from "react";
import { isTauriRuntime } from "../../platform/tauriBridge";
import {
  checkForAppUpdate,
  getUpdaterStatus,
  installOrOpenUpdate,
  relaunchApp,
  subscribeUpdateProgress,
} from "./api";
import {
  clearIgnoredUpdateVersion,
  getIgnoredUpdateVersion,
  isVersionIgnored,
  setIgnoredUpdateVersion,
} from "./ignoredVersion";
import type {
  UpdateCheckResult,
  UpdateProgressPayload,
  UpdaterController,
  UpdaterRuntimeStatus,
} from "./types";

const STARTUP_SILENT_CHECK_DELAY_MS = 1500;

export function useUpdater(): UpdaterController {
  const [runtimeStatus, setRuntimeStatus] =
    useState<UpdaterRuntimeStatus | null>(null);
  const [lastCheck, setLastCheck] = useState<UpdateCheckResult | null>(null);
  const [progress, setProgress] = useState<UpdateProgressPayload | null>(null);
  const [checking, setChecking] = useState(false);
  const [updating, setUpdating] = useState(false);
  const [modalOpen, setModalOpen] = useState(false);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [ignoredVersion, setIgnoredVersionState] = useState<string | null>(() =>
    getIgnoredUpdateVersion()
  );

  const mountedRef = useRef(true);
  const checkingRef = useRef(false);
  const updatingRef = useRef(false);

  const checkUpdates = useCallback(
    async (options?: { silent?: boolean }) => {
      const silent = options?.silent ?? false;
      if (checkingRef.current) return;

      checkingRef.current = true;
      setChecking(true);
      if (!silent) {
        setFeedback(null);
      }

      try {
        const res = await checkForAppUpdate();

        if (!mountedRef.current) return;

        if (res.data) {
          setLastCheck(res.data);

          if (res.data.hasUpdate && res.data.latestVersion) {
            const currentIgnored = getIgnoredUpdateVersion();
            setIgnoredVersionState(currentIgnored);

            if (
              !silent ||
              !isVersionIgnored(res.data.latestVersion, currentIgnored)
            ) {
              setModalOpen(true);
            }

            if (!silent) {
              setFeedback(res.message);
            }
            return;
          }
        }

        if (!silent) {
          setFeedback(res.message);
        }
      } finally {
        checkingRef.current = false;
        if (mountedRef.current) {
          setChecking(false);
        }
      }
    },
    []
  );

  useEffect(() => {
    mountedRef.current = true;
    let cancelled = false;
    let unlisten: (() => void) | null = null;
    let startupTimer: number | null = null;

    void getUpdaterStatus().then((res) => {
      if (cancelled || !res.data) return;
      setRuntimeStatus(res.data);
    });

    void subscribeUpdateProgress((payload) => {
      if (cancelled) return;
      setProgress(payload);
      if (payload.stage === "error") {
        updatingRef.current = false;
        setUpdating(false);
        setFeedback(payload.message);
      } else if (
        payload.stage === "ready" ||
        payload.stage === "opened_browser" ||
        payload.stage === "opened_installer" ||
        payload.stage === "permission_required"
      ) {
        updatingRef.current = false;
        setUpdating(false);
        setFeedback(payload.message);
        // 下载（可能已在后台完成）进入可重启状态时重新弹出更新弹窗提示重启；
        // UpdateModal 在没有可展示的新版本信息时会自行返回 null，重开不会产生空弹窗。
        if (payload.stage === "ready") {
          setModalOpen(true);
        }
      }
    }).then((dispose) => {
      if (cancelled) {
        dispose();
      } else {
        unlisten = dispose;
      }
    });

    // 仅在真实 Tauri 客户端中延迟执行启动静默检查，避免影响首屏渲染或单元测试
    if (isTauriRuntime()) {
      startupTimer = window.setTimeout(() => {
        if (!cancelled) {
          void checkUpdates({ silent: true });
        }
      }, STARTUP_SILENT_CHECK_DELAY_MS);
    }

    return () => {
      cancelled = true;
      mountedRef.current = false;
      if (startupTimer !== null) {
        window.clearTimeout(startupTimer);
      }
      if (unlisten) {
        unlisten();
      }
    };
  }, [checkUpdates]);

  const startUpdate = useCallback(async () => {
    if (updatingRef.current) return;
    updatingRef.current = true;
    setUpdating(true);
    setFeedback(null);

    if (lastCheck?.latestVersion) {
      clearIgnoredUpdateVersion();
      setIgnoredVersionState(null);
    }

    try {
      const res = await installOrOpenUpdate();
      if (!mountedRef.current) return;

      if (res.data) {
        setProgress(res.data);
      }

      setFeedback(res.message);
    } finally {
      updatingRef.current = false;
      if (mountedRef.current) {
        setUpdating(false);
      }
    }
  }, [lastCheck]);

  const relaunch = useCallback(async () => {
    const res = await relaunchApp();
    if (!mountedRef.current) return;
    if (!res.ok) {
      setFeedback(res.message);
    }
  }, []);

  const ignoreLatestVersion = useCallback(() => {
    const version = lastCheck?.latestVersion;
    if (version) {
      setIgnoredUpdateVersion(version);
      setIgnoredVersionState(version);
      setFeedback(`已忽略版本 v${version}，下次启动不再弹窗提醒`);
    }
    setModalOpen(false);
  }, [lastCheck]);

  const openModal = useCallback(() => {
    setModalOpen(true);
  }, []);

  const closeModal = useCallback(() => {
    setModalOpen(false);
  }, []);

  const clearFeedback = useCallback(() => {
    setFeedback(null);
  }, []);

  const resetState = useCallback(() => {
    checkingRef.current = false;
    updatingRef.current = false;
    clearIgnoredUpdateVersion();
    setLastCheck(null);
    setProgress(null);
    setChecking(false);
    setUpdating(false);
    setModalOpen(false);
    setFeedback(null);
    setIgnoredVersionState(null);
  }, []);

  return {
    runtimeStatus,
    lastCheck,
    progress,
    checking,
    updating,
    modalOpen,
    feedback,
    ignoredVersion,
    checkUpdates,
    startUpdate,
    relaunch,
    ignoreLatestVersion,
    openModal,
    closeModal,
    clearFeedback,
    resetState,
  };
}
