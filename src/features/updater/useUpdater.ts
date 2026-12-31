import { useCallback, useEffect, useRef, useState } from "react";
import { isTauriRuntime } from "../../platform/tauriBridge";
import {
  checkForAppUpdate,
  getUpdaterStatus,
  installOrOpenUpdate,
  relaunchApp,
  setUpdateChannel,
  subscribeUpdateProgress,
} from "./api";
import {
  clearIgnoredUpdateVersion,
  getIgnoredUpdateVersion,
  isVersionIgnored,
  setIgnoredUpdateVersion,
} from "./ignoredVersion";
import {
  resolveUpdateMode,
  type UpdateChannel,
  type UpdateCheckResult,
  type UpdateProgressPayload,
  type UpdaterController,
  type UpdaterRuntimeStatus,
} from "./types";

const STARTUP_SILENT_CHECK_DELAY_MS = 1500;

function shouldAutoCheckInBrowser(): boolean {
  if (typeof window === "undefined") return false;
  if (/jsdom/i.test(window.navigator?.userAgent ?? "")) return false;
  return typeof window.fetch === "function";
}

export function useUpdater(): UpdaterController {
  const [runtimeStatus, setRuntimeStatus] =
    useState<UpdaterRuntimeStatus | null>(null);
  const [lastCheck, setLastCheck] = useState<UpdateCheckResult | null>(null);
  const [progress, setProgress] = useState<UpdateProgressPayload | null>(null);
  const [checking, setChecking] = useState(false);
  const [updating, setUpdating] = useState(false);
  const [switchingChannel, setSwitchingChannel] = useState(false);
  const [modalOpen, setModalOpen] = useState(false);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [ignoredVersion, setIgnoredVersionState] = useState<string | null>(() =>
    getIgnoredUpdateVersion()
  );

  const mountedRef = useRef(true);
  const checkingRef = useRef(false);
  const updatingRef = useRef(false);
  const switchingRef = useRef(false);

  const isForceUpdate = Boolean(
    lastCheck?.hasUpdate && resolveUpdateMode(lastCheck) === "force"
  );
  const isForceUpdateRef = useRef(isForceUpdate);
  isForceUpdateRef.current = isForceUpdate;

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
            const mode = resolveUpdateMode(res.data);

            if (mode === "force") {
              // 强制更新无视历史忽略记录，立即弹出且锁定
              setModalOpen(true);
            } else if (mode === "optional") {
              // 可选更新：启动静默检查不弹窗，仅在更新卡片呈现入口；手动检查时弹窗
              if (!silent) {
                setModalOpen(true);
              }
            } else if (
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

    // 在真实 Tauri 客户端或浏览器运行时延迟执行启动静默检查，避免影响首屏渲染与 jsdom 单元测试
    if (isTauriRuntime() || shouldAutoCheckInBrowser()) {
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

  const setChannel = useCallback(
    async (channel: UpdateChannel) => {
      if (switchingRef.current || checkingRef.current || updatingRef.current) {
        return;
      }
      switchingRef.current = true;
      setSwitchingChannel(true);
      setFeedback(null);

      try {
        const res = await setUpdateChannel(channel);
        if (!mountedRef.current) return;
        if (!res.ok || !res.data) {
          setFeedback(res.message);
          return;
        }
        setRuntimeStatus(res.data);
        setLastCheck(null);
        setProgress(null);
        setModalOpen(false);
        setFeedback(res.message);
      } finally {
        switchingRef.current = false;
        if (mountedRef.current) {
          setSwitchingChannel(false);
        }
      }

      if (mountedRef.current) {
        await checkUpdates({ silent: false });
      }
    },
    [checkUpdates]
  );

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
    if (isForceUpdateRef.current) return;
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
    if (isForceUpdateRef.current) return;
    setModalOpen(false);
  }, []);

  const clearFeedback = useCallback(() => {
    setFeedback(null);
  }, []);

  const resetState = useCallback(() => {
    checkingRef.current = false;
    updatingRef.current = false;
    switchingRef.current = false;
    clearIgnoredUpdateVersion();
    setLastCheck(null);
    setProgress(null);
    setChecking(false);
    setUpdating(false);
    setSwitchingChannel(false);
    setModalOpen(false);
    setFeedback(null);
    setIgnoredVersionState(null);
    void getUpdaterStatus().then((res) => {
      if (mountedRef.current && res.data) {
        setRuntimeStatus(res.data);
      }
    });
  }, []);

  return {
    runtimeStatus,
    lastCheck,
    progress,
    checking,
    updating,
    switchingChannel,
    isForceUpdate,
    modalOpen,
    feedback,
    ignoredVersion,
    checkUpdates,
    setChannel,
    startUpdate,
    relaunch,
    ignoreLatestVersion,
    openModal,
    closeModal,
    clearFeedback,
    resetState,
  };
}
