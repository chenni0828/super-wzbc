import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { AlertCircle, CheckCircle2, X } from "lucide-react";
import "./FloatingNotice.css";

export type FloatingNoticeTone = "info" | "error";

export interface FloatingNoticeAction {
  label: string;
  onClick: () => void;
  disabled?: boolean;
  testId?: string;
}

export interface FloatingNoticeProps {
  message: string | null;
  /** 在业务弹窗内反馈时保留该弹窗的层级与键盘焦点。 */
  portalTarget?: HTMLElement;
  tone?: FloatingNoticeTone;
  actions?: readonly FloatingNoticeAction[];
  /** 毫秒数；传 null 表示不自动关闭。默认：无动作的普通提示 3600ms，错误或含动作提示常驻。 */
  autoDismissMs?: number | null;
  onClose: () => void;
}

const DEFAULT_AUTO_DISMISS_MS = 3600;

/**
 * 顶部悬浮轻通知卡片（通过 Portal 脱离文档流）：
 * - 固定浮于视口顶部安全区下方，彻底避免插入文档流导致页面上下跳动变形；
 * - 与底部 SyncProgressToast 上下错开，互不遮挡；
 * - 支持悬停/聚焦暂停计时、错误态信号色以及行内「重试 / 撤销」动作按钮。
 */
export function FloatingNotice({
  message,
  portalTarget,
  tone = "info",
  actions,
  autoDismissMs,
  onClose,
}: FloatingNoticeProps) {
  const [paused, setPaused] = useState(false);

  const hasActions = Boolean(actions && actions.length > 0);
  const effectiveDuration =
    autoDismissMs !== undefined
      ? autoDismissMs
      : tone === "error" || hasActions
        ? null
        : DEFAULT_AUTO_DISMISS_MS;

  useEffect(() => {
    setPaused(false);
  }, [message]);

  useEffect(() => {
    if (!message || effectiveDuration == null || effectiveDuration <= 0 || paused) {
      return;
    }
    const timer = window.setTimeout(() => {
      onClose();
    }, effectiveDuration);
    return () => window.clearTimeout(timer);
  }, [message, effectiveDuration, paused, onClose]);

  if (!message) {
    return null;
  }

  const isError = tone === "error";
  const content = (
    <div
      className="floating-notice-layer"
      aria-live={isError ? "assertive" : "polite"}
    >
      <div
        className={`floating-notice${isError ? " floating-notice--error" : ""}`}
        role={isError ? "alert" : "status"}
        data-testid="floating-notice"
        data-tone={tone}
        onMouseEnter={() => setPaused(true)}
        onMouseLeave={() => setPaused(false)}
        onFocus={() => setPaused(true)}
        onBlur={() => setPaused(false)}
      >
        <span className="floating-notice__icon" aria-hidden="true">
          {isError ? (
            <AlertCircle size={16} strokeWidth={2} />
          ) : (
            <CheckCircle2 size={16} strokeWidth={2} />
          )}
        </span>

        <span className="floating-notice__message">{message}</span>

        <div className="floating-notice__controls">
          {actions?.map((action) => (
            <button
              key={action.label}
              type="button"
              className="floating-notice__action"
              disabled={action.disabled}
              data-testid={action.testId}
              onClick={action.onClick}
            >
              {action.label}
            </button>
          ))}
          <button
            type="button"
            className="floating-notice__close"
            aria-label="关闭"
            onClick={onClose}
          >
            <X size={15} strokeWidth={2} aria-hidden="true" />
          </button>
        </div>
      </div>
    </div>
  );

  if (typeof document === "undefined") {
    return content;
  }

  return createPortal(content, portalTarget ?? document.body);
}
