import { useCallback, useEffect, useRef, useState } from "react";
import { AlertCircle, ChevronRight, Cloud, Loader2, RefreshCw } from "lucide-react";
import type { AccountSubPageId } from "../../app/navigation";
import type { ApiResponse } from "../../platform/contracts";
import { SCHOOL_MANIFEST } from "../../platform/schoolConfig";
import type { ThemePreference } from "../../app/theme";
import {
  FloatingNotice,
  type FloatingNoticeAction,
  type FloatingNoticeTone,
} from "../../shared/FloatingNotice";
import {
  clearMemorySnapshots,
  readMemorySnapshot,
  writeMemorySnapshot,
} from "../../shared/snapshotCache";
import { getCloudStatus, type CloudStatusOverview } from "../cloud";
import {
  DataAndLogsSectionCard,
  FriendLinksSectionCard,
  type SystemNoticePayload,
} from "../system";
import { UpdateSectionCard, type UpdaterController } from "../updater";
import { AccountCard } from "./AccountCard";
import { AccountLoginModal } from "./AccountLoginModal";
import { AccountProfileCard } from "./AccountProfileCard";
import {
  checkAccountSession,
  createDefaultAccountState,
  listAccountStates,
  logoutAccount,
  startWebViewLogin,
} from "./api";
import { ACCOUNT_PROVIDERS } from "./providers";
import type {
  AccountProviderDescriptor,
  AccountProviderId,
  AccountState,
  AccountSyncInput,
  WebViewLoginInput,
} from "./types";
import "./account.css";

interface AccountPageProps {
  themePreference: ThemePreference;
  onChangeThemePreference: (pref: ThemePreference) => void;
  updater: UpdaterController;
  dataRevision?: number;
  onOpenSubPage?: (page: AccountSubPageId) => void;
  onSessionChange?: (providerId?: AccountProviderId) => void;
  onStartDataSync?: (input: AccountSyncInput) => Promise<void> | void;
}

const THEME_OPTIONS: readonly { id: ThemePreference; label: string }[] = [
  { id: "light", label: "浅色" },
  { id: "dark", label: "深色" },
  { id: "system", label: "跟随系统" },
];

type AccountLoadPhase = "loading" | "ready" | "error";

const LOAD_FALLBACK_ERROR = "读取账号会话状态失败";

