interface CacheRecord<T> {
  value: T;
  revision: number;
}

const memorySnapshots = new Map<string, CacheRecord<unknown>>();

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
  memorySnapshots.set(key, { value, revision });
}

export function invalidateMemorySnapshot(key: string): void {
  memorySnapshots.delete(key);
}

export function clearMemorySnapshots(): void {
  memorySnapshots.clear();
}
