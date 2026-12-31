import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import type { ApiResponse } from "../../platform/contracts";
import { hasActiveModalLayers, onModalStackEmpty } from "../../shared/backStack";
import {
  getAnnouncementRuntimeScope,
  getPublicAnnouncements,
  readSyncDefaultAnnouncementScope,
} from "./api";
import { AnnouncementCenterModal } from "./AnnouncementCenterModal";
import { AnnouncementReminderModal } from "./AnnouncementReminderModal";
import {
  countUnreadAnnouncements,
  getNextVisibleExpiryMs,
  isAnnouncementCacheFresh,
  selectPendingImportantReminders,
  selectVisibleAnnouncements,
} from "./state";
import {
  ANNOUNCEMENTS_STORAGE_KEY,
  buildAnnouncementScopeKey,
  mergeScopeStates,
  readPersistedScope,
  writePersistedScope,
} from "./storage";
import {
  ANNOUNCEMENT_CACHE_TTL_MS,
  type AnnouncementScope,
  type AnnouncementsContextValue,
  type PersistedScopeState,
  type PublicAnnouncement,
  type PublicFeed,
} from "./types";
import "./announcements.css";

const AnnouncementsContext = createContext<AnnouncementsContextValue | null>(null);

export interface AnnouncementsProviderProps {
  children: ReactNode;
  /** 仅用于测试注入，生产默认调用跨端公共接口 */
  fetchFeed?: (schoolId: string) => Promise<ApiResponse<PublicFeed>>;
  /** 仅用于测试注入，生产默认读取当前公开运行配置 */
  resolveScope?: () => Promise<AnnouncementScope>;
  initialScope?: AnnouncementScope;
  now?: () => number;
  /** 设为 false 时暂停自动检查（如特殊测试场景） */
  autoCheck?: boolean;
}

/**
 * 客户端唯一公告状态源：
 * - 在根入口挂载于 WebEntry 与 App 外层，使网页未登录与已登录应用共用同一实例；
 * - 按 [endpoint, project, school] 隔离缓存和已读/已提醒记录，跨账号与游客共享；
 * - 6 小时 TTL + 前台单次到期检查 + 并发请求合并，无后台轮询。
 */
