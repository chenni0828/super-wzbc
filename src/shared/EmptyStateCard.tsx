import type { ReactNode } from "react";
import { ChevronRight } from "lucide-react";
import "./EmptyStateCard.css";

export interface EmptyStateAction {
  label: string;
  onClick: () => void;
  /** primary = 轻量细框引导钮；ghost = 纯文字次动作 */
  variant?: "primary" | "ghost";
  disabled?: boolean;
  /** 是否在按钮右侧展示细箭头（primary 默认 true，ghost 默认 false） */
  showChevron?: boolean;
  testId?: string;
}

export interface EmptyStateCardProps {
  icon?: ReactNode;
  title: string;
  description?: string;
  actions?: readonly EmptyStateAction[];
  /** surface = 页面一级灰底卡；inset = 面板内嵌区；error = 白底 + 3px 红左条错误态 */
  tone?: "surface" | "inset" | "error";
  busy?: boolean;
  ariaLabel?: string;
  role?: "alert" | "status";
  testId?: string;
  dataEmptyKind?: string;
  className?: string;
}

export function EmptyStateCard({
  icon,
  title,
  description,
  actions,
  tone = "surface",
  busy,
  ariaLabel,
  role,
  testId,
  dataEmptyKind,
  className,
}: EmptyStateCardProps) {
  const toneClass =
    tone === "error"
      ? " empty-state--error"
      : tone === "inset"
        ? " empty-state--inset"
        : "";
  const extraClass = className ? ` ${className}` : "";

  return (
    <section
      className={`empty-state${toneClass}${extraClass}`}
      aria-label={ariaLabel}
      aria-busy={busy}
      role={role}
      data-testid={testId}
      data-empty-kind={dataEmptyKind}
    >
      <div className="empty-state__lead">
        {icon && (
          <span className="empty-state__icon" aria-hidden="true">
            {icon}
          </span>
        )}
        <div className="empty-state__body">
          <p className="empty-state__title">{title}</p>
          {description && <p className="empty-state__desc">{description}</p>}
        </div>
      </div>

      {actions && actions.length > 0 && (
        <div className="empty-state__actions">
          {actions.map((action) => {
            const variant = action.variant ?? "primary";
            const withChevron =
              action.showChevron ?? variant === "primary";
            return (
              <button
                key={action.label}
                type="button"
                className={`empty-state__btn empty-state__btn--${variant}${withChevron ? " has-chevron" : ""}`}
                disabled={action.disabled}
                onClick={action.onClick}
                data-testid={action.testId}
              >
                <span>{action.label}</span>
                {withChevron && (
                  <ChevronRight
                    size={14}
                    strokeWidth={2}
                    className="empty-state__btn-chevron"
                    aria-hidden="true"
                  />
                )}
              </button>
            );
          })}
        </div>
      )}
    </section>
  );
}
