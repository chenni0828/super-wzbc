import {
  APPWRITE_FREE_LIMITS,
  DEFAULT_PILOT_BUDGET_RATIO,
  DEFAULT_USER_QUOTAS,
  MAX_SYNC_CHUNK_BYTES,
  beijingDateKey,
  billingCycleKey,
  shardIndexForUser,
} from "../../../../shared/constants.ts";
import { sha256Hex } from "../../../../shared/crypto.ts";
import { nextOfficialBankFeed } from "../officialBankFeed.ts";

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
  status: "active" | "suspended" | "deleting" | "deleted";
  inviteCodeHash: string;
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
  uploadKind?: "full_backup" | "record_delta";
  uploadBytes?: number;
  batchId?: string;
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
  kind: "full_backup" | "record_delta" | "progress_events" | "blob_cleanup";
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
  kind: "official_bank";
  version: number;
  title: string;
  summary: string;
  active: boolean;
  startsAt?: string | null;
  endsAt?: string | null;
  fileId?: string | null;
  contentSha256?: string | null;
  questionCount?: number | null;
  byteLength?: number | null;
  externalUrl?: string | null;
  updatedBy: string;
  updatedAt: string;
}

export interface OfficialBankFeedEntry {
  itemId: string;
  schoolId: string;
  version: number;
  title: string;
  summary: string;
  active: boolean;
  startsAt: string | null;
  endsAt: string | null;
  fileId: string | null;
  contentSha256: string | null;
  questionCount: number | null;
  byteLength: number | null;
  externalUrl: string | null;
  updatedAt: string;
}

export interface OfficialBankFeedDoc {
  schoolId: string;
  revision: number;
  entries: OfficialBankFeedEntry[];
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

export interface OperationalCleanupResult {
  batches: number;
  userDailyUsage: number;
  auditLogs: number;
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
  kind: "full_backup" | "record_delta" | "progress_events";
  contentSha256: string;
  limit: number | null; // null 表示管理员豁免个人日额度
  dateKey: string;
}

export interface ReserveQuotaResult {
  outcome: "reserved" | "quota_exceeded" | "duplicate_committed" | "duplicate_pending" | "batch_mismatch";
  existingReceiptJson?: string | null;
  usedAfter?: number;
}

export function matchSyncBatch(batch: SyncBatchRecord, input: ReserveQuotaInput): ReserveQuotaResult | null {
  if (batch.batchId !== input.batchId || batch.userId !== input.userId ||
      batch.schoolId !== input.schoolId || batch.kind !== input.kind ||
      batch.contentSha256 !== input.contentSha256) {
    return { outcome: "batch_mismatch" };
  }
  if (batch.status === "committed") {
    return { outcome: "duplicate_committed", existingReceiptJson: batch.receiptJson };
  }
  return batch.status === "pending" ? { outcome: "duplicate_pending" } : null;
}

export type InviteRedemption =
  | { ok: true; invite: InviteCodeRecord }
  | { ok: false; reason: string; missing?: boolean };

export interface CloudStore {
  // Auth & Users
  createAuthUser(input: {
    userId: string;
    email: string;
    password: string;
    name: string;
    labels: string[];
  }): Promise<void>;
  deleteAuthUser(userId: string): Promise<void>;
  deleteAllUserSessions(userId: string): Promise<void>;

  // Invite codes (atomic redemption)
  createInviteCode(record: InviteCodeRecord): Promise<void>;
  listInviteCodes(schoolId?: string): Promise<InviteCodeRecord[]>;
  revokeInviteCode(codeHash: string): Promise<boolean>;
  redeemInviteCodeAtomically(
    codeHash: string,
    nowIso: string
  ): Promise<InviteRedemption>;
  releaseInviteUse(codeHash: string): Promise<void>;

  // User Profiles
  createUserProfile(profile: UserProfileRecord): Promise<void>;
  getUserProfile(userId: string): Promise<UserProfileRecord | null>;
  getUserProfileByEmail(email: string): Promise<UserProfileRecord | null>;
  updateUserProfile(userId: string, patch: Partial<UserProfileRecord>): Promise<void>;
  deleteUserProfile(userId: string): Promise<void>;
  listDeletingUserProfiles(limit?: number): Promise<UserProfileRecord[]>;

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
  getPeriodBandwidthRatio(period: string, budgetRatio: number): Promise<number>;

