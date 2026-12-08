import { useEffect, useState } from "react";
import type { ThemePreference } from "../../app/theme";
import { UpdateSectionCard, type UpdaterController } from "../updater";
import { AccountCard } from "./AccountCard";
import { AccountLoginModal } from "./AccountLoginModal";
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
  onStartDataSync?: (input: AccountSyncInput) => Promise<void> | void;
}

const THEME_OPTIONS: readonly { id: ThemePreference; label: string }[] = [
  { id: "light", label: "纯白" },
  { id: "dark", label: "纯黑" },
  { id: "system", label: "跟随系统" },
];

export function AccountPage({
  themePreference,
  onChangeThemePreference,
  updater,
  dataRevision = 0,
  onStartDataSync,
}: AccountPageProps) {
  const [statesMap, setStatesMap] = useState<Record<string, AccountState>>(() =>
    Object.fromEntries(
      ACCOUNT_PROVIDERS.map((provider) => [
        provider.id,
        createDefaultAccountState(provider.id),
      ])
    )
  );
  const [loginTarget, setLoginTarget] = useState<AccountProviderDescriptor | null>(
    null
  );
  const [busyProvider, setBusyProvider] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    void listAccountStates().then((res) => {
      if (!active || !res.data) return;
      setStatesMap((prev) => {
        const next = { ...prev };
        for (const item of res.data ?? []) {
          next[item.providerId] = item;
        }
        return next;
      });
    });
    return () => {
      active = false;
    };
  }, [dataRevision]);

  const handleStartWebView = async (input: WebViewLoginInput) => {
    setBusyProvider(input.providerId);
    const res = await startWebViewLogin(input);
    setBusyProvider(null);
    if (res.data) {
      setStatesMap((prev) => ({ ...prev, [input.providerId]: res.data! }));
    }
    setLoginTarget(null);
    setFeedback(res.message);

    if (
      res.ok &&
      res.data &&
      res.data.status === "authenticated" &&
      onStartDataSync
    ) {
      void onStartDataSync({
        providerId: input.providerId,
        stepIds:
          input.targetSubService === "electricity"
            ? ["electricity"]
            : undefined,
      });
    }
  };

  const handleLogout = async (providerId: string) => {
    setBusyProvider(providerId);
    const res = await logoutAccount({ providerId });
    setBusyProvider(null);
    if (res.data) {
      setStatesMap((prev) => ({ ...prev, [providerId]: res.data! }));
    }
    setFeedback(res.message);
  };

  const handleCheckSession = async (providerId: string) => {
    setBusyProvider(providerId);
    const res = await checkAccountSession(providerId);
    setBusyProvider(null);
    if (res.data) {
      setStatesMap((prev) => ({ ...prev, [providerId]: res.data! }));
    }
    setFeedback(res.message);
  };

  return (
    <div className="account-page">
      <header className="page-header">
        <div>
          <h1 className="page-header__title">个人中心</h1>
          <p className="page-header__subtitle">
            通过 WebView 安全管理外部校园账号会话与界面显示偏好
          </p>
        </div>
      </header>

      {feedback && (
        <div className="feedback-banner" role="status">
          <span>{feedback}</span>
          <button
            type="button"
            className="feedback-banner__close"
            onClick={() => setFeedback(null)}
          >
            关闭
          </button>
        </div>
      )}

      <section className="account-section" aria-label="外部账号连接">
        <div className="account-section__head">
          <h2 className="account-section__title">数据源账号</h2>
          <span className="account-section__count tabular">
            已注册 {ACCOUNT_PROVIDERS.length} 个主入口
          </span>
        </div>

        <div className="account-grid">
          {ACCOUNT_PROVIDERS.map((provider) => (
            <AccountCard
              key={provider.id}
              provider={provider}
              state={
                statesMap[provider.id] ?? createDefaultAccountState(provider.id)
              }
              busy={busyProvider === provider.id}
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

        <div className="account-extensible-note">
          Windows 与 Android 均通过内置 WebView 授权登录，会话 Cookie 分别由 Windows DPAPI 与 Android Keystore 本地加密保存，应用不采集或存储明文密码。
        </div>
      </section>

      <section className="account-section" aria-label="外观设置">
        <div className="account-pref-card">
          <div>
            <h2 className="account-pref-card__title">外观主题</h2>
            <p className="account-pref-card__desc">
              纯白浅色与纯黑深色之间切换，适配 Windows 与安卓显示环境
            </p>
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

      <AccountLoginModal
        provider={loginTarget}
        submitting={loginTarget != null && busyProvider === loginTarget.id}
        onClose={() => setLoginTarget(null)}
        onStartWebView={handleStartWebView}
      />
    </div>
  );
}
