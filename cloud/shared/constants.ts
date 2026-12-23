/**
 * Appwrite Cloud Free 套餐平台上限与试点业务预算常量（2026-12 官方值）。
 * 试点阶段业务预算默认设为平台硬限的 80%，为认证、失败重试与统计延迟留出安全缓冲。
 */
export const APPWRITE_FREE_LIMITS = {
  dbReadsMonthly: 500_000,
  dbWritesMonthly: 250_000,
  storageBytes: 2 * 1024 * 1024 * 1024, // 2 GB
  bandwidthBytesMonthly: 5 * 1024 * 1024 * 1024, // 5 GB
  functionExecutionsMonthly: 750_000,
  functionGbHoursMonthly: 100,
} as const;

export const DEFAULT_PILOT_BUDGET_RATIO = 0.8;

export const DEFAULT_PILOT_BUDGET = {
  dbReadsMonthly: Math.floor(APPWRITE_FREE_LIMITS.dbReadsMonthly * DEFAULT_PILOT_BUDGET_RATIO),
  dbWritesMonthly: Math.floor(APPWRITE_FREE_LIMITS.dbWritesMonthly * DEFAULT_PILOT_BUDGET_RATIO),
  storageBytes: Math.floor(APPWRITE_FREE_LIMITS.storageBytes * DEFAULT_PILOT_BUDGET_RATIO),
  bandwidthBytesMonthly: Math.floor(APPWRITE_FREE_LIMITS.bandwidthBytesMonthly * DEFAULT_PILOT_BUDGET_RATIO),
  functionExecutionsMonthly: Math.floor(APPWRITE_FREE_LIMITS.functionExecutionsMonthly * DEFAULT_PILOT_BUDGET_RATIO),
  functionGbHoursMonthly: APPWRITE_FREE_LIMITS.functionGbHoursMonthly * DEFAULT_PILOT_BUDGET_RATIO,
} as const;

export const BUDGET_THRESHOLDS = {
  warn: 0.8,
  throttle: 0.95,
  block: 1.0,
} as const;

export const GLOBAL_USAGE_SHARD_COUNT = 8;

/** Function 1 域名直传单块压缩包上限（2 MB，保障 512MB RAM / 60s 超时安全） */
export const MAX_SYNC_CHUNK_BYTES = 2 * 1024 * 1024;

export const DEFAULT_USER_QUOTAS = {
  fullSyncDailyLimit: 1,
  progressSyncDailyLimit: 3,
  mcpCallsDailyLimit: 60,
  backupRetentionCount: 2,
  maxUserStorageBytes: 16 * 1024 * 1024, // 16 MB/人（100 人试点严控在 1.6 GB 内）
} as const;

export const DATABASE_ID = "superwzbc_v3";
export const BUCKET_ID = "sync_blobs";
export const ADMINS_TEAM_ID = "admins";

export const TABLES = {
  inviteCodes: "invite_codes",
  userProfiles: "user_profiles",
  quotaPolicies: "quota_policies",
  globalUsageShards: "global_usage_shards",
  userDailyUsage: "user_daily_usage",
  syncHeads: "sync_heads",
  syncBatches: "sync_batches",
  mcpGrants: "mcp_grants",
  officialCatalog: "official_catalog",
  adminAuditLogs: "admin_audit_logs",
} as const;

/** 返回北京时间当前自然日 YYYY-MM-DD（个人日额度按北京时间零点重置）。 */
export function beijingDateKey(now: Date = new Date()): string {
  const shifted = new Date(now.getTime() + 8 * 3600 * 1000);
  return shifted.toISOString().slice(0, 10);
}

/** 返回当前计费周期标识 YYYY-MM（UTC+8 对齐，后台可覆盖实际 Appwrite 账期起止）。 */
export function billingCycleKey(now: Date = new Date()): string {
  const shifted = new Date(now.getTime() + 8 * 3600 * 1000);
  return shifted.toISOString().slice(0, 7);
}

/** 确定性用户分片桶编号（0..7），用于分散 global_usage 写入避免 TablesDB 乐观锁冲突。 */
export function shardIndexForUser(userId: string): number {
  let hash = 2166136261;
  for (let i = 0; i < userId.length; i++) {
    hash ^= userId.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0) % GLOBAL_USAGE_SHARD_COUNT;
}
