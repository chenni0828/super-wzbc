import {
  APPWRITE_FREE_LIMITS,
  DEFAULT_PILOT_BUDGET_RATIO,
  DEFAULT_USER_QUOTAS,
  GLOBAL_USAGE_SHARD_COUNT,
  MAX_SYNC_CHUNK_BYTES,
  beijingDateKey,
  billingCycleKey,
  shardIndexForUser,
} from "../../../../shared/constants.ts";

export interface InviteCodeRecord {
  codeHash: string;
  codePreview: string;
  schoolId: string;
  maxUses: number;
  usedCount: number;
  expiresAt: string;
  revoked: boolean;
  note: string;
  createdBy: string;
  createdAt: string;
}

export interface UserProfileRecord {
  userId: string;
  email: string;
  displayName: string;
  schoolId: string;
  status: "active" | "suspended" | "deleted";
  inviteCodeHash: string;
  recoveryCodeHash: string;
  tier: "pilot" | "custom";
  customFullDaily?: number | null;
  customProgressDaily?: number | null;
  customMcpDaily?: number | null;
  createdAt: string;
}

export interface QuotaPolicyRecord {
  policyId: string;
  version: number;
  writePaused: boolean;
  normalFullDaily: number;
  normalProgressDaily: number;
  normalMcpDaily: number;
  adminBypassPersonalQuota: boolean;
  adminFollowGlobalBudget: boolean;
  backupRetentionCount: number;
  maxChunkBytes: number;
  budgetRatio: number;
  updatedBy: string;
  updatedAt: string;
}

export interface GlobalUsageShard {
  shardKey: string;
  period: string;
  shardIndex: number;
  dbReads: number;
  dbWrites: number;
  storageBytes: number;
  bandwidthBytes: number;
  functionExecutions: number;
  functionGbHours: number;
}

export interface UserDailyUsageRecord {
  key: string; // `${userId}:${beijingDate}`
  userId: string;
  date: string;
  fullCount: number;
  progressCount: number;
  mcpCalls: number;
}

export interface BackupRef {
  backupId: string;
  version: number;
  fileId: string;
  contentSha256: string;
  byteLength: number;
  createdAt: string;
  deviceId: string;
}

export interface SyncHeadRecord {
  userId: string;
  schoolId: string;
  headVersion: number;
  manifestFileId: string | null;
  contentSha256: string | null;
  mcpSnapshotFileId: string | null;
  backupRefs: BackupRef[];
  totalStorageBytes: number;
  updatedAt: string;
}

export interface SyncBatchRecord {
  batchId: string;
  userId: string;
  schoolId: string;
  kind: "full_backup" | "progress_events";
  contentSha256: string;
  status: "pending" | "committed" | "aborted";
  stagingFileId: string | null;
  receiptJson: string | null;
  createdAt: string;
}

export interface McpGrantRecord {
  userId: string;
  schoolId: string;
  revokedBefore: string;
  allowStudy: boolean;
  allowSchedule: boolean;
  allowExams: boolean;
  allowTasks: boolean;
  allowCountdowns: boolean;
  updatedAt: string;
}

export interface CatalogItemRecord {
  itemId: string;
  schoolId: string;
  kind: "announcement" | "official_bank";
  version: number;
  title: string;
  summary: string;
  active: boolean;
  startsAt?: string | null;
  endsAt?: string | null;
  fileId?: string | null;
  contentSha256?: string | null;
  updatedBy: string;
  updatedAt: string;
}

export interface AdminAuditLogRecord {
  logId: string;
  operatorId: string;
  action: string;
  target: string;
  beforeJson: string | null;
  afterJson: string | null;
  createdAt: string;
}

export interface AuthenticatedActor {
  userId: string;
  email: string;
  isAdmin: boolean;
  mfaVerified: boolean;
}