  // Personal Daily Quota & Batch Idempotency (Atomic Transaction)
  getUserDailyUsage(userId: string, dateKey: string): Promise<UserDailyUsageRecord>;
  getSyncBatch(batchId: string): Promise<SyncBatchRecord | null>;
  reserveSyncBatchAtomically(input: ReserveQuotaInput): Promise<ReserveQuotaResult>;
  commitSyncBatch(input: {
    batchId: string;
    userId: string;
    schoolId: string;
    head: SyncHeadRecord;
    receiptJson: string;
  }): Promise<void>;
  setSyncBatchStagingFile(
    batchId: string,
    userId: string,
    fileId: string
  ): Promise<void>;
  listSyncBatchesForUser(
    userId: string, schoolId: string, progress?: { after: number; through: number }
  ): Promise<SyncBatchRecord[]>;
  abortSyncBatchAndReleaseQuota(
    batchId: string,
    userId: string,
    kind: "full_backup" | "record_delta" | "progress_events",
    dateKey: string
  ): Promise<void>;
  incrementMcpCallAtomically(
    userId: string,
    dateKey: string,
    limit: number | null
  ): Promise<{ allowed: boolean; count: number }>;

  // Sync Head & Storage Blobs
  getSyncHead(userId: string): Promise<SyncHeadRecord | null>;
  deleteSyncHead(userId: string): Promise<void>;
  deleteUserSyncBatches(userId: string, schoolId: string): Promise<void>;
  deleteUserDailyUsage(userId: string): Promise<void>;
  putPrivateBlob(fileId: string, bytes: Uint8Array, ownerUserId: string): Promise<void>;
  privateBlobSize(fileId: string): Promise<number>;
  getPrivateBlob(fileId: string): Promise<{ bytes: Uint8Array; ownerUserId: string } | null>;
  listPrivateBlobIdsForUser(userId: string): Promise<string[]>;
  deletePrivateBlob(fileId: string): Promise<void>;
  listOrphanPendingBatches(olderThanIso: string): Promise<SyncBatchRecord[]>;
  enqueueBlobCleanup(input: {
    fileId: string;
    userId: string;
    schoolId: string;
    nowIso: string;
  }): Promise<void>;
  listPendingBlobCleanups(limit?: number): Promise<SyncBatchRecord[]>;
  completeBlobCleanup(batchId: string): Promise<void>;

  // MCP Grants (1-read immediate revocation)
  getMcpGrant(userId: string): Promise<McpGrantRecord | null>;
  upsertMcpGrant(grant: McpGrantRecord): Promise<void>;
  deleteMcpGrant(userId: string): Promise<void>;
  revokeMcpOAuthConsents(userJwt: string): Promise<number>;

  // Official Catalog & Audit Logs
  listCatalog(schoolId: string, kind?: "official_bank"): Promise<CatalogItemRecord[]>;
  getCatalogItem(itemId: string): Promise<CatalogItemRecord | null>;
  upsertCatalogItem(item: CatalogItemRecord): Promise<void>;
  deleteCatalogItem(itemId: string): Promise<boolean>;
  getOfficialBankFeed(schoolId: string): Promise<OfficialBankFeedDoc | null>;
  createOfficialBankFeed(doc: OfficialBankFeedDoc): Promise<void>;
  commitOfficialBankChange(
    previous: CatalogItemRecord | null,
    item: CatalogItemRecord,
    audit: AdminAuditLogRecord
  ): Promise<void>;
  appendAuditLog(entry: AdminAuditLogRecord): Promise<void>;
  listAuditLogs(limit?: number): Promise<AdminAuditLogRecord[]>;
  cleanupOperationalRecords(input: {
    batchBeforeIso: string;
    usageBeforeDate: string;
    auditBeforeIso: string;
    limit?: number;
  }): Promise<OperationalCleanupResult>;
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
      acc.storageBytes += s.storageBytes;
      if (s.period === period) {
        acc.dbReads += s.dbReads;
        acc.dbWrites += s.dbWrites;
        acc.bandwidthBytes += s.bandwidthBytes;
        acc.functionExecutions += s.functionExecutions;
        acc.functionGbHours += s.functionGbHours;
      }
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
  sum.storageBytes = Math.max(0, sum.storageBytes);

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
  public officialBankFeeds = new Map<string, OfficialBankFeedDoc>();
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
    for (const label of input.labels) {
      if (!/^[A-Za-z0-9]{1,36}$/.test(label)) {
        throw new Error(`INVALID_LABEL: ${label}`);
      }
    }
    this.authUsers.set(input.userId, {
      email: input.email.toLowerCase(),
      password: input.password,
      name: input.name,
      labels: [...input.labels],
    });
  }

