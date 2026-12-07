import { useEffect } from "react";
import { ExternalLink, ShieldCheck, X } from "lucide-react";
import type { AccountProviderDescriptor, WebViewLoginInput } from "./types";
import "./account.css";

interface AccountLoginModalProps {
  provider: AccountProviderDescriptor | null;
  submitting: boolean;
  onClose: () => void;
  onStartWebView: (input: WebViewLoginInput) => void;
}

/**
 * WebView 授权登录引导弹窗：
 * 按三份接口参考的安全规范，不收集或保存明文密码，登录全程在官方网页 WebView 中完成，
 * 完成后由后端 CookieManager 安全接管会话 Cookie。
 */
export function AccountLoginModal({
  provider,
  submitting,
  onClose,
  onStartWebView,
}: AccountLoginModalProps) {
  useEffect(() => {
    if (!provider) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        onClose();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [provider, onClose]);

  if (!provider) {
    return null;
  }

  return (
    <div
      className="account-modal-backdrop"
      role="presentation"
      onClick={(event) => {
        if (event.target === event.currentTarget) {
          onClose();
        }
      }}
    >
      <div
        className="account-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="account-login-modal-title"
      >
        <div className="account-modal__head">
          <div>
            <h2 id="account-login-modal-title" className="account-modal__title">
              授权登录{provider.name}
            </h2>
            <p className="account-modal__desc">{provider.scopeSummary}</p>
          </div>
          <button
            type="button"
            className="account-modal__close"
            onClick={onClose}
            aria-label="关闭授权窗口"
          >
            <X size={18} strokeWidth={1.8} />
          </button>
        </div>

        <div className="account-modal__entry">
          <span className="account-modal__entry-label">登录入口</span>
          <span className="account-modal__entry-url">{provider.loginEntryUrl}</span>
        </div>

        <ol className="account-modal__steps">
          {provider.authSteps.map((step) => (
            <li key={step}>{step}</li>
          ))}
        </ol>

        <div className="account-modal__security">
          <ShieldCheck size={16} strokeWidth={1.9} aria-hidden="true" />
          <span>不采集或保存明文密码，登录验证均在官方页面内完成。</span>
        </div>

        <div className="account-modal__actions">
          <button
            type="button"
            className="btn-primary"
            disabled={submitting}
            onClick={() => onStartWebView({ providerId: provider.id })}
          >
            <ExternalLink size={15} strokeWidth={1.9} aria-hidden="true" />
            <span>{submitting ? "正在唤起 WebView" : "启动 WebView 登录"}</span>
          </button>
          <button type="button" className="btn-secondary" onClick={onClose}>
            取消
          </button>
        </div>
      </div>
    </div>
  );
}
