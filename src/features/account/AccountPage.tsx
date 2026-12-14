import { useEffect, useRef, useState } from "react";
import { AlertCircle, Loader2 } from "lucide-react";
import type { ApiResponse } from "../../platform/contracts";
import type { ThemePreference } from "../../app/theme";
import {
  clearMemorySnapshots,
  readMemorySnapshot,
  writeMemorySnapshot,
} from "../../shared/snapshotCache";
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
  onSessionChange?: (providerId?: AccountProviderId) => void;
  onStartDataSync?: (input: AccountSyncInput) => Promise<void> | void;
}

const THEME_OPTIONS: readonly { id: ThemePreference; label: string }[] = [
  { id: "light", label: "纯白" },
  { id: "dark", label: "纯黑" },
  { id: "system", label: "跟随系统" },
];

type AccountLoadPhase = "loading" | "ready" | "error";

const LOAD_FALLBACK_ERROR = "读取账号会话状态失败";

export function AccountPage({
  themePreference,
  onChangeThemePreference,
  updater,
  dataRevision = 0,
  onStartDataSync,
  onSessionChange,
}: AccountPageProps) {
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

  useEffect(() => {
    const version = ++statesVersion.current;
    let active = true;
    const applyLoadFailure = (message: string) => {
      setHasLoadError(true);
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
          stepIds: input.targetSubService === "electricity" ? ["electricity"] : undefined,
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
        <h1 className="page-header__title">个人中心</h1>
      </header>

      {feedback && loadPhase !== "error" && (
        <div
          className="feedback-banner"
          role={hasLoadError ? "alert" : "status"}
        >
          <span>{feedback}</span>
          <div style={{ display: "inline-flex", alignItems: "center", gap: "8px" }}>
            {hasLoadError && (
              <button
                type="button"
                className="feedback-banner__close"
                onClick={handleRetryLoad}
              >
                重试
              </button>
            )}
            <button
              type="button"
              className="feedback-banner__close"
              onClick={() => setFeedback(null)}
            >
              关闭
            </button>
          </div>
        </div>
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
        <>
          <AccountProfileCard
            portalState={portalState}
            chaoxingState={chaoxingState}
            totalProviders={ACCOUNT_PROVIDERS.length}
          />

          <section className="account-section" aria-label="外部账号连接">
            <div className="account-section__head">
              <h2 className="account-section__title">账号连接</h2>
              <span className="account-section__hint">点击卡片管理会话</span>
            </div>

            <div className="account-grid">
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
        </>
      )}

      <section className="account-section" aria-label="外观设置">
        <div className="account-pref-card">
          <div>
            <h2 className="account-pref-card__title">外观主题</h2>
            <p className="account-pref-card__desc">纯白浅色、纯黑深色或跟随系统</p>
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
      </section>

      <section className="account-section" aria-label="应用更新">
        <UpdateSectionCard updater={updater} />
      </section>

      <p className="account-security-footnote">
        均通过内置 WebView 授权，会话 Cookie 由系统安全存储本地加密保存，不采集明文密码。
      </p>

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