  async deleteAuthUser(userId: string): Promise<void> {
    this.authUsers.delete(userId);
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
  ): Promise<InviteRedemption> {
    const invite = this.invites.get(codeHash);
    if (!invite) return { ok: false, reason: "邀请码不存在", missing: true };
    if (invite.revoked) return { ok: false, reason: "邀请码已作废" };
    if (invite.expiresAt < nowIso) return { ok: false, reason: "邀请码已过期" };
    if (invite.usedCount >= invite.maxUses) return { ok: false, reason: "邀请码名额已用完" };
    invite.usedCount += 1;
    return { ok: true, invite: { ...invite } };
  }

  async releaseInviteUse(codeHash: string): Promise<void> {
    const invite = this.invites.get(codeHash);
    if (invite && invite.usedCount > 0) invite.usedCount -= 1;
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

  async deleteUserProfile(userId: string): Promise<void> {
    this.profiles.delete(userId);
  }

  async listDeletingUserProfiles(limit = 50): Promise<UserProfileRecord[]> {
    return Array.from(this.profiles.values())
      .filter((p) => p.status === "deleting")
      .slice(0, limit)
      .map((p) => ({ ...p }));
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
    current.storageBytes += delta.storageBytes ?? 0;
    current.bandwidthBytes += delta.bandwidthBytes ?? 0;
    current.functionExecutions += delta.functionExecutions ?? 0;
    current.functionGbHours += delta.functionGbHours ?? 0;
    this.shards.set(shardKey, current);
  }

  async getAggregatedGlobalUsage(
    period: string,
    budgetRatio: number
  ): Promise<AggregatedGlobalUsage> {
    return computeAggregatedGlobalUsage(
      period,
      [...this.shards.values()].map((shard) => ({ ...shard })),
      budgetRatio
    );
  }

  async getPeriodBandwidthRatio(period: string, budgetRatio: number): Promise<number> {
    const budget = Math.floor(APPWRITE_FREE_LIMITS.bandwidthBytesMonthly * budgetRatio);
    if (budget <= 0) return 1;
    let total = 0;
    for (const shard of this.shards.values()) {
      if (shard.period === period) total += shard.bandwidthBytes;
    }
    return total / budget;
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

  async getSyncBatch(batchId: string): Promise<SyncBatchRecord | null> {
    const batch = this.syncBatches.get(batchId);
    return batch ? { ...batch } : null;
  }

  async reserveSyncBatchAtomically(input: ReserveQuotaInput): Promise<ReserveQuotaResult> {
    const existing = this.syncBatches.get(input.batchId);
    if (existing) {
      const duplicate = matchSyncBatch(existing, input);
      if (duplicate) return duplicate;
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

    const currentCount = input.kind === "progress_events" ? usage.progressCount : usage.fullCount;
    if (input.kind !== "full_backup" && input.limit !== null && currentCount >= input.limit) {
      return { outcome: "quota_exceeded", usedAfter: currentCount };
    }

    if (input.kind !== "full_backup") {
      if (input.kind === "record_delta") usage.fullCount += 1;
      else usage.progressCount += 1;
      this.dailyUsage.set(usageKey, usage);
    }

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
      usedAfter: input.kind === "progress_events" ? usage.progressCount : usage.fullCount,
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
    if (!batch || batch.status !== "pending" || batch.userId !== input.userId ||
        batch.schoolId !== input.schoolId) {
      throw new Error("INVALID_SYNC_BATCH");
    }
    if ((this.syncHeads.get(input.userId)?.headVersion ?? 0) !== input.head.headVersion - 1) {
      throw new Error("VERSION_CONFLICT");
    }
    batch.status = "committed";
    batch.receiptJson = input.receiptJson;
    this.syncHeads.set(input.userId, {
      ...input.head,
      backupRefs: input.head.backupRefs.map((b) => ({ ...b })),
    });
  }

  async setSyncBatchStagingFile(
    batchId: string,
    userId: string,
    fileId: string
  ): Promise<void> {
    const batch = this.syncBatches.get(batchId);
    if (!batch || batch.userId !== userId || batch.status !== "pending") {
      throw new Error("INVALID_SYNC_BATCH");
    }
    batch.stagingFileId = fileId;
  }

  async listSyncBatchesForUser(
    userId: string,
    schoolId: string,
    progress?: { after: number; through: number }
  ): Promise<SyncBatchRecord[]> {
    return Array.from(this.syncBatches.values())
      .filter(batch => !progress || (batch.status === "committed" && batch.kind === "progress_events"))
      .filter((batch) => batch.userId === userId && batch.schoolId === schoolId)
      .map((batch) => ({ ...batch }));
  }

  async abortSyncBatchAndReleaseQuota(
    batchId: string,
    userId: string,
    kind: "full_backup" | "record_delta" | "progress_events",
    dateKey: string
  ): Promise<void> {
    const batch = this.syncBatches.get(batchId);
    if (batch && batch.status === "pending" && batch.userId === userId && batch.kind === kind) {
      batch.status = "aborted";
      const usageKey = `${userId}:${dateKey}`;
      const usage = this.dailyUsage.get(usageKey);
      if (usage) {
        if (kind === "record_delta" && usage.fullCount > 0) usage.fullCount -= 1;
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

  async deleteSyncHead(userId: string): Promise<void> {
    this.syncHeads.delete(userId);
  }

  async deleteUserSyncBatches(userId: string, schoolId: string): Promise<void> {
    for (const [key, batch] of this.syncBatches) {
      if (batch.userId === userId && batch.schoolId === schoolId && batch.kind !== "blob_cleanup") {
        this.syncBatches.delete(key);
      }
    }
  }

  async deleteUserDailyUsage(userId: string): Promise<void> {
    for (const [key, usage] of this.dailyUsage) {
      if (usage.userId === userId) {
        this.dailyUsage.delete(key);
      }
    }
  }

  async putPrivateBlob(fileId: string, bytes: Uint8Array, ownerUserId: string): Promise<void> {
    this.blobs.set(fileId, { bytes: new Uint8Array(bytes), ownerUserId });
  }

  async privateBlobSize(fileId: string): Promise<number> {
    return this.blobs.get(fileId)?.bytes.byteLength ?? 0;
  }

  async getPrivateBlob(fileId: string): Promise<{ bytes: Uint8Array; ownerUserId: string } | null> {
    const b = this.blobs.get(fileId);
    return b ? { bytes: new Uint8Array(b.bytes), ownerUserId: b.ownerUserId } : null;
  }

  async listPrivateBlobIdsForUser(userId: string): Promise<string[]> {
    const out: string[] = [];
    for (const [fileId, blob] of this.blobs) {
      if (blob.ownerUserId === userId) out.push(fileId);
    }
    return out;
  }

  async deletePrivateBlob(fileId: string): Promise<void> {
    this.blobs.delete(fileId);
  }

  async listOrphanPendingBatches(olderThanIso: string): Promise<SyncBatchRecord[]> {
    return Array.from(this.syncBatches.values()).filter(
      (b) => b.status === "pending" && b.kind !== "blob_cleanup" && b.createdAt < olderThanIso
    );
  }

  async enqueueBlobCleanup(input: {
    fileId: string;
    userId: string;
    schoolId: string;
    nowIso: string;
  }): Promise<void> {
    const digest = sha256Hex(input.fileId);
    const batchId = `cln_${digest.slice(0, 28)}`;
    this.syncBatches.set(batchId, {
      batchId,
      userId: input.userId,
      schoolId: input.schoolId,
      kind: "blob_cleanup",
      contentSha256: digest,
      status: "pending",
      stagingFileId: input.fileId,
      receiptJson: null,
      createdAt: input.nowIso,
    });
  }

  async listPendingBlobCleanups(limit = 50): Promise<SyncBatchRecord[]> {
    return Array.from(this.syncBatches.values())
      .filter((b) => b.status === "pending" && b.kind === "blob_cleanup")
      .slice(0, limit)
      .map((b) => ({ ...b }));
  }

  async completeBlobCleanup(batchId: string): Promise<void> {
    this.syncBatches.delete(batchId);
  }

  async getMcpGrant(userId: string): Promise<McpGrantRecord | null> {
    const g = this.mcpGrants.get(userId);
    return g ? { ...g } : null;
  }

  async upsertMcpGrant(grant: McpGrantRecord): Promise<void> {
    this.mcpGrants.set(grant.userId, { ...grant });
  }

  async deleteMcpGrant(userId: string): Promise<void> {
    this.mcpGrants.delete(userId);
  }

  async revokeMcpOAuthConsents(_userJwt: string): Promise<number> {
    return 0;
  }

  async listCatalog(
    schoolId: string,
    kind?: "official_bank"
  ): Promise<CatalogItemRecord[]> {
    return Array.from(this.catalog.values()).filter(
      (item) => item.schoolId === schoolId && (!kind || item.kind === kind)
    );
  }

  async getCatalogItem(itemId: string): Promise<CatalogItemRecord | null> {
    const item = this.catalog.get(itemId);
    return item ? { ...item } : null;
  }

  async upsertCatalogItem(item: CatalogItemRecord): Promise<void> {
    this.catalog.set(item.itemId, { ...item });
  }

  async deleteCatalogItem(itemId: string): Promise<boolean> {
    return this.catalog.delete(itemId);
  }

  async getOfficialBankFeed(schoolId: string): Promise<OfficialBankFeedDoc | null> {
    const doc = this.officialBankFeeds.get(schoolId);
    return doc
      ? {
          ...doc,
          entries: doc.entries.map((entry) => ({ ...entry })),
        }
      : null;
  }

  async createOfficialBankFeed(doc: OfficialBankFeedDoc): Promise<void> {
    if (!this.officialBankFeeds.has(doc.schoolId)) this.officialBankFeeds.set(doc.schoolId, doc);
  }

  async commitOfficialBankChange(
    previous: CatalogItemRecord | null,
    item: CatalogItemRecord,
    audit: AdminAuditLogRecord
  ): Promise<void> {
    const catalog = [...this.catalog.values()].filter((row) => row.schoolId === item.schoolId);
    const feed = nextOfficialBankFeed(previous, item, catalog, this.officialBankFeeds.get(item.schoolId) ?? null);
    this.catalog.set(item.itemId, { ...item });
    this.officialBankFeeds.set(item.schoolId, feed);
    this.auditLogs.unshift({ ...audit });
  }

  async appendAuditLog(entry: AdminAuditLogRecord): Promise<void> {
    this.auditLogs.unshift({ ...entry });
  }

  async listAuditLogs(limit = 50): Promise<AdminAuditLogRecord[]> {
    return this.auditLogs.slice(0, limit).map((e) => ({ ...e }));
  }

  async cleanupOperationalRecords(input: {
    batchBeforeIso: string;
    usageBeforeDate: string;
    auditBeforeIso: string;
    limit?: number;
  }): Promise<OperationalCleanupResult> {
    const limit = Math.max(1, Math.min(input.limit ?? 500, 1000));
    let batches = 0;
    for (const [key, batch] of this.syncBatches) {
      if (batches >= limit) break;
      if (batch.status === "committed" && batch.kind === "progress_events") continue;
      if (batch.status !== "pending" && batch.createdAt < input.batchBeforeIso) {
        this.syncBatches.delete(key);
        batches += 1;
      }
    }
    let userDailyUsage = 0;
    for (const [key, usage] of this.dailyUsage) {
      if (userDailyUsage >= limit) break;
      if (usage.date < input.usageBeforeDate) {
        this.dailyUsage.delete(key);
        userDailyUsage += 1;
      }
    }
    let auditLogs = 0;
    this.auditLogs = this.auditLogs.filter((entry) => {
      if (auditLogs < limit && entry.createdAt < input.auditBeforeIso) {
        auditLogs += 1;
        return false;
      }
      return true;
    });
    return { batches, userDailyUsage, auditLogs };
  }
}

export { beijingDateKey, billingCycleKey };