export interface AggregatedGlobalUsage {
  period: string;
  dbReads: number;
  dbWrites: number;
  storageBytes: number;
  bandwidthBytes: number;
  functionExecutions: number;
  functionGbHours: number;
  budget: {
    dbReadsMonthly: number;
    dbWritesMonthly: number;
    storageBytes: number;
    bandwidthBytesMonthly: number;
    functionExecutionsMonthly: number;
    functionGbHoursMonthly: number;
  };
  ratios: {
    dbReads: number;
    dbWrites: number;
    storage: number;
    bandwidth: number;
    functionExecutions: number;
    functionGbHours: number;
  };
  level: "normal" | "warn" | "throttle" | "block";
}

export interface ReserveQuotaInput {
  userId: string;
  schoolId: string;
  batchId: string;
  kind: "full_backup" | "progress_events";
  contentSha256: string;
  limit: number | null; // null 表示管理员豁免个人日额度
  dateKey: string;
}

export interface ReserveQuotaResult {
  outcome: "reserved" | "quota_exceeded" | "duplicate_committed" | "duplicate_pending";
  existingReceiptJson?: string | null;
  usedAfter?: number;
}

export interface CloudStore {
  // Auth & Users
  createAuthUser(input: {
    userId: string;
    email: string;
    password: string;
    name: string;
    labels: string[];
  }): Promise<void>;
  updateAuthPassword(userId: string, newPassword: string): Promise<void>;
  deleteAllUserSessions(userId: string): Promise<void>;

  // Invite codes (atomic redemption)
  createInviteCode(record: InviteCodeRecord): Promise<void>;
  listInviteCodes(schoolId?: string): Promise<InviteCodeRecord[]>;
  revokeInviteCode(codeHash: string): Promise<boolean>;
  redeemInviteCodeAtomically(
    codeHash: string,
    nowIso: string
  ): Promise<{ ok: true; invite: InviteCodeRecord } | { ok: false; reason: string }>;

  // User Profiles
  createUserProfile(profile: UserProfileRecord): Promise<void>;
  getUserProfile(userId: string): Promise<UserProfileRecord | null>;
  getUserProfileByEmail(email: string): Promise<UserProfileRecord | null>;
  updateUserProfile(userId: string, patch: Partial<UserProfileRecord>): Promise<void>;

  // Quota Policy & Global Usage Shards
  getActivePolicy(): Promise<QuotaPolicyRecord>;
  savePolicy(policy: QuotaPolicyRecord): Promise<void>;
  listPolicyHistory(): Promise<QuotaPolicyRecord[]>;
  incrementGlobalUsageShard(
    userId: string,
    period: string,
    delta: Partial<Omit<GlobalUsageShard, "shardKey" | "period" | "shardIndex">>
  ): Promise<void>;
  getAggregatedGlobalUsage(period: string, budgetRatio: number): Promise<AggregatedGlobalUsage>;

  // Personal Daily Quota & Batch Idempotency (Atomic Transaction)
  getUserDailyUsage(userId: string, dateKey: string): Promise<UserDailyUsageRecord>;
  reserveSyncBatchAtomically(input: ReserveQuotaInput): Promise<ReserveQuotaResult>;
  commitSyncBatch(input: {
    batchId: string;
    userId: string;
    schoolId: string;
    head: SyncHeadRecord;
    receiptJson: string;
  }): Promise<void>;
  abortSyncBatchAndReleaseQuota(
    batchId: string,
    userId: string,
    kind: "full_backup" | "progress_events",
    dateKey: string
  ): Promise<void>;
  incrementMcpCallAtomically(
    userId: string,
    dateKey: string,
    limit: number | null
  ): Promise<{ allowed: boolean; count: number }>;

  // Sync Head & Storage Blobs
  getSyncHead(userId: string): Promise<SyncHeadRecord | null>;
  putPrivateBlob(fileId: string, bytes: Uint8Array, ownerUserId: string): Promise<void>;
  getPrivateBlob(fileId: string): Promise<{ bytes: Uint8Array; ownerUserId: string } | null>;
  deletePrivateBlob(fileId: string): Promise<void>;
  listOrphanPendingBatches(olderThanIso: string): Promise<SyncBatchRecord[]>;

  // MCP Grants (1-read immediate revocation)
  getMcpGrant(userId: string): Promise<McpGrantRecord | null>;
  upsertMcpGrant(grant: McpGrantRecord): Promise<void>;

