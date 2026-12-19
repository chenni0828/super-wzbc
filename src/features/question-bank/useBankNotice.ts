import { createContext, useCallback, useContext, useEffect, useRef, useState } from "react";
import type { FloatingNoticeTone } from "../../shared/FloatingNotice";

interface BankNotice {
  message: string;
  tone: FloatingNoticeTone;
  portalTarget?: HTMLElement;
}

type Notify = (message: string | null, tone: FloatingNoticeTone, target?: HTMLElement) => void;
export const BankNoticeContext = createContext<Notify>(() => {});

export function useBankNotice() {
  const [notice, setNotice] = useState<BankNotice | null>(null);
  const showNotice = useCallback(
    (message: string | null, tone: FloatingNoticeTone = "info", target?: HTMLElement) => {
      setNotice((prev) => {
        if (message) return { message, tone, portalTarget: target };
        return prev && prev.portalTarget === target && prev.tone === tone ? null : prev;
      });
    },
    []
  );
  const dismiss = useCallback(() => setNotice(null), []);
  return { notice, showNotice, dismiss };
}

/** 通知挂在当前弹窗内部，保留焦点循环，避免被弹窗遮罩挡住。 */
export function useBankModalNotice(open: boolean) {
  const notify = useContext(BankNoticeContext);
  const noticeHost = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const host = noticeHost.current;
    if (!open || !host) return;
    return () => {
      notify(null, "error", host);
      notify(null, "info", host);
    };
  }, [open, notify]);

  const setError = useCallback((message: string | null) => {
    if (noticeHost.current) notify(message, "error", noticeHost.current);
  }, [notify]);
  const setModalNotice = useCallback((message: string | null) => {
    if (noticeHost.current) notify(message, "info", noticeHost.current);
  }, [notify]);
  return { noticeHost, setError, setModalNotice };
}
