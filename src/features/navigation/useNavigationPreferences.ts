import { useCallback, useEffect, useRef, useState } from "react";
import type { ApiResponse } from "../../platform/contracts";
import type { PinnableFeatureId } from "../../app/navigation";
import {
  getNavigationPreferences,
  notifyNavigationPreferencesChanged,
  saveNavigationLayout,
  subscribeNavigationPreferencesChanged,
} from "./api";
import { createEmptyNavigationPreferencesSnapshot } from "./layout";
import type {
  NavigationLayoutKind,
  NavigationPreferencesSnapshot,
} from "./types";

export interface NavigationPreferencesController {
  snapshot: NavigationPreferencesSnapshot;
  loaded: boolean;
  saving: boolean;
  reload: () => Promise<void>;
  saveLayout: (
    layout: NavigationLayoutKind,
    pinned: PinnableFeatureId[],
    expectedRevision?: number,
    expectedOwnerSpaceId?: string
  ) => Promise<ApiResponse<NavigationPreferencesSnapshot>>;
}

export function useNavigationPreferences(
  refreshTrigger = 0
): NavigationPreferencesController {
  const [snapshot, setSnapshot] = useState<NavigationPreferencesSnapshot>(() =>
    createEmptyNavigationPreferencesSnapshot("local")
  );
  const [loaded, setLoaded] = useState(false);
  const [saving, setSaving] = useState(false);

  const mountedRef = useRef(true);
  const requestSeqRef = useRef(0);
  const savingRef = useRef(false);
  const snapshotRef = useRef(snapshot);
  snapshotRef.current = snapshot;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const reload = useCallback(async () => {
    const seq = ++requestSeqRef.current;
    const res = await getNavigationPreferences();
    if (!mountedRef.current || seq !== requestSeqRef.current) return;
    if (res.ok && res.data) {
      snapshotRef.current = res.data;
      setSnapshot(res.data);
    }
    setLoaded(true);
  }, []);

  useEffect(() => {
    void reload();
  }, [reload, refreshTrigger]);

  useEffect(() => {
    return subscribeNavigationPreferencesChanged(() => {
      void reload();
    });
  }, [reload]);

  const saveLayout = useCallback(
    async (
      layout: NavigationLayoutKind,
      pinned: PinnableFeatureId[],
      expectedRevision?: number,
      expectedOwnerSpaceId?: string
    ): Promise<ApiResponse<NavigationPreferencesSnapshot>> => {
      if (savingRef.current) {
        return {
          ok: false,
          code: "SYNC_BATCH_PENDING",
          message: "正在保存导航设置，请稍候",
          data: null,
        };
      }
      const currentOwnerSpace = snapshotRef.current.ownerSpaceId;
      if (
        expectedOwnerSpaceId !== undefined &&
        expectedOwnerSpaceId !== currentOwnerSpace
      ) {
        void reload();
        return {
          ok: false,
          code: "SESSION_EXPIRED",
          message: "当前账号空间已切换，请重新确认后再保存导航布局",
          data: null,
        };
      }
      const targetOwnerSpace = expectedOwnerSpaceId ?? currentOwnerSpace;
      const baseRevision =
        expectedRevision !== undefined
          ? expectedRevision
          : snapshotRef.current[layout].revision;
      savingRef.current = true;
      setSaving(true);
      const writeSeq = ++requestSeqRef.current;
      try {
        const res = await saveNavigationLayout({
          layout,
          pinned,
          expectedOwnerSpaceId: targetOwnerSpace,
          expectedRevision: baseRevision,
        });
        if (!mountedRef.current) return res;
        if (res.ok && res.data) {
          if (writeSeq === requestSeqRef.current) {
            snapshotRef.current = res.data;
            setSnapshot(res.data);
            setLoaded(true);
          }
          notifyNavigationPreferencesChanged();
        } else if (
          res.code === "VERSION_CONFLICT" ||
          res.code === "SESSION_EXPIRED"
        ) {
          // 刷新最新快照，便于编辑器展示远端更新提示并保留用户草稿
          void reload();
        }
        return res;
      } finally {
        savingRef.current = false;
        if (mountedRef.current) {
          setSaving(false);
        }
      }
    },
    [reload]
  );

  return {
    snapshot,
    loaded,
    saving,
    reload,
    saveLayout,
  };
}