  // Official Catalog & Audit Logs
  listCatalog(schoolId: string, kind?: "announcement" | "official_bank"): Promise<CatalogItemRecord[]>;
  upsertCatalogItem(item: CatalogItemRecord): Promise<void>;
  deleteCatalogItem(itemId: string): Promise<boolean>;
  appendAuditLog(entry: AdminAuditLogRecord): Promise<void>;
  listAuditLogs(limit?: number): Promise<AdminAuditLogRecord[]>;
}

export function defaultQuotaPolicy(): QuotaPolicyRecord {
  return {
    policyId: "active",
    version: 1,
    writePaused: false,
    normalFullDaily: DEFAULT_USER_QUOTAS.fullSyncDailyLimit,
    normalProgressDaily: DEFAULT_USER_QUOTAS.progressSyncDailyLimit,
    normalMcpDaily: DEFAULT_USER_QUOTAS.mcpCallsDailyLimit,
    adminBypassPersonalQuota: true,
    adminFollowGlobalBudget: true,
    backupRetentionCount: DEFAULT_USER_QUOTAS.backupRetentionCount,
    maxChunkBytes: MAX_SYNC_CHUNK_BYTES,
    budgetRatio: DEFAULT_PILOT_BUDGET_RATIO,
    updatedBy: "system",
    updatedAt: new Date().toISOString(),
  };
}

export function computeAggregatedGlobalUsage(
  period: string,
  shards: GlobalUsageShard[],
  budgetRatio: number
): AggregatedGlobalUsage {
  const sum = shards.reduce(
    (acc, s) => {
      acc.dbReads += s.dbReads;
      acc.dbWrites += s.dbWrites;
      acc.storageBytes += s.storageBytes;
      acc.bandwidthBytes += s.bandwidthBytes;
      acc.functionExecutions += s.functionExecutions;
      acc.functionGbHours += s.functionGbHours;
      return acc;
    },
    {
      dbReads: 0,
      dbWrites: 0,
      storageBytes: 0,
      bandwidthBytes: 0,
      functionExecutions: 0,
      functionGbHours: 0,
    }
  );

  const budget = {
    dbReadsMonthly: Math.floor(APPWRITE_FREE_LIMITS.dbReadsMonthly * budgetRatio),
    dbWritesMonthly: Math.floor(APPWRITE_FREE_LIMITS.dbWritesMonthly * budgetRatio),
    storageBytes: Math.floor(APPWRITE_FREE_LIMITS.storageBytes * budgetRatio),
    bandwidthBytesMonthly: Math.floor(APPWRITE_FREE_LIMITS.bandwidthBytesMonthly * budgetRatio),
    functionExecutionsMonthly: Math.floor(
      APPWRITE_FREE_LIMITS.functionExecutionsMonthly * budgetRatio
    ),
    functionGbHoursMonthly: APPWRITE_FREE_LIMITS.functionGbHoursMonthly * budgetRatio,
  };

  const ratios = {
    dbReads: budget.dbReadsMonthly > 0 ? sum.dbReads / budget.dbReadsMonthly : 0,
    dbWrites: budget.dbWritesMonthly > 0 ? sum.dbWrites / budget.dbWritesMonthly : 0,
    storage: budget.storageBytes > 0 ? sum.storageBytes / budget.storageBytes : 0,
    bandwidth: budget.bandwidthBytesMonthly > 0 ? sum.bandwidthBytes / budget.bandwidthBytesMonthly : 0,
    functionExecutions:
      budget.functionExecutionsMonthly > 0
        ? sum.functionExecutions / budget.functionExecutionsMonthly
        : 0,
    functionGbHours:
      budget.functionGbHoursMonthly > 0 ? sum.functionGbHours / budget.functionGbHoursMonthly : 0,
  };

  const maxRatio = Math.max(
    ratios.dbReads,
    ratios.dbWrites,
    ratios.storage,
    ratios.bandwidth,
    ratios.functionExecutions,
    ratios.functionGbHours
  );

  const level: AggregatedGlobalUsage["level"] =
    maxRatio >= 1.0 ? "block" : maxRatio >= 0.95 ? "throttle" : maxRatio >= 0.8 ? "warn" : "normal";

  return { period, ...sum, budget, ratios, level };
}