export function AnnouncementsProvider({
  children,
  fetchFeed = getPublicAnnouncements,
  resolveScope = getAnnouncementRuntimeScope,
  initialScope,
  now = () => Date.now(),
  autoCheck = true,
}: AnnouncementsProviderProps) {
  const [scope, setScope] = useState<AnnouncementScope>(
    () => initialScope ?? readSyncDefaultAnnouncementScope()
  );
  const scopeKey = useMemo(() => buildAnnouncementScopeKey(scope), [scope]);

  const [persisted, setPersisted] = useState<PersistedScopeState>(() =>
    readPersistedScope(scopeKey)
  );
  const [clockTick, setClockTick] = useState(0);
  const [loading, setLoading] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [centerOpen, setCenterOpen] = useState(false);
  const [queuedReminderIds, setQueuedReminderIds] = useState<string[] | null>(null);
  const [activeReminderItems, setActiveReminderItems] = useState<
    PublicAnnouncement[] | null
  >(null);

  const mountedRef = useRef(true);
  const scopeRef = useRef(scope);
  const scopeKeyRef = useRef(scopeKey);
  const persistedRef = useRef(persisted);
  const centerOpenRef = useRef(centerOpen);
  const activeReminderRef = useRef(activeReminderItems);
  const inFlightMapRef = useRef<Map<string, Promise<void>>>(new Map());
  const expiryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const itemExpiryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const nowRef = useRef(now);
  const fetchFeedRef = useRef(fetchFeed);
  const resolveScopeRef = useRef(resolveScope);

  scopeRef.current = scope;
  scopeKeyRef.current = scopeKey;
  persistedRef.current = persisted;
  centerOpenRef.current = centerOpen;
  activeReminderRef.current = activeReminderItems;
  nowRef.current = now;
  fetchFeedRef.current = fetchFeed;
  resolveScopeRef.current = resolveScope;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // scope 变化时切换到对应分区的独立缓存与状态，不串学校、不串节点
  const prevScopeKeyRef = useRef(scopeKey);
  useEffect(() => {
    if (prevScopeKeyRef.current === scopeKey) return;
    prevScopeKeyRef.current = scopeKey;
    const nextState = readPersistedScope(scopeKey);
    setPersisted(nextState);
    setError(null);
    setQueuedReminderIds(null);
    setActiveReminderItems(null);
  }, [scopeKey]);

  // 解析运行时节点配置（原生端读取 SQLite 保存的节点；节点修改时同步更新）
  const syncRuntimeScope = useCallback(async () => {
    try {
      const resolved = await resolveScopeRef.current();
      if (!mountedRef.current) return;
      const nextKey = buildAnnouncementScopeKey(resolved);
      if (nextKey !== scopeKeyRef.current) {
        setScope(resolved);
      }
    } catch {
      // 读取范围失败时继续沿用默认 manifest 配置
    }
  }, []);

  useEffect(() => {
    if (initialScope) return;
    void syncRuntimeScope();
    const handleScopeChanged = () => {
      void syncRuntimeScope();
    };
    window.addEventListener("announcements-scope-changed", handleScopeChanged);
    return () => {
      window.removeEventListener("announcements-scope-changed", handleScopeChanged);
    };
  }, [initialScope, syncRuntimeScope]);

  const enqueueFreshRemindersIfNeeded = useCallback(
    (state: PersistedScopeState, nowMs: number) => {
      if (!isAnnouncementCacheFresh(state, nowMs)) return;
      if (centerOpenRef.current || activeReminderRef.current) return;
      const visible = selectVisibleAnnouncements(state.feed, nowMs);
      const candidates = selectPendingImportantReminders(
        visible,
        state.read,
        state.reminded
      );
      if (candidates.length === 0) return;
      const nextIds = candidates.map((item) => item.id);
      setQueuedReminderIds((prev) => {
        if (
          prev &&
          prev.length === nextIds.length &&
          prev.every((id, idx) => id === nextIds[idx])
        ) {
          return prev;
        }
        return nextIds;
      });
    },
    []
  );

  const runFetch = useCallback(
    (targetScope: AnnouncementScope, targetScopeKey: string, manual: boolean): Promise<void> => {
      const currentNowMs = nowRef.current();
      if (!manual) {
        const cached = readPersistedScope(targetScopeKey);
        if (isAnnouncementCacheFresh(cached, currentNowMs)) {
          if (mountedRef.current && scopeKeyRef.current === targetScopeKey) {
            setPersisted(cached);
            setError(null);
            enqueueFreshRemindersIfNeeded(cached, currentNowMs);
          }
          return Promise.resolve();
        }
      }

      // 并发请求合并：同一时刻同一 scope 复用同一个 in-flight promise
      const existingPromise = inFlightMapRef.current.get(targetScopeKey);
      if (existingPromise) {
        return existingPromise;
      }

      if (mountedRef.current && scopeKeyRef.current === targetScopeKey) {
        const hasCachedFeed = readPersistedScope(targetScopeKey).fetchedAt !== null;
        if (!hasCachedFeed) setLoading(true);
        setRefreshing(true);
      }

      const promise = (async () => {
        try {
          const res = await fetchFeedRef.current(targetScope.schoolId);
          if (!mountedRef.current) return;

          if (!res.ok || !res.data || !Array.isArray(res.data.items)) {
            if (scopeKeyRef.current === targetScopeKey) {
              setError(res.message || "公告读取失败，请稍后重试");
              setClockTick((n) => n + 1);
            }
            return;
          }

          if (res.data.schoolId !== targetScope.schoolId) {
            if (scopeKeyRef.current === targetScopeKey) {
              setError("公告数据学校标识不匹配");
              setClockTick((n) => n + 1);
            }
            return;
          }

          const finishedNowMs = nowRef.current();
          const fetchedAtIso = new Date(finishedNowMs).toISOString();
          const expiresAtIso = new Date(
            finishedNowMs + ANNOUNCEMENT_CACHE_TTL_MS
          ).toISOString();

          const saved = writePersistedScope(targetScopeKey, (latest) => ({
            ...latest,
            feed: res.data!.items,
            fetchedAt: fetchedAtIso,
            expiresAt: expiresAtIso,
          }));

          if (mountedRef.current && scopeKeyRef.current === targetScopeKey) {
            setPersisted(saved);
            setError(null);
            enqueueFreshRemindersIfNeeded(saved, finishedNowMs);
          }
        } catch {
          if (mountedRef.current && scopeKeyRef.current === targetScopeKey) {
            setError("连接公告服务失败，请稍后重试");
            setClockTick((n) => n + 1);
          }
        } finally {
          inFlightMapRef.current.delete(targetScopeKey);
          if (mountedRef.current && scopeKeyRef.current === targetScopeKey) {
            setLoading(false);
            setRefreshing(false);
          }
        }
      })();

      inFlightMapRef.current.set(targetScopeKey, promise);
      return promise;
    },
    [enqueueFreshRemindersIfNeeded]
  );

  // 首次启动或切换 scope 时执行一次到期检查
  useEffect(() => {
    if (!autoCheck) return;
    if (!scope.coreApiUrl.trim()) return;
    let cancelled = false;
    queueMicrotask(() => {
      if (cancelled || !mountedRef.current) return;
      void runFetch(scope, scopeKey, false);
    });
    return () => {
      cancelled = true;
    };
  }, [autoCheck, scope, scopeKey, runFetch]);

  // 持续前台最多安排一个到期 timer；切后台取消，回前台若已过期才触发一次刷新
  const clearExpiryTimer = useCallback(() => {
    if (expiryTimerRef.current !== null) {
      clearTimeout(expiryTimerRef.current);
      expiryTimerRef.current = null;
    }
  }, []);

  const scheduleForegroundExpiryCheck = useCallback(() => {
    clearExpiryTimer();
    if (!autoCheck || !scopeRef.current.coreApiUrl.trim()) return;
    if (typeof document !== "undefined" && document.visibilityState === "hidden") {
      return;
    }
    const latest = persistedRef.current;
    const nowMs = nowRef.current();
    if (!isAnnouncementCacheFresh(latest, nowMs) || !latest.expiresAt) {
      // 缓存已过期或上次刷新失败：不自动安排无限重试定时器
      return;
    }
    const delayMs = Math.max(0, Date.parse(latest.expiresAt) - nowMs);
    expiryTimerRef.current = setTimeout(() => {
      expiryTimerRef.current = null;
      if (!mountedRef.current) return;
      if (typeof document !== "undefined" && document.visibilityState === "hidden") {
        return;
      }
      void runFetch(scopeRef.current, scopeKeyRef.current, false);
    }, delayMs);
  }, [autoCheck, clearExpiryTimer, runFetch]);

  useEffect(() => {
    scheduleForegroundExpiryCheck();
    return clearExpiryTimer;
  }, [persisted.fetchedAt, persisted.expiresAt, scopeKey, scheduleForegroundExpiryCheck, clearExpiryTimer]);

  useEffect(() => {
    if (!autoCheck || typeof document === "undefined") return;
    const handleVisibility = () => {
      if (document.visibilityState === "hidden") {
        clearExpiryTimer();
        return;
      }
      if (!scopeRef.current.coreApiUrl.trim()) return;
      setClockTick((n) => n + 1);
      const latest = readPersistedScope(scopeKeyRef.current);
      const nowMs = nowRef.current();
      if (!isAnnouncementCacheFresh(latest, nowMs)) {
        void runFetch(scopeRef.current, scopeKeyRef.current, false);
      } else {
        setPersisted(latest);
        scheduleForegroundExpiryCheck();
      }
    };
    document.addEventListener("visibilitychange", handleVisibility);
    return () => {
      document.removeEventListener("visibilitychange", handleVisibility);
    };
  }, [autoCheck, clearExpiryTimer, runFetch, scheduleForegroundExpiryCheck]);

  // 跨标签页同步已读/已提醒与缓存，合并集合避免互相覆盖
  useEffect(() => {
    if (typeof window === "undefined") return;
    const handleStorage = (event: StorageEvent) => {
      if (event.key !== null && event.key !== ANNOUNCEMENTS_STORAGE_KEY) return;
      const latestRemote = readPersistedScope(scopeKeyRef.current);
      setPersisted((prev) => mergeScopeStates(prev, latestRemote));
    };
    window.addEventListener("storage", handleStorage);
    return () => {
      window.removeEventListener("storage", handleStorage);
    };
  }, []);

  const currentNowMs = nowRef.current();
  const visibleItems = useMemo(
    () => selectVisibleAnnouncements(persisted.feed, currentNowMs),
    // clockTick 用于在单条公告到达 endsAt 时触发纯本地隐藏重算
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [persisted.feed, clockTick]
  );

  // 本地按结束时间自动隐藏已到期公告（零网络请求）
  useEffect(() => {
    if (itemExpiryTimerRef.current !== null) {
      clearTimeout(itemExpiryTimerRef.current);
      itemExpiryTimerRef.current = null;
    }
    if (typeof document !== "undefined" && document.visibilityState === "hidden") {
      return;
    }
    const nextExpiry = getNextVisibleExpiryMs(visibleItems, nowRef.current());
    if (nextExpiry === null) return;
    const delayMs = Math.max(0, nextExpiry - nowRef.current());
    if (delayMs > 2_000_000_000) return;
    itemExpiryTimerRef.current = setTimeout(() => {
      itemExpiryTimerRef.current = null;
      if (mountedRef.current) setClockTick((n) => n + 1);
    }, delayMs + 50);
    return () => {
      if (itemExpiryTimerRef.current !== null) {
        clearTimeout(itemExpiryTimerRef.current);
        itemExpiryTimerRef.current = null;
      }
    };
  }, [visibleItems]);

  const unreadCount = useMemo(
    () => countUnreadAnnouncements(visibleItems, persisted.read),
    [visibleItems, persisted.read]
  );

  // 等待其他模态退出后再展示合并重要公告提醒，且展示前再次校验新鲜度与未提醒条件
  useEffect(() => {
    if (!queuedReminderIds || queuedReminderIds.length === 0) return;
    if (centerOpen || activeReminderItems) return;

    const tryDisplay = () => {
      if (!mountedRef.current) return;
      if (centerOpenRef.current || activeReminderRef.current) return;
      if (hasActiveModalLayers()) return;

      const latest = readPersistedScope(scopeKeyRef.current);
      const nowMs = nowRef.current();
      if (!isAnnouncementCacheFresh(latest, nowMs)) {
        setQueuedReminderIds(null);
        return;
      }
      const idSet = new Set(queuedReminderIds);
      const visible = selectVisibleAnnouncements(latest.feed, nowMs);
      const eligible = selectPendingImportantReminders(
        visible,
        latest.read,
        latest.reminded
      ).filter((item) => idSet.has(item.id));

      setQueuedReminderIds(null);
      if (eligible.length > 0) {
        setActiveReminderItems(eligible);
      }
    };

    if (hasActiveModalLayers()) {
      return onModalStackEmpty(tryDisplay);
    }
    tryDisplay();
  }, [queuedReminderIds, centerOpen, activeReminderItems]);

  const markRead = useCallback((id: string) => {
    if (!id) return;
    const nowIso = new Date(nowRef.current()).toISOString();
    const updated = writePersistedScope(scopeKeyRef.current, (latest) => {
      if (latest.read[id]) return latest;
      return {
        ...latest,
        read: { ...latest.read, [id]: nowIso },
      };
    });
    setPersisted(updated);
  }, []);

  const markReminded = useCallback((ids: readonly string[]) => {
    if (ids.length === 0) return;
    const nowIso = new Date(nowRef.current()).toISOString();
    const updated = writePersistedScope(scopeKeyRef.current, (latest) => {
      let changed = false;
      const nextReminded = { ...latest.reminded };
      for (const id of ids) {
        if (id && !nextReminded[id]) {
          nextReminded[id] = nowIso;
          changed = true;
        }
      }
      return changed ? { ...latest, reminded: nextReminded } : latest;
    });
    setPersisted(updated);
  }, []);

  const openCenter = useCallback(() => {
    // 展开铃铛列表时刷新本机时间计算（过滤可能刚到期的缓存条目），不主动发网路请求
    setClockTick((n) => n + 1);
    setQueuedReminderIds(null);
    setActiveReminderItems(null);
    setCenterOpen(true);
  }, []);

  const closeCenter = useCallback(() => {
    setCenterOpen(false);
  }, []);

  const refresh = useCallback(async () => {
    await runFetch(scopeRef.current, scopeKeyRef.current, true);
  }, [runFetch]);

  const reminderOpen = Boolean(activeReminderItems && activeReminderItems.length > 0);
  const modalOpen = centerOpen || reminderOpen;

  const contextValue = useMemo<AnnouncementsContextValue>(
    () => ({
      scope,
      scopeKey,
      items: visibleItems,
      unreadCount,
      readIds: persisted.read,
      remindedIds: persisted.reminded,
      fetchedAt: persisted.fetchedAt,
      expiresAt: persisted.expiresAt,
      loading,
      refreshing,
      error,
      centerOpen,
      reminderOpen,
      modalOpen,
      openCenter,
      closeCenter,
      refresh,
      markRead,
      markReminded,
    }),
    [
      scope,
      scopeKey,
      visibleItems,
      unreadCount,
      persisted.read,
      persisted.reminded,
      persisted.fetchedAt,
      persisted.expiresAt,
      loading,
      refreshing,
      error,
      centerOpen,
      reminderOpen,
      modalOpen,
      openCenter,
      closeCenter,
      refresh,
      markRead,
      markReminded,
    ]
  );

  return (
    <AnnouncementsContext.Provider value={contextValue}>
      {children}

      <AnnouncementCenterModal
        open={centerOpen}
        items={visibleItems}
        readIds={persisted.read}
        remindedIds={persisted.reminded}
        fetchedAt={persisted.fetchedAt}
        nowMs={currentNowMs}
        loading={loading}
        refreshing={refreshing}
        error={error}
        onClose={closeCenter}
        onRefresh={() => void refresh()}
        onMarkRead={markRead}
        onMarkReminded={markReminded}
      />

      <AnnouncementReminderModal
        items={centerOpen ? null : activeReminderItems}
        readIds={persisted.read}
        nowMs={currentNowMs}
        onTitlesDisplayed={markReminded}
        onOpenDetail={markRead}
        onClose={() => setActiveReminderItems(null)}
      />
    </AnnouncementsContext.Provider>
  );
}

export function useAnnouncements(): AnnouncementsContextValue {
  const ctx = useContext(AnnouncementsContext);
  if (!ctx) {
    throw new Error("useAnnouncements 必须在 AnnouncementsProvider 内调用");
  }
  return ctx;
}

export function useOptionalAnnouncements(): AnnouncementsContextValue | null {
  return useContext(AnnouncementsContext);
}
