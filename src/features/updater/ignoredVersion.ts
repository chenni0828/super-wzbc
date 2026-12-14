export const IGNORED_VERSION_STORAGE_KEY = "superwzbc.updater.ignoredVersion";

let memoryFallbackVersion: string | null = null;
let storageWriteFailed = false;

function getUsableStorage(): Storage | null {
  if (typeof window === "undefined") {
    return null;
  }
  try {
    const storage = window.localStorage;
    if (
      storage &&
      typeof storage.getItem === "function" &&
      typeof storage.setItem === "function" &&
      typeof storage.removeItem === "function"
    ) {
      return storage;
    }
  } catch {
    return null;
  }
  return null;
}

export function getIgnoredUpdateVersion(): string | null {
  if (storageWriteFailed) return memoryFallbackVersion;
  const storage = getUsableStorage();
  if (storage) {
    try {
      const raw = storage.getItem(IGNORED_VERSION_STORAGE_KEY);
      const trimmed = raw?.trim() ?? "";
      if (trimmed.length > 0) {
        return trimmed;
      }
      return null;
    } catch {
      // 降级使用会话内存回退
    }
  }
  return memoryFallbackVersion;
}

export function setIgnoredUpdateVersion(version: string): void {
  const trimmed = version.trim();
  if (!trimmed) return;
  memoryFallbackVersion = trimmed;
  const storage = getUsableStorage();
  if (storage) {
    try {
      storage.setItem(IGNORED_VERSION_STORAGE_KEY, trimmed);
      storageWriteFailed = false;
      return;
    } catch {
      // 本地存储受限时由会话内存兜底
    }
  }
  storageWriteFailed = true;
}

export function clearIgnoredUpdateVersion(): void {
  memoryFallbackVersion = null;
  storageWriteFailed = true;
  const storage = getUsableStorage();
  if (storage) {
    try {
      storage.removeItem(IGNORED_VERSION_STORAGE_KEY);
      storageWriteFailed = false;
    } catch {
      // 忽略存储异常
    }
  }
}

export function isVersionIgnored(
  version: string | null | undefined,
  ignoredVersion: string | null = getIgnoredUpdateVersion()
): boolean {
  if (!version || !ignoredVersion) {
    return false;
  }
  return version.trim() === ignoredVersion.trim();
}