/**
 * 内存事务存储实现：用于高并发竞态单元测试与本地离线模拟器，语义与 Appwrite TablesDB 事务保持一致。
 */
export class InMemoryCloudStore implements CloudStore {
  public authUsers = new Map<string, { email: string; password: string; name: string; labels: string[] }>();
  public invites = new Map<string, InviteCodeRecord>();
  public profiles = new Map<string, UserProfileRecord>();
  public policyHistory: QuotaPolicyRecord[] = [defaultQuotaPolicy()];
  public shards = new Map<string, GlobalUsageShard>();
  public dailyUsage = new Map<string, UserDailyUsageRecord>();
  public syncHeads = new Map<string, SyncHeadRecord>();
  public syncBatches = new Map<string, SyncBatchRecord>();
  public blobs = new Map<string, { bytes: Uint8Array; ownerUserId: string }>();
  public mcpGrants = new Map<string, McpGrantRecord>();
  public catalog = new Map<string, CatalogItemRecord>();
  public auditLogs: AdminAuditLogRecord[] = [];
  public sessionsInvalidatedCount = new Map<string, number>();

  async createAuthUser(input: {
    userId: string;
    email: string;
    password: string;
    name: string;
    labels: string[];
  }): Promise<void> {
    for (const u of this.authUsers.values()) {
      if (u.email.toLowerCase() === input.email.toLowerCase()) {
        throw new Error("EMAIL_ALREADY_EXISTS");
      }
    }
    this.authUsers.set(input.userId, {
      email: input.email.toLowerCase(),
      password: input.password,
      name: input.name,
      labels: [...input.labels],
    });
  }

  async updateAuthPassword(userId: string, newPassword: string): Promise<void> {
    const existing = this.authUsers.get(userId);
    if (!existing) throw new Error("USER_NOT_FOUND");
    existing.password = newPassword;
  }

  async deleteAllUserSessions(userId: string): Promise<void> {
    this.sessionsInvalidatedCount.set(
      userId,
      (this.sessionsInvalidatedCount.get(userId) ?? 0) + 1
    );
  }

  async createInviteCode(record: InviteCodeRecord): Promise<void> {
    this.invites.set(record.codeHash, { ...record });
  }

  async listInviteCodes(schoolId?: string): Promise<InviteCodeRecord[]> {
    const list = Array.from(this.invites.values());
    return schoolId ? list.filter((i) => i.schoolId === schoolId) : list;
  }

  async revokeInviteCode(codeHash: string): Promise<boolean> {
    const item = this.invites.get(codeHash);
    if (!item) return false;
    item.revoked = true;
    return true;
  }

  async redeemInviteCodeAtomically(
    codeHash: string,
    nowIso: string
  ): Promise<{ ok: true; invite: InviteCodeRecord } | { ok: false; reason: string }> {
    const invite = this.invites.get(codeHash);
    if (!invite) return { ok: false, reason: "邀请码不存在" };
    if (invite.revoked) return { ok: false, reason: "邀请码已作废" };
    if (invite.expiresAt < nowIso) return { ok: false, reason: "邀请码已过期" };
    if (invite.usedCount >= invite.maxUses) return { ok: false, reason: "邀请码名额已用完" };
    invite.usedCount += 1;
    return { ok: true, invite: { ...invite } };
  }

  async createUserProfile(profile: UserProfileRecord): Promise<void> {
    this.profiles.set(profile.userId, { ...profile });
  }

  async getUserProfile(userId: string): Promise<UserProfileRecord | null> {
    const p = this.profiles.get(userId);
    return p ? { ...p } : null;
  }

  async getUserProfileByEmail(email: string): Promise<UserProfileRecord | null> {
    const target = email.trim().toLowerCase();
    for (const p of this.profiles.values()) {
      if (p.email.toLowerCase() === target) return { ...p };
    }
    return null;
  }

  async updateUserProfile(userId: string, patch: Partial<UserProfileRecord>): Promise<void> {
    const p = this.profiles.get(userId);
    if (!p) throw new Error("PROFILE_NOT_FOUND");
    this.profiles.set(userId, { ...p, ...patch });
  }

