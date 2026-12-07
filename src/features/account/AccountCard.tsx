import { useState } from "react";
import { AlertCircle, CheckCircle2, Circle, LogOut, RefreshCw } from "lucide-react";
import type {
  AccountConnectionStatus,
  AccountProviderDescriptor,
  AccountState,
} from "./types";
import "./account.css";

interface AccountCardProps {
  provider: AccountProviderDescriptor;
  state: AccountState;
  busy: boolean;
  onRequestLogin: (provider: AccountProviderDescriptor) => void;
  onRequestSubServiceAuth?: (providerId: string, serviceId: string) => void;
  onRequestLogout: (providerId: string) => void;
  onRequestCheck: (providerId: string) => void;
}

function getStatusMeta(status: AccountConnectionStatus): {
  label: string;
  helper: string;
} {
  switch (status) {
    case "authenticated":
      return {
        label: "已登录",
        helper: "会话有效，可正常同步对应功能数据",
      };
    case "expired":
      return {
        label: "登录已失效",
        helper: "登录凭证已过期，请通过 WebView 重新授权登录",
      };
    case "checking":
      return {
        label: "校验中",
        helper: "正在向后端确认当前会话状态",
      };
    case "error":
      return {
        label: "连接异常",
        helper: "无法连接目标服务，请稍后重试或重新授权",
      };
    case "unauthenticated":
    default:
      return {
        label: "未登录",
        helper: "尚未授权登录，相关页面暂以占位符展示",
      };
  }
}

function renderStatusIcon(status: AccountConnectionStatus) {
  switch (status) {
    case "authenticated":
      return <CheckCircle2 size={14} strokeWidth={2} aria-hidden="true" />;
    case "expired":
    case "error":
      return <AlertCircle size={14} strokeWidth={2} aria-hidden="true" />;
    default:
      return <Circle size={13} strokeWidth={1.8} aria-hidden="true" />;
  }
}

export function AccountCard({
  provider,
  state,
  busy,
  onRequestLogin,
  onRequestSubServiceAuth,
  onRequestLogout,
  onRequestCheck,
}: AccountCardProps) {
  const [confirmingLogout, setConfirmingLogout] = useState(false);
  const meta = getStatusMeta(state.status);
  const hasAcademicProfile = provider.id === "portal";

  const handleConfirmLogout = () => {
    setConfirmingLogout(false);
    onRequestLogout(provider.id);
  };

  return (
    <article
      className={`account-card account-card--${state.status}`}
      data-testid={`account-card-${provider.id}`}
      data-status={state.status}
    >
      <div className="account-card__head">
        <div>
          <h2 className="account-card__name">{provider.name}</h2>
          <p className="account-card__scope">{provider.scopeSummary}</p>
        </div>

        <span
          className={`account-status-badge account-status-badge--${state.status}`}
        >
          {renderStatusIcon(state.status)}
          <span>{meta.label}</span>
        </span>
      </div>

      <dl className="account-card__meta-grid">
        <div className="account-card__meta-item">
          <dt>{hasAcademicProfile ? "学号" : "绑定账号"}</dt>
          <dd className="tabular">{state.accountIdentifier ?? "--"}</dd>
        </div>
        <div className="account-card__meta-item">
          <dt>{hasAcademicProfile ? "姓名" : "姓名 / 昵称"}</dt>
          <dd>{state.displayName ?? "--"}</dd>
        </div>
        <div className="account-card__meta-item">
          <dt>最近校验</dt>
          <dd className="tabular">{state.lastVerifiedAt ?? "--"}</dd>
        </div>
        {hasAcademicProfile && (
          <>
            <div className="account-card__meta-item">
              <dt>专业</dt>
              <dd>{state.majorName ?? "--"}</dd>
            </div>
            <div className="account-card__meta-item account-card__meta-item--span2">
              <dt>班级</dt>
              <dd>{state.className ?? "--"}</dd>
            </div>
          </>
        )}
      </dl>

      {state.subSessions.length > 0 && (
        <div className="account-subsessions" aria-label="子服务会话状态">
          {state.subSessions.map((sub) => {
            const subMeta = getStatusMeta(sub.status);
            return (
              <div
                key={sub.serviceId}
                className="account-subsessions__row"
                data-testid={`subsession-${sub.serviceId}`}
                data-status={sub.status}
              >
                <div className="account-subsessions__info">
                  <span className="account-subsessions__label">{sub.label}</span>
                  <span className="account-subsessions__host">{sub.host}</span>
                </div>
                <div className="account-subsessions__right">
                  {onRequestSubServiceAuth &&
                    sub.serviceId === "electricity" &&
                    sub.status !== "authenticated" && (
                      <button
                        type="button"
                        className="account-subsessions__action"
                        disabled={busy}
                        onClick={() =>
                          onRequestSubServiceAuth(provider.id, sub.serviceId)
                        }
                      >
                        补充授权
                      </button>
                    )}
                  <span
                    className={`account-subsessions__pill account-subsessions__pill--${sub.status}`}
                  >
                    {subMeta.label}
                  </span>
                </div>
              </div>
            );
          })}
        </div>
      )}

      <p className="account-card__notice">{state.statusDetail ?? meta.helper}</p>

      <div className="account-card__actions">
        {state.status === "unauthenticated" && (
          <button
            type="button"
            className="btn-primary"
            disabled={busy}
            onClick={() => onRequestLogin(provider)}
          >
            授权登录
          </button>
        )}

        {state.status === "expired" && (
          <>
            <button
              type="button"
              className="btn-primary"
              disabled={busy}
              onClick={() => onRequestLogin(provider)}
            >
              重新登录
            </button>
            <button
              type="button"
              className="btn-secondary"
              disabled={busy}
              onClick={() => setConfirmingLogout(true)}
            >
              <LogOut size={15} strokeWidth={1.8} aria-hidden="true" />
              <span>退出账号</span>
            </button>
          </>
        )}

        {state.status === "authenticated" && (
          <>
            <button
              type="button"
              className="btn-secondary"
              disabled={busy}
              onClick={() => onRequestCheck(provider.id)}
            >
              <RefreshCw size={15} strokeWidth={1.8} aria-hidden="true" />
              <span>检查状态</span>
            </button>
            <button
              type="button"
              className="btn-secondary"
              disabled={busy}
              onClick={() => setConfirmingLogout(true)}
            >
              <LogOut size={15} strokeWidth={1.8} aria-hidden="true" />
              <span>退出账号</span>
            </button>
          </>
        )}

        {state.status === "error" && (
          <>
            <button
              type="button"
              className="btn-primary"
              disabled={busy}
              onClick={() => onRequestLogin(provider)}
            >
              重新登录
            </button>
            <button
              type="button"
              className="btn-secondary"
              disabled={busy}
              onClick={() => onRequestCheck(provider.id)}
            >
              重试校验
            </button>
          </>
        )}

        {state.status === "checking" && (
          <button type="button" className="btn-secondary" disabled>
            正在校验会话
          </button>
        )}
      </div>

      {confirmingLogout && (
        <div
          className="account-card__confirm"
          role="alertdialog"
          aria-label="确认退出账号"
        >
          <span>
            退出后将清除 {provider.name} 的本地加密会话与对应缓存数据。
          </span>
          <div className="account-card__confirm-actions">
            <button
              type="button"
              className="btn-primary"
              onClick={handleConfirmLogout}
            >
              确认退出
            </button>
            <button
              type="button"
              className="btn-ghost"
              onClick={() => setConfirmingLogout(false)}
            >
              取消
            </button>
          </div>
        </div>
      )}
    </article>
  );
}
