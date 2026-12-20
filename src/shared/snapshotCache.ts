import { useEffect, useSyncExternalStore } from "react";

interface CacheRecord<T> {
  value: T;
  revision: number;
}

const memorySnapshots = new Map<string, CacheRecord<unknown>>();
let generation = 0;
let clearedAt = 0;
const invalidatedAt = new Map<string, number>();

/** 开始请求时记录版本，学期变更或账号清理后丢弃旧响应。 */
export function snapshotGeneration(key: string): number {
  return invalidatedAt.get(key) ?? clearedAt;
}

/**
 * 轻量模块级内存快照缓存：
 * 切 Tab 卸载重挂载时首帧立即复用已有快照避免闪空态，同时后台静默刷新保持最新。
 */
export function readMemorySnapshot<T>(key: string, revision = 0): T | null {
  const entry = memorySnapshots.get(key);
  return entry?.revision === revision ? (entry.value as T) : null;
}

export function writeMemorySnapshot<T>(
  key: string,
  value: T,
  revision = 0
): void {
  const existing = memorySnapshots.get(key);
  if (existing && existing.revision > revision) return;
  pending.delete(key);
  memorySnapshots.set(key, { value, revision });
  notify();
}

export function invalidateMemorySnapshot(key: string): void {
  invalidatedAt.set(key, ++generation);
  pending.delete(key);
  memorySnapshots.delete(key);
  notify();
}

export function clearMemorySnapshots(): void {
  clearedAt = ++generation;
  invalidatedAt.clear();
  pending.clear();
  memorySnapshots.clear();
  notify();
}

const listeners = new Set<() => void>();
const pending = new Map<string, {
  revision: number;
  refresh: boolean;
  promise: Promise<unknown>;
}>();

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

function notify() {
  listeners.forEach(listener => listener());
}

export function useSnapshotGeneration(key: string) {
  return useSyncExternalStore(subscribe, () => snapshotGeneration(key));
}

// 每个资源只接受当前账号、学期和最近一次请求的结果。主动刷新优先于本地读取。
export function requestSnapshot<T>(
  key: string,
  revision: number,
  load: () => Promise<{ ok: boolean; data: T | null }>,
  refresh = false
): Promise<T | null> {
  const current = pending.get(key);
  if ((current && current.revision > revision) ||
      (memorySnapshots.get(key)?.revision ?? -1) > revision) return Promise.resolve(null);
  if (current?.revision === revision && (!refresh || current.refresh)) {
    return current.promise as Promise<T | null>;
  }

  const promise: Promise<T | null> = load().then(result => {
    if (pending.get(key)?.promise !== promise || !result.ok || !result.data) return null;
    writeMemorySnapshot(key, result.data, revision);
    return result.data;
  }).catch(() => null).finally(() => {
    if (pending.get(key)?.promise === promise) pending.delete(key);
  });
  pending.set(key, { revision, refresh, promise });
  return promise;
}

export function useSharedSnapshot<T>(
  key: string,
  revision: number,
  fetch: (revision: number) => Promise<T | null>,
  enabled = true,
  revalidate = false
): T | null {
  const version = useSnapshotGeneration(key);
  const value = useSyncExternalStore(subscribe, () =>
    enabled ? readMemorySnapshot<T>(key, revision) : null
  );
  useEffect(() => {
    if (enabled && (revalidate || !readMemorySnapshot(key, revision))) void fetch(revision);
  }, [key, revision, version, enabled, fetch, revalidate]);
  return value;
}