  async getActivePolicy(): Promise<QuotaPolicyRecord> {
    return { ...this.policyHistory[this.policyHistory.length - 1] };
  }

  async savePolicy(policy: QuotaPolicyRecord): Promise<void> {
    this.policyHistory.push({ ...policy });
  }

  async listPolicyHistory(): Promise<QuotaPolicyRecord[]> {
    return this.policyHistory.map((p) => ({ ...p }));
  }

  async incrementGlobalUsageShard(
    userId: string,
    period: string,
    delta: Partial<Omit<GlobalUsageShard, "shardKey" | "period" | "shardIndex">>
  ): Promise<void> {
    const idx = shardIndexForUser(userId);
    const shardKey = `${period}:shard_${idx}`;
    const current = this.shards.get(shardKey) ?? {
      shardKey,
      period,
      shardIndex: idx,
      dbReads: 0,
      dbWrites: 0,
      storageBytes: 0,
      bandwidthBytes: 0,
      functionExecutions: 0,
      functionGbHours: 0,
    };
    current.dbReads += delta.dbReads ?? 0;
    current.dbWrites += delta.dbWrites ?? 0;
    current.storageBytes = Math.max(0, current.storageBytes + (delta.storageBytes ?? 0));
    current.bandwidthBytes += delta.bandwidthBytes ?? 0;
    current.functionExecutions += delta.functionExecutions ?? 0;
    current.functionGbHours += delta.functionGbHours ?? 0;
    this.shards.set(shardKey, current);
  }

  async getAggregatedGlobalUsage(
    period: string,
    budgetRatio: number
  ): Promise<AggregatedGlobalUsage> {
    const matched: GlobalUsageShard[] = [];
    for (let i = 0; i < GLOBAL_USAGE_SHARD_COUNT; i++) {
      const shard = this.shards.get(`${period}:shard_${i}`);
      if (shard) matched.push(shard);
    }
    return computeAggregatedGlobalUsage(period, matched, budgetRatio);
  }

  async getUserDailyUsage(userId: string, dateKey: string): Promise<UserDailyUsageRecord> {
    const key = `${userId}:${dateKey}`;
    return (
      this.dailyUsage.get(key) ?? {
        key,
        userId,
        date: dateKey,
        fullCount: 0,
        progressCount: 0,
        mcpCalls: 0,
      }
    );
  }

  async reserveSyncBatchAtomically(input: ReserveQuotaInput): Promise<ReserveQuotaResult> {
    const existing = this.syncBatches.get(input.batchId);
    if (existing) {
      if (existing.userId !== input.userId) {
        return { outcome: "duplicate_pending" };
      }
      if (existing.status === "committed") {
        return {
          outcome: "duplicate_committed",
          existingReceiptJson: existing.receiptJson,
        };
      }
      if (existing.status === "pending") {
        return { outcome: "duplicate_pending" };
      }
    }

    const usageKey = `${input.userId}:${input.dateKey}`;
    const usage = this.dailyUsage.get(usageKey) ?? {
      key: usageKey,
      userId: input.userId,
      date: input.dateKey,
      fullCount: 0,
      progressCount: 0,
      mcpCalls: 0,
    };

    const currentCount = input.kind === "full_backup" ? usage.fullCount : usage.progressCount;
    if (input.limit !== null && currentCount >= input.limit) {
      return { outcome: "quota_exceeded", usedAfter: currentCount };
    }

    if (input.kind === "full_backup") {
      usage.fullCount += 1;
    } else {
      usage.progressCount += 1;
    }
    this.dailyUsage.set(usageKey, usage);

    this.syncBatches.set(input.batchId, {
      batchId: input.batchId,
      userId: input.userId,
      schoolId: input.schoolId,
      kind: input.kind,
      contentSha256: input.contentSha256,
      status: "pending",
      stagingFileId: null,
      receiptJson: null,
      createdAt: new Date().toISOString(),
    });

    return {
      outcome: "reserved",
      usedAfter: input.kind === "full_backup" ? usage.fullCount : usage.progressCount,
    };
  }

