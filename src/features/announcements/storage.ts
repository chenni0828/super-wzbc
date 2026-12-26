import { parseIsoTimestampMs } from "./types";
import { pruneTrackedIdMap } from "./state";
import type {
  AnnouncementScope,
  PersistedAnnouncementsStore,
  PersistedScopeState,
  PublicAnnouncement,
} from "./types";

export const ANNOUNCEMENTS_STORAGE_KEY = "superwzbc.announcements.v1";

/** 当浏览器禁用 localStorage 或超出配额时的进程内降级缓存。 */
let memoryFallbackStore: PersistedAnnouncementsStore = {
  version: 1,
  scopes: {},
};

export function normalizeEndpointUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, "");
  if (!trimmed) return "";
  try {
    const url = new URL(trimmed);
    const pathname = url.pathname.replace(/\/+$/, "");
    return `${url.protocol.toLowerCase()}//${url.host.toLowerCase()}${pathname}`;
  } catch {
    return trimmed.toLowerCase();
  }
}

/** 按 [规范化接口地址, 项目 ID, 学校 ID] 严格隔离，不包含账号或会话标识。 */
export function buildAnnouncementScopeKey(scope: AnnouncementScope): string {
  return JSON.stringify([
    normalizeEndpointUrl(scope.coreApiUrl),
    scope.projectId.trim(),
    scope.schoolId.trim(),
  ]);
}

export function emptyPersistedScope(): PersistedScopeState {
  return {
    feed: [],
    fetchedAt: null,
    expiresAt: null,
    read: {},
    reminded: {},
  };
}

function sanitizePublicAnnouncement(raw: unknown): PublicAnnouncement | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  if (
    typeof obj.id !== "string" ||
    typeof obj.title !== "string" ||
    typeof obj.body !== "string" ||
    typeof obj.important !== "boolean" ||
    typeof obj.publishedAt !== "string" ||
    (obj.endsAt !== null && typeof obj.endsAt !== "string")
  ) {
    return null;
  }
  return {
    id: obj.id,
    title: obj.title,
    body: obj.body,
    important: obj.important,
    publishedAt: obj.publishedAt,
    endsAt: obj.endsAt,
  };
}

function sanitizeTimestampMap(raw: unknown): Record<string, string> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof k === "string" && k.length > 0 && typeof v === "string") {
      out[k] = v;
    }
  }
  return out;
}

function sanitizeScopeState(raw: unknown): PersistedScopeState {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return emptyPersistedScope();
  }
  const obj = raw as Record<string, unknown>;
  const feed = Array.isArray(obj.feed)
    ? obj.feed
        .map(sanitizePublicAnnouncement)
        .filter((item): item is PublicAnnouncement => item !== null)
    : [];
  const fetchedAt =
    typeof obj.fetchedAt === "string" && parseIsoTimestampMs(obj.fetchedAt) !== null
      ? obj.fetchedAt
      : null;
  const expiresAt =
    typeof obj.expiresAt === "string" && parseIsoTimestampMs(obj.expiresAt) !== null
      ? obj.expiresAt
      : null;
  return {
    feed,
    fetchedAt,
    expiresAt,
    read: sanitizeTimestampMap(obj.read),
    reminded: sanitizeTimestampMap(obj.reminded),
  };
}

export function parsePersistedStore(raw: string | null): PersistedAnnouncementsStore {
  if (!raw) return { version: 1, scopes: {} };
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object" || parsed.version !== 1) {
      return { version: 1, scopes: {} };
    }
    const rawScopes = parsed.scopes;
    if (!rawScopes || typeof rawScopes !== "object" || Array.isArray(rawScopes)) {
      return { version: 1, scopes: {} };
    }
    const scopes: Record<string, PersistedScopeState> = {};
    for (const [key, value] of Object.entries(rawScopes as Record<string, unknown>)) {
      scopes[key] = sanitizeScopeState(value);
    }
    return { version: 1, scopes };
  } catch {
    return { version: 1, scopes: {} };
  }
}

export function readPersistedStore(): PersistedAnnouncementsStore {
  try {
    if (typeof window !== "undefined" && window.localStorage) {
      const raw = window.localStorage.getItem(ANNOUNCEMENTS_STORAGE_KEY);
      if (raw === null) {
        return {
          version: 1,
          scopes: { ...memoryFallbackStore.scopes },
        };
      }
      const parsed = parsePersistedStore(raw);
      memoryFallbackStore = parsed;
      return parsed;
    }
  } catch {
    // localStorage 禁用或损坏时降级到内存态
  }
  return memoryFallbackStore;
}

export function readPersistedScope(scopeKey: string): PersistedScopeState {
  const store = readPersistedStore();
  return store.scopes[scopeKey] ?? emptyPersistedScope();
}

export function mergeScopeStates(
  base: PersistedScopeState,
  incoming: PersistedScopeState
): PersistedScopeState {
  const baseFetched = parseIsoTimestampMs(base.fetchedAt) ?? -1;
  const incomingFetched = parseIsoTimestampMs(incoming.fetchedAt) ?? -1;
  const preferIncomingFeed = incomingFetched >= baseFetched && incoming.fetchedAt !== null;

  const feed = preferIncomingFeed ? incoming.feed : base.feed;
  const protectedIds = new Set(feed.map((item) => item.id));
  const read = pruneTrackedIdMap({ ...base.read, ...incoming.read }, protectedIds);
  const reminded = pruneTrackedIdMap(
    { ...base.reminded, ...incoming.reminded },
    protectedIds
  );

  return {
    feed,
    fetchedAt: preferIncomingFeed ? incoming.fetchedAt : base.fetchedAt,
    expiresAt: preferIncomingFeed ? incoming.expiresAt : base.expiresAt,
    read,
    reminded,
  };
}

export function writePersistedScope(
  scopeKey: string,
  updater: (latest: PersistedScopeState) => PersistedScopeState
): PersistedScopeState {
  const store = readPersistedStore();
  const latest = store.scopes[scopeKey] ?? emptyPersistedScope();
  const updated = updater(latest);
  const protectedIds = new Set(updated.feed.map((item) => item.id));
  const normalized: PersistedScopeState = {
    feed: updated.feed,
    fetchedAt: updated.fetchedAt,
    expiresAt: updated.expiresAt,
    read: pruneTrackedIdMap(updated.read, protectedIds),
    reminded: pruneTrackedIdMap(updated.reminded, protectedIds),
  };

  const nextStore: PersistedAnnouncementsStore = {
    version: 1,
    scopes: {
      ...store.scopes,
      [scopeKey]: normalized,
    },
  };
  memoryFallbackStore = nextStore;

  try {
    if (typeof window !== "undefined" && window.localStorage) {
      window.localStorage.setItem(
        ANNOUNCEMENTS_STORAGE_KEY,
        JSON.stringify(nextStore)
      );
    }
  } catch {
    // 捕获配额超限或隐私模式禁用，不阻塞页面与阅读流程
  }

  return normalized;
}

export function resetMemoryFallbackStoreForTest(): void {
  memoryFallbackStore = { version: 1, scopes: {} };
}
