import { useState } from "react";
import { ChevronDown, LogOut, RefreshCw } from "lucide-react";
import { formatVerifiedTime } from "./formatUtils";
import type {
  AccountConnectionStatus,
  AccountProviderDescriptor,
  AccountProviderId,
  AccountState,
} from "./types";
import "./account.css";

interface AccountCardProps {
  provider: AccountProviderDescriptor;
  state: AccountState;
  busy: boolean;
  onRequestLogin: (provider: AccountProviderDescriptor) => void;
  onRequestSubServiceAuth?: (
    providerId: AccountProviderId,
    serviceId: string
  ) => void;
  onRequestLogout: (providerId: AccountProviderId) => void;
  onRequestCheck: (providerId: AccountProviderId) => void;
  /** 可选覆盖当前时间戳（毫秒），便于确定性格式化测试 */
  nowMsOverride?: number;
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

function formatSubServiceShortName(serviceId: string, label: string): string {
  if (serviceId === "jwxt") return "教务";
  if (serviceId === "electricity") return "电费/座位";
  return label.replace(/会话$/, "");
}

function buildCompactSummaryLine(
  state: AccountState,
  verifiedText: string
): { text: string; hasCriticalSubIssue: boolean } {
  const verifiedPart =
    verifiedText !== "--" && state.status !== "unauthenticated"
      ? `${verifiedText} 校验`
      : null;

  if (state.status === "unauthenticated") {
    return { text: "尚未授权登录 · 点击展开授权", hasCriticalSubIssue: false };
  }

  if (state.status === "expired") {
    return {
      text: verifiedPart
        ? `登录已失效 · 需重新登录 · ${verifiedPart}`
        : "登录已失效 · 需重新登录",
      hasCriticalSubIssue: false,
    };
  }

  if (state.status === "error") {
    return { text: "连接异常 · 点击查看详情", hasCriticalSubIssue: false };
  }

  if (state.status === "checking") {
    return { text: "正在校验会话", hasCriticalSubIssue: false };
  }

  // authenticated：若存在子服务，同时展示正常项与失效/未授权项，避免折叠态掩盖需补充授权的子服务
  const parts: string[] = [];
  let hasCriticalSubIssue = false;

  if (state.subSessions.length > 0) {
    const activeLabels: string[] = [];
    const issueLabels: string[] = [];
    for (const sub of state.subSessions) {
      if (sub.status === "authenticated") {
        if (sub.serviceId === "jwxt") {
          activeLabels.push("教务");
        } else if (sub.serviceId === "electricity") {
          activeLabels.push("电费", "座位");
        } else {
          activeLabels.push(sub.label.replace(/会话$/, ""));
        }
      } else if (sub.status === "expired") {
        hasCriticalSubIssue = true;
        issueLabels.push(
          `${formatSubServiceShortName(sub.serviceId, sub.label)}已失效`
        );
      } else if (sub.status === "error") {
        hasCriticalSubIssue = true;
        issueLabels.push(
          `${formatSubServiceShortName(sub.serviceId, sub.label)}异常`
        );
      } else if (sub.status === "unauthenticated") {
        issueLabels.push(
          `${formatSubServiceShortName(sub.serviceId, sub.label)}未授权`
        );
      }
    }

    if (activeLabels.length > 0) {
      parts.push(...activeLabels);
    }
    if (issueLabels.length > 0) {
      parts.push(...issueLabels);
    }
    if (parts.length === 0) {
      parts.push(state.displayName || state.accountIdentifier || "会话有效");
    }
  } else {
    parts.push(state.displayName || state.accountIdentifier || "会话有效");
  }

  if (verifiedPart) {
    parts.push(verifiedPart);
  }

  return { text: parts.join(" · "), hasCriticalSubIssue };
}

export function AccountCard({
  provider,
  state,
  busy,
  onRequestLogin,
  onRequestSubServiceAuth,
  onRequestLogout,
  onRequestCheck,
  nowMsOverride,
}: AccountCardProps) {
  const [expanded, setExpanded] = useState(false);
  const [confirmingLogout, setConfirmingLogout] = useState(false);

  const meta = getStatusMeta(state.status);
  const isPortal = provider.id === "portal";
  const verifiedText = formatVerifiedTime(state.lastVerifiedAt, nowMsOverride);
  const summary = buildCompactSummaryLine(state, verifiedText);

  const hasMetaValues = Boolean(
    state.accountIdentifier || state.displayName || state.lastVerifiedAt
  );
  const showDistinctMajor = Boolean(
    isPortal &&
      state.majorName &&
      (!state.className || !state.className.includes(state.majorName))
  );
  const showChaoxingNickname = Boolean(
    !isPortal &&
      state.displayName &&
      state.displayName !== state.accountIdentifier
  );

  const noticeText =
    state.statusDetail ??
    (state.status !== "authenticated" ? meta.helper : null);

  const handleToggle = () => {
    setExpanded((prev) => {
      const next = !prev;
      if (!next) {
        setConfirmingLogout(false);
      }
      return next;
    });
  };

  const handleConfirmLogout = () => {
    setConfirmingLogout(false);
    onRequestLogout(provider.id);
  };

  return (
    <article
      className={`account-card account-card--${state.status}${expanded ? " is-expanded" : " is-compact"}`}
      data-testid={`account-card-${provider.id}`}
      data-status={state.status}
      data-expanded={expanded ? "true" : "false"}
    >
      <button
        type="button"
        className="account-card__toggle"
        aria-expanded={expanded}
        onClick={handleToggle}
        data-testid={`account-card-toggle-${provider.id}`}
      >
        <span className="account-card__head-row">
          <span className="account-card__title-lead">
            <span
              className={`account-status-dot account-status-dot--${state.status}`}
              aria-hidden="true"
            />
            <span className="account-card__name">{provider.name}</span>
          </span>

          <span className="account-card__head-right">
            <span
              className={`account-status-text account-status-text--${state.status}`}
            >
              {meta.label}
            </span>
            <ChevronDown
              size={16}
              strokeWidth={1.9}
              className={`account-card__chevron${expanded ? " is-open" : ""}`}
              aria-hidden="true"
            />
          </span>
        </span>

        {!expanded && (
          <span
            className={`account-card__summary-line tabular${summary.hasCriticalSubIssue ? " is-critical" : ""}`}
            data-testid={`account-card-summary-${provider.id}`}
          >
            {summary.text}
          </span>
        )}
      </button>

      {expanded && (
        <div
          className="account-card__body"
          data-testid={`account-card-details-${provider.id}`}
        >
          {state.status !== "authenticated" && (
            <p className="account-card__scope">{provider.scopeSummary}</p>
          )}

          {hasMetaValues && (
            <dl className="account-card__meta-grid">
              <div className="account-card__meta-item">
                <dt>{isPortal ? "绑定学号" : "绑定账号"}</dt>
                <dd className="tabular">{state.accountIdentifier ?? "--"}</dd>
              </div>
              <div className="account-card__meta-item">
                <dt>最近校验</dt>
                <dd className="tabular">{verifiedText}</dd>
              </div>
              {showChaoxingNickname && (
                <div className="account-card__meta-item account-card__meta-item--span2">
                  <dt>姓名 / 昵称</dt>
                  <dd>{state.displayName}</dd>
                </div>
              )}
              {showDistinctMajor && (
                <div className="account-card__meta-item account-card__meta-item--span2">
                  <dt>专业</dt>
                  <dd>{state.majorName}</dd>
                </div>
              )}
            </dl>
          )}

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
                      <span className="account-subsessions__label">
                        {sub.label}
                      </span>
                      <span className="account-subsessions__host">
                        {sub.host}
                      </span>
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
                              onRequestSubServiceAuth(
                                provider.id,
                                sub.serviceId
                              )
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

          {noticeText && <p className="account-card__notice">{noticeText}</p>}

          <div className="account-card__actions">
            {state.status === "unauthenticated" && (
              <button
                type="button"
                className="btn-primary account-card__btn"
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
                  className="btn-primary account-card__btn"
                  disabled={busy}
                  onClick={() => onRequestLogin(provider)}
                >
                  重新登录
                </button>
                <button
                  type="button"
                  className="btn-secondary account-card__btn"
                  disabled={busy}
                  onClick={() => setConfirmingLogout(true)}
                >
                  <LogOut size={14} strokeWidth={1.8} aria-hidden="true" />
                  <span>退出账号</span>
                </button>
              </>
            )}

            {state.status === "authenticated" && (
              <>
                <button
                  type="button"
                  className="btn-secondary account-card__btn"
                  disabled={busy}
                  onClick={() => onRequestCheck(provider.id)}
                >
                  <RefreshCw size={14} strokeWidth={1.8} aria-hidden="true" />
                  <span>检查状态</span>
                </button>
                <button
                  type="button"
                  className="btn-secondary account-card__btn"
                  disabled={busy}
                  onClick={() => setConfirmingLogout(true)}
                >
                  <LogOut size={14} strokeWidth={1.8} aria-hidden="true" />
                  <span>退出账号</span>
                </button>
              </>
            )}

            {state.status === "error" && (
              <>
                <button
                  type="button"
                  className="btn-primary account-card__btn"
                  disabled={busy}
                  onClick={() => onRequestLogin(provider)}
                >
                  重新登录
                </button>
                <button
                  type="button"
                  className="btn-secondary account-card__btn"
                  disabled={busy}
                  onClick={() => onRequestCheck(provider.id)}
                >
                  重试校验
                </button>
              </>
            )}

            {state.status === "checking" && (
              <button
                type="button"
                className="btn-secondary account-card__btn"
                disabled
              >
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
                  className="account-card__btn account-card__btn--danger-outline"
                  disabled={busy}
                  onClick={handleConfirmLogout}
                >
                  <LogOut size={14} strokeWidth={1.8} aria-hidden="true" />
                  <span>确认退出</span>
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
        </div>
      )}
    </article>
  );
}