  async commitSyncBatch(input: {
    batchId: string;
    userId: string;
    schoolId: string;
    head: SyncHeadRecord;
    receiptJson: string;
  }): Promise<void> {
    const batch = this.syncBatches.get(input.batchId);
    if (batch) {
      batch.status = "committed";
      batch.receiptJson = input.receiptJson;
    }
    this.syncHeads.set(input.userId, {
      ...input.head,
      backupRefs: input.head.backupRefs.map((b) => ({ ...b })),
    });
  }

  async abortSyncBatchAndReleaseQuota(
    batchId: string,
    userId: string,
    kind: "full_backup" | "progress_events",
    dateKey: string
  ): Promise<void> {
    const batch = this.syncBatches.get(batchId);
    if (batch && batch.status === "pending") {
      batch.status = "aborted";
      const usageKey = `${userId}:${dateKey}`;
      const usage = this.dailyUsage.get(usageKey);
      if (usage) {
        if (kind === "full_backup" && usage.fullCount > 0) usage.fullCount -= 1;
        if (kind === "progress_events" && usage.progressCount > 0) usage.progressCount -= 1;
      }
    }
  }

  async incrementMcpCallAtomically(
    userId: string,
    dateKey: string,
    limit: number | null
  ): Promise<{ allowed: boolean; count: number }> {
    const usageKey = `${userId}:${dateKey}`;
    const usage = this.dailyUsage.get(usageKey) ?? {
      key: usageKey,
      userId,
      date: dateKey,
      fullCount: 0,
      progressCount: 0,
      mcpCalls: 0,
    };
    if (limit !== null && usage.mcpCalls >= limit) {
      return { allowed: false, count: usage.mcpCalls };
    }
    usage.mcpCalls += 1;
    this.dailyUsage.set(usageKey, usage);
    return { allowed: true, count: usage.mcpCalls };
  }

  async getSyncHead(userId: string): Promise<SyncHeadRecord | null> {
    const h = this.syncHeads.get(userId);
    return h ? { ...h, backupRefs: h.backupRefs.map((b) => ({ ...b })) } : null;
  }

  async putPrivateBlob(fileId: string, bytes: Uint8Array, ownerUserId: string): Promise<void> {
    this.blobs.set(fileId, { bytes: new Uint8Array(bytes), ownerUserId });
  }

  async getPrivateBlob(fileId: string): Promise<{ bytes: Uint8Array; ownerUserId: string } | null> {
    const b = this.blobs.get(fileId);
    return b ? { bytes: new Uint8Array(b.bytes), ownerUserId: b.ownerUserId } : null;
  }

  async deletePrivateBlob(fileId: string): Promise<void> {
    this.blobs.delete(fileId);
  }

  async listOrphanPendingBatches(olderThanIso: string): Promise<SyncBatchRecord[]> {
    return Array.from(this.syncBatches.values()).filter(
      (b) => b.status === "pending" && b.createdAt < olderThanIso
    );
  }

  async getMcpGrant(userId: string): Promise<McpGrantRecord | null> {
    const g = this.mcpGrants.get(userId);
    return g ? { ...g } : null;
  }

  async upsertMcpGrant(grant: McpGrantRecord): Promise<void> {
    this.mcpGrants.set(grant.userId, { ...grant });
  }

  async listCatalog(
    schoolId: string,
    kind?: "announcement" | "official_bank"
  ): Promise<CatalogItemRecord[]> {
    return Array.from(this.catalog.values()).filter(
      (item) => item.schoolId === schoolId && (!kind || item.kind === kind)
    );
  }

  async upsertCatalogItem(item: CatalogItemRecord): Promise<void> {
    this.catalog.set(item.itemId, { ...item });
  }

  async deleteCatalogItem(itemId: string): Promise<boolean> {
    return this.catalog.delete(itemId);
  }

  async appendAuditLog(entry: AdminAuditLogRecord): Promise<void> {
    this.auditLogs.unshift({ ...entry });
  }

  async listAuditLogs(limit = 50): Promise<AdminAuditLogRecord[]> {
    return this.auditLogs.slice(0, limit).map((e) => ({ ...e }));
  }
}

export { beijingDateKey, billingCycleKey };
