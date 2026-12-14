import { useCallback, useEffect, useReducer, useRef, useState } from "react";

/** 详情页每次只提交一个操作。提交期间收到的缓存更新合并为一次补读。 */
export function useSnapshotRequests<Action extends string = "refresh">() {
  const mountedRef = useRef(true);
  const readVersion = useRef(0);
  const writing = useRef(false);
  const deferredRead = useRef(false);
  const [busyMode, setBusyMode] = useState<Action | null>(null);
  const [reloadTick, reload] = useReducer((n: number) => n + 1, 0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      readVersion.current++;
    };
  }, []);

  const beginRead = useCallback(() => {
    if (writing.current) {
      deferredRead.current = true;
      return null;
    }
    const version = ++readVersion.current;
    return () => mountedRef.current && readVersion.current === version;
  }, []);

  const runAction = useCallback(async (mode: Action, action: () => Promise<void>) => {
    if (writing.current) return;
    writing.current = true;
    readVersion.current++;
    setBusyMode(mode);
    try {
      await action();
    } finally {
      writing.current = false;
      if (mountedRef.current) {
        setBusyMode(null);
        if (deferredRead.current) {
          deferredRead.current = false;
          reload();
        }
      }
    }
  }, []);

  return { mountedRef, busyMode, beginRead, runAction, reloadTick, reload };
}