export function AccountPage({
  themePreference,
  onChangeThemePreference,
  updater,
  dataRevision = 0,
  onOpenSubPage,
  onStartDataSync,
  onSessionChange,
}: AccountPageProps) {
  const [cloudOverview, setCloudOverview] = useState<CloudStatusOverview | null>(null);
  const [statesMap, setStatesMap] = useState<
    Record<AccountProviderId, AccountState>
  >(() => {
    const cached = readMemorySnapshot<Record<AccountProviderId, AccountState>>(
      "account.statesMap", dataRevision
    );
    if (cached) return cached;
    return {
      portal: createDefaultAccountState("portal"),
      chaoxing: createDefaultAccountState("chaoxing"),
    };
  });
  const [loginTarget, setLoginTarget] = useState<AccountProviderDescriptor | null>(
    null
  );
  const [busyByProvider, setBusyByProvider] = useState<
    Partial<Record<AccountProviderId, boolean>>
  >({});
  const [feedback, setFeedback] = useState<string | null>(null);
  const [feedbackTone, setFeedbackTone] = useState<FloatingNoticeTone>("info");
  const [feedbackActions, setFeedbackActions] = useState<
    FloatingNoticeAction[] | undefined
  >(undefined);
  const [feedbackSource, setFeedbackSource] = useState<
    "account" | "updater" | "system"
  >("account");
  const [loadReloadTick, setLoadReloadTick] = useState(0);
  const [hasLoadError, setHasLoadError] = useState(false);
  // 首屏读取完成前显示「校验中」，失败且无可用数据时显示独立错误态；
  // 已有内存快照时首帧直接复用快照，不显示加载态。
  const [loadPhase, setLoadPhase] = useState<AccountLoadPhase>(() =>
    readMemorySnapshot<Record<AccountProviderId, AccountState>>(
      "account.statesMap",
      dataRevision
    )
      ? "ready"
      : "loading"
  );
  const [loadErrorMessage, setLoadErrorMessage] = useState<string | null>(null);

  const mountedRef = useRef(true);
  const statesVersion = useRef(0);
  const busyRef = useRef<Partial<Record<AccountProviderId, boolean>>>({});
  // 是否已有可展示的账号数据（首帧快照或任一次成功读取），用于决定失败时是否进入独立错误态
  const hasUsableDataRef = useRef(
    readMemorySnapshot<Record<AccountProviderId, AccountState>>(
      "account.statesMap",
      dataRevision
    ) != null
  );

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const setProviderBusy = (providerId: AccountProviderId, value: boolean) => {
    busyRef.current[providerId] = value;
    setBusyByProvider((prev) => {
      if (Boolean(prev[providerId]) === value) return prev;
      return { ...prev, [providerId]: value };
    });
  };

  const isUpdaterDownloading =
    updater.progress?.stage === "downloading" ||
    updater.progress?.stage === "installing";
  const lastUpdaterFeedbackRef = useRef<string | null>(null);
  const feedbackSourceRef = useRef<"account" | "updater" | "system">("account");
  feedbackSourceRef.current = feedbackSource;

  useEffect(() => {
    const nextFeedback = !isUpdaterDownloading ? updater.feedback : null;
    if (nextFeedback === lastUpdaterFeedbackRef.current) {
      return;
    }
    lastUpdaterFeedbackRef.current = nextFeedback;

    if (nextFeedback) {
      setFeedbackSource("updater");
      setFeedbackTone(updater.progress?.stage === "error" ? "error" : "info");
      setFeedbackActions(undefined);
      setFeedback(nextFeedback);
    } else if (feedbackSourceRef.current === "updater") {
      setFeedback(null);
      setFeedbackActions(undefined);
    }
  }, [isUpdaterDownloading, updater.feedback, updater.progress?.stage]);

  const publishChildNotice = useCallback(
    (notice: SystemNoticePayload | null) => {
      if (updater.feedback) {
        updater.clearFeedback();
      }
      if (!notice) {
        setFeedback(null);
        setFeedbackActions(undefined);
        return;
      }
      setFeedbackSource("system");
      setFeedbackTone(notice.tone);
      setFeedbackActions(notice.actions);
      setFeedback(notice.message);
    },
    [updater]
  );

  const handleCloseNotice = () => {
    if (feedbackSource === "updater") {
      updater.clearFeedback();
    }
    setFeedback(null);
    setFeedbackActions(undefined);
  };

  useEffect(() => {
    const version = ++statesVersion.current;
    let active = true;
    const applyLoadFailure = (message: string) => {
      setHasLoadError(true);
      setFeedbackSource("account");
      setFeedbackTone("error");
      setFeedbackActions(undefined);
      setFeedback(message);
      setLoadErrorMessage(message);
      // 已有可用数据时保留卡片仅以提示条告知；从未成功读取过才进入独立错误态
      if (!hasUsableDataRef.current) {
        setLoadPhase("error");
      }
    };
    void listAccountStates()
      .then((res) => {
        if (!active || version !== statesVersion.current) return;
        if (!res.ok) {
          applyLoadFailure(res.message || LOAD_FALLBACK_ERROR);
          return;
        }
        setHasLoadError(false);
        setLoadErrorMessage(null);
        hasUsableDataRef.current = true;
        setLoadPhase("ready");
        const list = res.data;
        if (!list) return;
        setStatesMap((prev) => {
          const next: Record<AccountProviderId, AccountState> = { ...prev };
          for (const item of list) {
            next[item.providerId] = item;
          }
          writeMemorySnapshot("account.statesMap", next, dataRevision);
          return next;
        });
      })
      .catch((error: unknown) => {
        if (!active || version !== statesVersion.current) return;
        applyLoadFailure(
          error instanceof Error && error.message
            ? error.message
            : LOAD_FALLBACK_ERROR
        );
      });
    void getCloudStatus(false).then((res) => {
      if (active && res.ok && res.data) {
        setCloudOverview(res.data);
      }
    });
    return () => {
      active = false;
    };
  }, [dataRevision, loadReloadTick]);

  const handleRetryLoad = () => {
    setFeedback(null);
    if (!hasUsableDataRef.current) {
      setLoadPhase("loading");
    }
    setLoadReloadTick((n) => n + 1);
  };

  const runProviderAction = async (
    providerId: AccountProviderId,
    request: () => Promise<ApiResponse<AccountState>>
  ) => {
    if (busyRef.current[providerId]) return;
    setProviderBusy(providerId, true);
    try {
      const res = await request();
      if (!mountedRef.current) return;
      const nextState = res.data;
      if (nextState) {
        statesVersion.current++;
        setStatesMap((prev) => {
          const next = { ...prev, [providerId]: nextState };
          writeMemorySnapshot("account.statesMap", next, dataRevision);
          return next;
        });
      }
      setHasLoadError(false);
      if (updater.feedback) {
        updater.clearFeedback();
      }
      setFeedbackSource("account");
      setFeedbackTone(res.ok ? "info" : "error");
      setFeedbackActions(undefined);
      setFeedback(res.message);
    } finally {
      if (mountedRef.current) setProviderBusy(providerId, false);
    }
  };

  // 授权窗口返回或退出成功时，用户可能已经切到其他页面。
  const invalidateSession = (providerId?: AccountProviderId) => {
    clearMemorySnapshots();
    onSessionChange?.(providerId);
  };

  const handleStartWebView = (input: WebViewLoginInput) =>
    runProviderAction(input.providerId, async () => {
      const res = await startWebViewLogin(input);
      if (res.ok && res.data?.status === "authenticated") {
        invalidateSession(input.providerId);
        void onStartDataSync?.({
          providerId: input.providerId,
          stepIds:
            input.targetSubService === "electricity"
              ? ["electricity", "library_seat"]
              : undefined,
        });
      }
      if (mountedRef.current) {
        setLoginTarget((prev) => (prev?.id === input.providerId ? null : prev));
      }
      return res;
    });

  const handleLogout = (providerId: AccountProviderId) =>
    runProviderAction(providerId, async () => {
      const res = await logoutAccount({ providerId });
      if (res.ok) invalidateSession(providerId);
      return res;
    });

  const handleCheckSession = (providerId: AccountProviderId) =>
    runProviderAction(providerId, () => checkAccountSession(providerId));

  const portalState =
    statesMap.portal ?? createDefaultAccountState("portal");
  const chaoxingState =
    statesMap.chaoxing ?? createDefaultAccountState("chaoxing");
  const isLoginSubmitting = Boolean(
    loginTarget != null && busyByProvider[loginTarget.id]
  );

  return (
    <div className="account-page">
      <header className="page-header account-page__header">
        <div>
          <h1 className="page-header__title">个人中心</h1>
          <p className="page-header__subtitle">管理云账号、校园连接、同步与版本</p>
        </div>
      </header>

      <FloatingNotice
        message={
          loadPhase !== "error" || feedbackSource !== "account"
            ? feedback
            : null
        }
        tone={
          (hasLoadError && feedbackSource === "account") ||
          feedbackTone === "error"
            ? "error"
            : "info"
        }
        actions={
          hasLoadError && feedbackSource === "account"
            ? [{ label: "重试", onClick: handleRetryLoad }]
            : feedbackActions
        }
        onClose={handleCloseNotice}
      />

      {SCHOOL_MANIFEST.capabilities.cloudSync && onOpenSubPage && (
        <section className="account-section" aria-label="云账号与跨设备服务">
          <h2 className="account-group-label">云服务</h2>
          <button
            type="button"
            className="account-entry-card"
            onClick={() => onOpenSubPage("cloud-account")}
          >
            <div className="account-entry-card__lead">
              <span className="account-entry-card__icon" aria-hidden="true">
                <Cloud size={18} strokeWidth={1.9} />
              </span>
              <div className="account-entry-card__body">
                <div className="account-entry-card__title">
                  {cloudOverview?.session
                    ? cloudOverview.session.displayName || cloudOverview.session.email
                    : "SuperWZBC 云账号"}
                </div>
                <div className="account-entry-card__desc tabular">
                  {cloudOverview?.session
                    ? `已登录 · ${cloudOverview.session.email} · 本地 v${cloudOverview.localCloudVersion}`
                    : "使用邀请码注册或登录，实现跨设备同步、云端备份与 AI MCP 接入"}
                </div>
              </div>
            </div>
            <span className="account-entry-card__trailing" aria-hidden="true">
              <ChevronRight size={16} strokeWidth={2} />
            </span>
          </button>

          <div className="account-cloud-strip">
            <button
              type="button"
              className="account-cloud-chip"
              onClick={() => onOpenSubPage("backup-restore")}
            >
              云端备份与恢复
            </button>
            <button
              type="button"
              className="account-cloud-chip"
              onClick={() => onOpenSubPage("sync-conflicts")}
            >
              同步冲突
              {cloudOverview && cloudOverview.openConflictCount > 0
                ? `（${cloudOverview.openConflictCount}）`
                : ""}
            </button>
            {SCHOOL_MANIFEST.capabilities.mcp && (
              <button
                type="button"
                className="account-cloud-chip"
                onClick={() => onOpenSubPage("mcp-access")}
              >
                AI MCP 授权
              </button>
            )}
          </div>
        </section>
      )}

      {loadPhase === "loading" ? (
        <section
          className="account-load-state"
          role="status"
          aria-live="polite"
          data-testid="account-load-state"
        >
          <Loader2
            size={16}
            strokeWidth={1.9}
            className="account-load-state__spinner"
            aria-hidden="true"
          />
          <span>正在校验登录状态…</span>
        </section>
      ) : loadPhase === "error" ? (
        <section
          className="account-load-error"
          role="alert"
          data-testid="account-load-error"
        >
          <div className="account-load-error__head">
            <AlertCircle size={16} strokeWidth={1.9} aria-hidden="true" />
            <h2 className="account-load-error__title">账号状态读取失败</h2>
          </div>
          <p className="account-load-error__desc">
            {loadErrorMessage ?? LOAD_FALLBACK_ERROR}
          </p>
          <div className="account-load-error__actions">
            <button
              type="button"
              className="btn-secondary"
              onClick={handleRetryLoad}
            >
              重试
            </button>
          </div>
        </section>
      ) : (
        <section className="account-section" aria-label="账号">
          <h2 className="account-group-label">校园账号（仅本机保存）</h2>

          <AccountProfileCard
            portalState={portalState}
            chaoxingState={chaoxingState}
            totalProviders={ACCOUNT_PROVIDERS.length}
          />

          <div className="account-grid" aria-label="外部账号连接">
            {ACCOUNT_PROVIDERS.map((provider) => (
              <AccountCard
                key={provider.id}
                provider={provider}
                state={
                  statesMap[provider.id] ??
                  createDefaultAccountState(provider.id)
                }
                busy={Boolean(busyByProvider[provider.id])}
                onRequestLogin={(target) => setLoginTarget(target)}
                onRequestSubServiceAuth={(providerId, serviceId) =>
                  void handleStartWebView({
                    providerId,
                    targetSubService: serviceId,
                  })
                }
                onRequestLogout={handleLogout}
                onRequestCheck={handleCheckSession}
              />
            ))}
          </div>
        </section>
      )}

      <section className="account-section" aria-label="偏好">
        <h2 className="account-group-label">偏好</h2>

        {onOpenSubPage && (
          <button
            type="button"
            className="account-entry-card"
            onClick={() => onOpenSubPage("sync-settings")}
          >
            <div className="account-entry-card__lead">
              <span className="account-entry-card__icon" aria-hidden="true">
                <RefreshCw size={17} strokeWidth={1.9} />
              </span>
              <div className="account-entry-card__body">
                <div className="account-entry-card__title">自动获取与同步</div>
                <div className="account-entry-card__desc">
                  本机自动抓取频率、云端同步范围、隐私边界与最近记录
                </div>
              </div>
            </div>
            <span className="account-entry-card__trailing" aria-hidden="true">
              <ChevronRight size={16} strokeWidth={2} />
            </span>
          </button>
        )}

        <div className="account-pref-card">
          <div>
            <h3 className="account-pref-card__title">外观主题</h3>
            <p className="account-pref-card__desc">浅色、深色或跟随系统</p>
          </div>

          <div
            className="theme-segmented"
            role="radiogroup"
            aria-label="选择外观主题"
          >
            {THEME_OPTIONS.map((option) => {
              const active = themePreference === option.id;
              return (
                <button
                  key={option.id}
                  type="button"
                  role="radio"
                  aria-checked={active}
                  className={`theme-segmented__item ${active ? "is-active" : ""}`}
                  onClick={() => onChangeThemePreference(option.id)}
                >
                  {option.label}
                </button>
              );
            })}
          </div>
        </div>

        <DataAndLogsSectionCard
          onNotify={publishChildNotice}
          onLocalDataCleared={() => {
            statesVersion.current += 1;
            setStatesMap({
              portal: createDefaultAccountState("portal"),
              chaoxing: createDefaultAccountState("chaoxing"),
            });
            setLoginTarget(null);
            updater.resetState?.();
            invalidateSession();
          }}
        />
      </section>

      <section className="account-section" aria-label="关于">
        <h2 className="account-group-label">关于</h2>
        <UpdateSectionCard updater={updater} suppressNotice />
        <FriendLinksSectionCard onNotify={publishChildNotice} />
        <p className="account-security-footnote">
          通过内置 WebView 授权，会话由系统安全存储本地加密保存，不采集明文密码。
        </p>
      </section>

      <AccountLoginModal
        provider={loginTarget}
        submitting={isLoginSubmitting}
        onClose={() => {
          if (!isLoginSubmitting) {
            setLoginTarget(null);
          }
        }}
        onStartWebView={handleStartWebView}
      />
    </div>
  );
}
