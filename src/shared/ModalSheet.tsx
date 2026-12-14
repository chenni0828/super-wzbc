import { useEffect, useRef, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { hasActiveModalLayers, registerBackLayer } from "./backStack";
import "./ModalSheet.css";

interface ModalSheetProps {
  open: boolean;
  onClose: () => void;
  /** 为 true 时锁定 ESC、遮罩点击与 Android 返回键（适用于提交中/下载安装中） */
  disableDismiss?: boolean;
  labelledBy?: string;
  ariaLabel?: string;
  backdropClassName?: string;
  panelClassName?: string;
  panelTestId?: string;
  zIndex?: "modal" | "top";
  /** 面板变体：dialog 为头尾固定、中间滚动的居中弹窗；sheet 为整体滚动的轻量面板；缺省不附加共享面板样式 */
  variant?: "dialog" | "sheet";
  children: ReactNode;
}

const FOCUSABLE_SELECTOR = [
  "a[href]",
  "button:not([disabled])",
  "input:not([disabled])",
  "select:not([disabled])",
  "textarea:not([disabled])",
  "[tabindex]:not([tabindex='-1'])",
].join(",");

let activeScrollLocks = 0;
let previousBodyOverflow: string | null = null;

function acquireBodyScrollLock(): void {
  if (typeof document === "undefined") return;
  if (activeScrollLocks === 0) {
    previousBodyOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
  }
  activeScrollLocks += 1;
}

function releaseBodyScrollLock(): void {
  if (typeof document === "undefined") return;
  activeScrollLocks = Math.max(0, activeScrollLocks - 1);
  if (activeScrollLocks === 0 && previousBodyOverflow !== null) {
    document.body.style.overflow = previousBodyOverflow;
    previousBodyOverflow = null;
  }
}

/**
 * 公共弹窗/底部抽屉底座：
 * - 统一通过 `createPortal` 挂载至 `document.body`，避免受祖先层叠上下文遮挡；
 * - 统一提供背景滚动锁、打开聚焦、Tab 焦点陷阱、关闭恢复焦点、ESC 与 Android 返回键拦截。
 */
export function ModalSheet({
  open,
  onClose,
  disableDismiss = false,
  labelledBy,
  ariaLabel,
  backdropClassName = "",
  panelClassName = "",
  panelTestId,
  zIndex = "modal",
  variant,
  children,
}: ModalSheetProps) {
  const panelRef = useRef<HTMLDivElement | null>(null);
  const onCloseRef = useRef(onClose);
  const disableDismissRef = useRef(disableDismiss);
  const startedInsidePanelRef = useRef(false);

  useEffect(() => {
    onCloseRef.current = onClose;
  }, [onClose]);

  useEffect(() => {
    disableDismissRef.current = disableDismiss;
  }, [disableDismiss]);

  useEffect(() => {
    if (!open || typeof document === "undefined") return;

    acquireBodyScrollLock();

    const prevFocused =
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;

    const backLayer = registerBackLayer(
      () => onCloseRef.current(),
      () => !disableDismissRef.current,
      zIndex === "top" ? 1 : 0
    );

    const panel = panelRef.current;
    if (panel) {
      const focusables = panel.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR);
      const initialTarget = focusables.length > 0 ? focusables[0] : panel;
      if (typeof initialTarget.focus === "function") {
        initialTarget.focus({ preventScroll: true });
      }
    }

    const handleKeyDown = (event: KeyboardEvent) => {
      // 仅最顶层弹窗响应键盘事件
      if (!backLayer.isTop()) {
        return;
      }

      if (event.key === "Escape") {
        if (!disableDismissRef.current) {
          event.preventDefault();
          onCloseRef.current();
        }
        return;
      }

      if (event.key === "Tab" && panelRef.current) {
        const focusables = Array.from(
          panelRef.current.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)
        ).filter((el) => el.offsetParent !== null || el === document.activeElement);

        if (focusables.length === 0) {
          event.preventDefault();
          panelRef.current.focus();
          return;
        }

        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        const active = document.activeElement;

        if (event.shiftKey) {
          if (active === first || !panelRef.current.contains(active)) {
            event.preventDefault();
            last.focus();
          }
        } else if (active === last || !panelRef.current.contains(active)) {
          event.preventDefault();
          first.focus();
        }
      }
    };

    window.addEventListener("keydown", handleKeyDown);

    return () => {
      window.removeEventListener("keydown", handleKeyDown);
      backLayer.unregister();
      releaseBodyScrollLock();
      if (
        !hasActiveModalLayers() &&
        prevFocused &&
        prevFocused.isConnected &&
        typeof prevFocused.focus === "function"
      ) {
        prevFocused.focus({ preventScroll: true });
      }
    };
  }, [open, zIndex]);

  if (!open || typeof document === "undefined") {
    return null;
  }

  const backdropClasses = [
    "shared-modal-backdrop",
    zIndex === "top" ? "shared-modal-backdrop--top" : "",
    variant ? "shared-modal-backdrop--safe" : "",
    variant === "sheet" ? "shared-modal-backdrop--sheet" : "",
    backdropClassName,
  ]
    .filter(Boolean)
    .join(" ");

  const panelClasses = [
    "shared-modal-panel",
    variant ? `shared-modal-panel--${variant}` : "",
    panelClassName,
  ]
    .filter(Boolean)
    .join(" ");

  return createPortal(
    <div
      className={backdropClasses}
      role="presentation"
      onPointerDown={(event) => {
        if (event.target === event.currentTarget) {
          startedInsidePanelRef.current = false;
        }
      }}
      onClick={(event) => {
        const startedInside = startedInsidePanelRef.current;
        startedInsidePanelRef.current = false;
        if (!startedInside && event.target === event.currentTarget && !disableDismiss) {
          onClose();
        }
      }}
    >
      <div
        ref={panelRef}
        className={panelClasses}
        role="dialog"
        aria-modal="true"
        aria-labelledby={labelledBy}
        aria-label={ariaLabel}
        data-testid={panelTestId}
        tabIndex={-1}
        onPointerDown={() => {
          startedInsidePanelRef.current = true;
        }}
        onClick={(event) => event.stopPropagation()}
      >
        {children}
      </div>
    </div>,
    document.body
  );
}
