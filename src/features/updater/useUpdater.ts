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

  const checkUpdates = useCallback(
    async (options?: { silent?: boolean }) => {
      const silent = options?.silent ?? false;
      if (checkingRef.current) return;

      checkingRef.current = true;
      setChecking(true);
      if (!silent) {
        setFeedback(null);
      }

      const res = await checkForAppUpdate();

      checkingRef.current = false;
      if (!mountedRef.current) return;
      setChecking(false);

      if (res.data) {
        setLastCheck(res.data);

        if (res.data.hasUpdate && res.data.latestVersion) {
          const currentIgnored = getIgnoredUpdateVersion();
          setIgnoredVersionState(currentIgnored);

          if (!silent || !isVersionIgnored(res.data.latestVersion, currentIgnored)) {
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
    },
    []
  );

  useEffect(() => {
    mountedRef.current = true;
    let unlisten: (() => void) | null = null;
    let startupTimer: number | null = null;

    void getUpdaterStatus().then((res) => {
      if (!mountedRef.current || !res.data) return;
      setRuntimeStatus(res.data);
    });

    void subscribeUpdateProgress((payload) => {
      if (!mountedRef.current) return;
      setProgress(payload);
      if (payload.stage === "error") {
        setUpdating(false);
        setFeedback(payload.message);
      } else if (
        payload.stage === "ready" ||
        payload.stage === "opened_browser" ||
        payload.stage === "opened_installer" ||
        payload.stage === "permission_required"
      ) {
        setUpdating(false);
        setFeedback(payload.message);
      }
    }).then((dispose) => {
      if (!mountedRef.current) {
        dispose();
      } else {
        unlisten = dispose;
      }
    });

    // 仅在真实 Tauri 客户端中延迟执行启动静默检查，避免影响首屏渲染或单元测试
    if (isTauriRuntime()) {
      startupTimer = window.setTimeout(() => {
        void checkUpdates({ silent: true });
      }, STARTUP_SILENT_CHECK_DELAY_MS);
    }

    return () => {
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
    if (updating) return;
    setUpdating(true);
    setFeedback(null);

    if (lastCheck?.latestVersion) {
      clearIgnoredUpdateVersion();
      setIgnoredVersionState(null);
    }

    const res = await installOrOpenUpdate();
    if (!mountedRef.current) return;

    if (res.data) {
      setProgress(res.data);
    }

    if (!res.ok) {
      setUpdating(false);
      setFeedback(res.message);
      return;
    }

    setUpdating(false);
    setFeedback(res.message);
  }, [lastCheck, updating]);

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
  };
}
