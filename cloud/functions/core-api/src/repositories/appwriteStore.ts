import {
  Account,
  Client,
  Permission,
  Query,
  Role,
  Storage,
  TablesDB,
  Users,
} from "node-appwrite";
import { InputFile } from "node-appwrite/file";
import { sha256Hex } from "../../../../shared/crypto.ts";
import {
  APPWRITE_FREE_LIMITS,
  BUCKET_ID,
  DATABASE_ID,
  TABLES,
  shardIndexForUser,
} from "../../../../shared/constants.ts";
import {
  computeAggregatedGlobalUsage,
  defaultQuotaPolicy,
  matchSyncBatch,
  type AdminAuditLogRecord,
  type AggregatedGlobalUsage,
  type BackupRef,
  type CatalogItemRecord,
  type CloudStore,
  type GlobalUsageShard,
  type InviteCodeRecord,
  type InviteRedemption,
  type McpGrantRecord,
  type OfficialBankFeedDoc,
  type OfficialBankFeedEntry,
  type OperationalCleanupResult,
  type QuotaPolicyRecord,
  type ReserveQuotaInput,
  type ReserveQuotaResult,
  type SyncBatchRecord,
  type SyncHeadRecord,
  type UserDailyUsageRecord,
  type UserProfileRecord,
} from "./store.ts";
import { AppwriteAnnouncementRepository } from "../features/announcements/appwriteRepository.ts";
import { nextOfficialBankFeed } from "../officialBankFeed.ts";

export interface AppwriteStoreConfig {
  endpoint: string;
  projectId: string;
  apiKey: string;
  databaseId?: string;
  bucketId?: string;
}

function isNotFound(err: unknown): boolean {
  const e = err as { code?: number; type?: string };
  return e?.code === 404 || e?.type === "document_not_found" || e?.type === "row_not_found" || e?.type === "storage_file_not_found";
}

function isAlreadyExists(err: unknown): boolean {
  const e = err as { code?: number; type?: string };
  return e?.code === 409 || e?.type === "document_already_exists" || e?.type === "row_already_exists";
}

function isLimitReached(err: unknown): boolean {
  const e = err as { code?: number; type?: string; message?: string };
  return (
    e?.code === 400 ||
    e?.type === "document_invalid_structure" ||
    Boolean(e?.message && /max|limit|greater|exceed/i.test(e.message))
  );
}

function safeRowId(raw: string): string {
  // Appwrite rowId 最大 36 字符且仅支持 [a-zA-Z0-9._-]
  return raw.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 36);
}

function batchRowId(batchId: string): string {
  // 已发布客户端的批次 ID 直接复用旧行。超长或含特殊字符的 ID 不能截断后混用。
  return /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,35}$/.test(batchId)
    ? batchId
    : sha256Hex(batchId).slice(0, 36);
}

/**
 * 基于 Appwrite Cloud 2.0 `TablesDB` + `Storage` + `Users` 的生产级 `CloudStore` 实现。
 * - 利用 `TablesDB.incrementRowColumn(..., max)` 与 `decrementRowColumn(..., min)` 实现数据库侧原子限额扣减与回滚；
 * - 利用 `sync_batches` 唯一 `batchId` 主键保障幂等去重；
 * - 利用 Private Bucket + File Security 严格隔离私人备份块。
 */
export class AppwriteCloudStore implements CloudStore {
  private readonly tablesDb: TablesDB;
  private readonly storage: Storage;
  private readonly users: Users;
  private readonly dbId: string;
  private readonly bucketId: string;
  private readonly endpoint: string;
  private readonly projectId: string;
  private readonly apiKey: string;

  constructor(config: AppwriteStoreConfig) {
    const client = new Client()
      .setEndpoint(config.endpoint)
      .setProject(config.projectId)
      .setKey(config.apiKey);
    this.tablesDb = new TablesDB(client);
    this.storage = new Storage(client);
    this.users = new Users(client);
    this.dbId = config.databaseId ?? DATABASE_ID;
    this.bucketId = config.bucketId ?? BUCKET_ID;
    this.endpoint = config.endpoint.replace(/\/$/, "");
    this.projectId = config.projectId;
    this.apiKey = config.apiKey;
  }

  createAnnouncementRepository(): AppwriteAnnouncementRepository {
    return new AppwriteAnnouncementRepository(this.tablesDb, this.dbId);
  }

  private async inTransaction<T>(run: (transactionId: string) => Promise<T>): Promise<T> {
    const { $id: transactionId } = await this.tablesDb.createTransaction();
    try {
      const result = await run(transactionId);
      const committed = await this.tablesDb.updateTransaction({ transactionId, commit: true });
      if (committed.status !== "committed") throw new Error("TRANSACTION_NOT_COMMITTED");
      return result;
    } catch (err) {
      await this.tablesDb.updateTransaction({ transactionId, rollback: true }).catch(() => {});
      throw err;
    }
  }

  async createAuthUser(input: {
    userId: string;
    email: string;
    password: string;
    name: string;
    labels: string[];
  }): Promise<void> {
    await this.users.create({
      userId: input.userId,
      email: input.email,
      password: input.password,
      name: input.name,
    });
    if (input.labels.length > 0) {
      try {
        await this.users.updateLabels({ userId: input.userId, labels: input.labels });
      } catch (err) {
        await this.deleteAuthUser(input.userId);
        throw err;
      }
    }
  }

  async deleteAuthUser(userId: string): Promise<void> {
    try {
      await this.users.delete({ userId });
    } catch (err) {
      if (!isNotFound(err)) throw err;
    }
  }

  async deleteAllUserSessions(userId: string): Promise<void> {
    await this.users.deleteSessions({ userId });
  }

  async revokeMcpOAuthConsents(userJwt: string): Promise<number> {
    const client = new Client()
      .setEndpoint(this.endpoint)
      .setProject(this.projectId)
      .setJWT(userJwt);
    const account = new Account(client);
    const list = await account.listConsents();
    let revoked = 0;
    for (const consent of list.consents ?? []) {
      const resources = Array.isArray(consent.resources) ? consent.resources : [];
      const isMcp = resources.some(
        (resource) =>
          typeof resource === "string" && resource.replace(/\/+$/, "").endsWith("/mcp")
      );
      if (!isMcp) continue;
      try {
        await account.deleteConsent({ consentId: consent.$id });
        revoked += 1;
      } catch (err) {
        if (!isNotFound(err)) throw err;
      }
    }
    return revoked;
  }

  async createInviteCode(record: InviteCodeRecord): Promise<void> {
    await this.tablesDb.createRow({
      databaseId: this.dbId,
      tableId: TABLES.inviteCodes,
      rowId: safeRowId(record.codeHash),
      data: { ...record },
    });
  }

  async listInviteCodes(schoolId?: string): Promise<InviteCodeRecord[]> {
    const queries = [Query.limit(100), Query.orderDesc("createdAt")];
    if (schoolId) queries.push(Query.equal("schoolId", schoolId));
    const res = await this.tablesDb.listRows({
      databaseId: this.dbId,
      tableId: TABLES.inviteCodes,
      queries,
    });
    return res.rows.map((r) => ({
      codeHash: String(r.codeHash),
      codePreview: String(r.codePreview),
      schoolId: String(r.schoolId),
      maxUses: Number(r.maxUses),
      usedCount: Number(r.usedCount),
      expiresAt: String(r.expiresAt),
      revoked: Boolean(r.revoked),
      note: String(r.note ?? ""),
      createdBy: String(r.createdBy),
      createdAt: String(r.createdAt),
    }));
  }

  async revokeInviteCode(codeHash: string): Promise<boolean> {
    try {
      await this.tablesDb.updateRow({
        databaseId: this.dbId,
        tableId: TABLES.inviteCodes,
        rowId: safeRowId(codeHash),
        data: { revoked: true },
      });
      return true;
    } catch (err) {
      if (isNotFound(err)) return false;
      throw err;
    }
  }

  async redeemInviteCodeAtomically(
    codeHash: string,
    nowIso: string
  ): Promise<InviteRedemption> {
    const rowId = safeRowId(codeHash);
    let row: Record<string, unknown>;
    try {
      row = (await this.tablesDb.getRow({
        databaseId: this.dbId,
        tableId: TABLES.inviteCodes,
        rowId,
      })) as unknown as Record<string, unknown>;
    } catch (err) {
      if (isNotFound(err)) return { ok: false, reason: "邀请码不存在或输入有误", missing: true };
      throw err;
    }

    if (row.codeHash !== codeHash) return { ok: false, reason: "邀请码不匹配" };
    if (Boolean(row.revoked)) return { ok: false, reason: "该邀请码已被管理员撤销" };
    if (Date.parse(String(row.expiresAt)) <= Date.parse(nowIso)) {
      return { ok: false, reason: "该邀请码已过期" };
    }
    const maxUses = Number(row.maxUses);
    if (Number(row.usedCount) >= maxUses) {
      return { ok: false, reason: "该邀请码名额已用完" };
    }

    // 数据库侧原子递增并校验 maxUses 上限，并发争夺最后一个名额时仅允许成功一次
    try {
      const updated = (await this.tablesDb.incrementRowColumn({
        databaseId: this.dbId,
        tableId: TABLES.inviteCodes,
        rowId,
        column: "usedCount",
        value: 1,
        max: maxUses,
      })) as unknown as Record<string, unknown>;
      return {
        ok: true,
        invite: {
          codeHash: String(updated.codeHash),
          codePreview: String(updated.codePreview),
          schoolId: String(updated.schoolId),
          maxUses: Number(updated.maxUses),
          usedCount: Number(updated.usedCount),
          expiresAt: String(updated.expiresAt),
          revoked: Boolean(updated.revoked),
          note: String(updated.note ?? ""),
          createdBy: String(updated.createdBy),
          createdAt: String(updated.createdAt),
        },
      };
    } catch (err) {
      if (isLimitReached(err)) {
        return { ok: false, reason: "该邀请码名额已用完" };
      }
      throw err;
    }
  }

  async releaseInviteUse(codeHash: string): Promise<void> {
    await this.tablesDb.decrementRowColumn({
      databaseId: this.dbId,
      tableId: TABLES.inviteCodes,
      rowId: safeRowId(codeHash),
      column: "usedCount",
      value: 1,
      min: 0,
    });
  }

  async createUserProfile(profile: UserProfileRecord): Promise<void> {
    await this.tablesDb.createRow({
      databaseId: this.dbId,
      tableId: TABLES.userProfiles,
      rowId: safeRowId(profile.userId),
      data: {
        ...profile,
        email: profile.email.toLowerCase(),
      },
      permissions: [Permission.read(Role.user(profile.userId))],
    });
  }

  async getUserProfile(userId: string): Promise<UserProfileRecord | null> {
    try {
      const r = (await this.tablesDb.getRow({
        databaseId: this.dbId,
        tableId: TABLES.userProfiles,
        rowId: safeRowId(userId),
      })) as unknown as Record<string, unknown>;
      return this.mapProfile(r);
    } catch (err) {
      if (isNotFound(err)) return null;
      throw err;
    }
  }

  async getUserProfileByEmail(email: string): Promise<UserProfileRecord | null> {
    const res = await this.tablesDb.listRows({
      databaseId: this.dbId,
      tableId: TABLES.userProfiles,
      queries: [Query.equal("email", email.toLowerCase()), Query.limit(1)],
    });
    const first = res.rows[0] as unknown as Record<string, unknown> | undefined;
    return first ? this.mapProfile(first) : null;
  }

  async updateUserProfile(userId: string, patch: Partial<UserProfileRecord>): Promise<void> {
    await this.tablesDb.updateRow({
      databaseId: this.dbId,
      tableId: TABLES.userProfiles,
      rowId: safeRowId(userId),
      data: { ...patch },
    });
  }

  async deleteUserProfile(userId: string): Promise<void> {
    try {
      await this.tablesDb.deleteRow({
        databaseId: this.dbId,
        tableId: TABLES.userProfiles,
        rowId: safeRowId(userId),
      });
    } catch (err) {
      if (!isNotFound(err)) throw err;
    }
  }

  async listDeletingUserProfiles(limit = 50): Promise<UserProfileRecord[]> {
    const res = await this.tablesDb.listRows({
      databaseId: this.dbId,
      tableId: TABLES.userProfiles,
      queries: [Query.equal("status", "deleting"), Query.limit(Math.min(limit, 100))],
    });
    return res.rows.map((r) => this.mapProfile(r as unknown as Record<string, unknown>));
  }

  private mapProfile(r: Record<string, unknown>): UserProfileRecord {
    return {
      userId: String(r.userId),
      email: String(r.email),
      displayName: String(r.displayName ?? ""),
      schoolId: String(r.schoolId),
      status: (r.status as UserProfileRecord["status"]) ?? "active",
      inviteCodeHash: String(r.inviteCodeHash ?? ""),
      tier: (r.tier as UserProfileRecord["tier"]) ?? "pilot",
      customFullDaily: r.customFullDaily == null ? null : Number(r.customFullDaily),
      customProgressDaily: r.customProgressDaily == null ? null : Number(r.customProgressDaily),
      customMcpDaily: r.customMcpDaily == null ? null : Number(r.customMcpDaily),
      createdAt: String(r.createdAt ?? ""),
    };
  }

  async getActivePolicy(): Promise<QuotaPolicyRecord> {
    try {
      const r = (await this.tablesDb.getRow({
        databaseId: this.dbId,
        tableId: TABLES.quotaPolicies,
        rowId: "active",
      })) as unknown as Record<string, unknown>;
      return this.mapPolicy(r);
    } catch (err) {
      if (isNotFound(err)) return defaultQuotaPolicy();
      throw err;
    }
  }

  async savePolicy(policy: QuotaPolicyRecord): Promise<void> {
    await this.tablesDb.upsertRow({
      databaseId: this.dbId,
      tableId: TABLES.quotaPolicies,
      rowId: "active",
      data: { ...policy, policyId: "active" },
    });
    // 同时保存一份历史版本快照便于回滚
    await this.tablesDb.upsertRow({
      databaseId: this.dbId,
      tableId: TABLES.quotaPolicies,
      rowId: safeRowId(`v_${policy.version}`),
      data: { ...policy, policyId: `v_${policy.version}` },
    });
  }

  async listPolicyHistory(): Promise<QuotaPolicyRecord[]> {
    const res = await this.tablesDb.listRows({
      databaseId: this.dbId,
      tableId: TABLES.quotaPolicies,
      queries: [Query.limit(50), Query.orderDesc("version")],
    });
    return res.rows.map((r) => this.mapPolicy(r as unknown as Record<string, unknown>));
  }

  private mapPolicy(r: Record<string, unknown>): QuotaPolicyRecord {
    return {
      policyId: String(r.policyId ?? "active"),
      version: Number(r.version ?? 1),
      writePaused: Boolean(r.writePaused),
      normalFullDaily: Number(r.normalFullDaily ?? 1),
      normalProgressDaily: Number(r.normalProgressDaily ?? 3),
      normalMcpDaily: Number(r.normalMcpDaily ?? 60),
      adminBypassPersonalQuota: Boolean(r.adminBypassPersonalQuota ?? true),
      adminFollowGlobalBudget: Boolean(r.adminFollowGlobalBudget ?? true),
      backupRetentionCount: Number(r.backupRetentionCount ?? 2),
      maxChunkBytes: Number(r.maxChunkBytes ?? 2 * 1024 * 1024),
      budgetRatio: Number(r.budgetRatio ?? 0.8),
      updatedBy: String(r.updatedBy ?? "system"),
      updatedAt: String(r.updatedAt ?? ""),
    };
  }

  async incrementGlobalUsageShard(
    userId: string,
    period: string,
    delta: Partial<Omit<GlobalUsageShard, "shardKey" | "period" | "shardIndex">>
  ): Promise<void> {
    const shardIndex = shardIndexForUser(userId);
    const rowId = safeRowId(`${period}_s${shardIndex}`);
    // 确保分片行存在
    try {
      await this.tablesDb.createRow({
        databaseId: this.dbId,
        tableId: TABLES.globalUsageShards,
        rowId,
        data: {
          shardKey: `${period}:${shardIndex}`,
          period,
          shardIndex,
          dbReads: 0,
          dbWrites: 0,
          storageBytes: 0,
          bandwidthBytes: 0,
          functionExecutions: 0,
          functionGbHours: 0,
        },
      });
    } catch (err) {
      if (!isAlreadyExists(err)) throw err;
    }

    const ops: Array<Promise<unknown>> = [];
    if (delta.dbReads) {
      ops.push(
        this.tablesDb.incrementRowColumn({
          databaseId: this.dbId,
          tableId: TABLES.globalUsageShards,
          rowId,
          column: "dbReads",
          value: delta.dbReads,
        })
      );
    }
    if (delta.dbWrites) {
      ops.push(
        this.tablesDb.incrementRowColumn({
          databaseId: this.dbId,
          tableId: TABLES.globalUsageShards,
          rowId,
          column: "dbWrites",
          value: delta.dbWrites,
        })
      );
    }
    if (delta.storageBytes) {
      if (delta.storageBytes > 0) {
        ops.push(
          this.tablesDb.incrementRowColumn({
            databaseId: this.dbId,
            tableId: TABLES.globalUsageShards,
            rowId,
            column: "storageBytes",
            value: delta.storageBytes,
          })
        );
      } else {
        ops.push(
          this.tablesDb.decrementRowColumn({
            databaseId: this.dbId,
            tableId: TABLES.globalUsageShards,
            rowId,
            column: "storageBytes",
            value: Math.abs(delta.storageBytes),
          })
        );
      }
    }
    if (delta.bandwidthBytes) {
      ops.push(
        this.tablesDb.incrementRowColumn({
          databaseId: this.dbId,
          tableId: TABLES.globalUsageShards,
          rowId,
          column: "bandwidthBytes",
          value: delta.bandwidthBytes,
        })
      );
    }
    if (delta.functionExecutions) {
      ops.push(
        this.tablesDb.incrementRowColumn({
          databaseId: this.dbId,
          tableId: TABLES.globalUsageShards,
          rowId,
          column: "functionExecutions",
          value: delta.functionExecutions,
        })
      );
    }
    if (delta.functionGbHours) {
      ops.push(
        this.tablesDb.incrementRowColumn({
          databaseId: this.dbId,
          tableId: TABLES.globalUsageShards,
          rowId,
          column: "functionGbHours",
          value: delta.functionGbHours,
        })
      );
    }
    await Promise.all(ops);
  }

  async getAggregatedGlobalUsage(period: string, budgetRatio: number): Promise<AggregatedGlobalUsage> {
    const res = await this.tablesDb.listRows({
      databaseId: this.dbId,
      tableId: TABLES.globalUsageShards,
      queries: [Query.limit(5000)],
    });
    const shards: GlobalUsageShard[] = res.rows.map((r) => ({
      shardKey: String(r.shardKey),
      period: String(r.period),
      shardIndex: Number(r.shardIndex),
      dbReads: Number(r.dbReads ?? 0),
      dbWrites: Number(r.dbWrites ?? 0),
      storageBytes: Number(r.storageBytes ?? 0),
      bandwidthBytes: Number(r.bandwidthBytes ?? 0),
      functionExecutions: Number(r.functionExecutions ?? 0),
      functionGbHours: Number(r.functionGbHours ?? 0),
    }));
    return computeAggregatedGlobalUsage(period, shards, budgetRatio);
  }

  /** 仅查询当前账期最多 8 个分片行的月度带宽比例，避免匿名下载全表扫描历史账期。 */
  async getPeriodBandwidthRatio(period: string, budgetRatio: number): Promise<number> {
    const budget = Math.floor(APPWRITE_FREE_LIMITS.bandwidthBytesMonthly * budgetRatio);
    if (budget <= 0) return 1;
    const res = await this.tablesDb.listRows({
      databaseId: this.dbId,
      tableId: TABLES.globalUsageShards,
      queries: [Query.equal("period", period), Query.limit(16)],
    });
    let total = 0;
    for (const row of res.rows) {
      total += Number((row as unknown as Record<string, unknown>).bandwidthBytes ?? 0);
    }
    return total / budget;
  }

  private usageRowId(userId: string, dateKey: string): string {
    return safeRowId(`${userId.slice(0, 24)}_${dateKey.replace(/-/g, "")}`);
  }

  private async ensureDailyUsageRow(userId: string, dateKey: string): Promise<string> {
    const rowId = this.usageRowId(userId, dateKey);
    try {
      await this.tablesDb.createRow({
        databaseId: this.dbId,
        tableId: TABLES.userDailyUsage,
        rowId,
        data: {
          key: `${userId}:${dateKey}`,
          userId,
          date: dateKey,
          fullCount: 0,
          progressCount: 0,
          mcpCalls: 0,
        },
        permissions: [Permission.read(Role.user(userId))],
      });
    } catch (err) {
      if (!isAlreadyExists(err)) throw err;
    }
    return rowId;
  }

  async getUserDailyUsage(userId: string, dateKey: string): Promise<UserDailyUsageRecord> {
    try {
      const r = (await this.tablesDb.getRow({
        databaseId: this.dbId,
        tableId: TABLES.userDailyUsage,
        rowId: this.usageRowId(userId, dateKey),
      })) as unknown as Record<string, unknown>;
      return {
        key: String(r.key),
        userId: String(r.userId),
        date: String(r.date),
        fullCount: Number(r.fullCount ?? 0),
        progressCount: Number(r.progressCount ?? 0),
        mcpCalls: Number(r.mcpCalls ?? 0),
      };
    } catch (err) {
      if (isNotFound(err)) {
        return {
          key: `${userId}:${dateKey}`,
          userId,
          date: dateKey,
          fullCount: 0,
          progressCount: 0,
          mcpCalls: 0,
        };
      }
      throw err;
    }
  }

  async getSyncBatch(batchId: string, transactionId?: string): Promise<SyncBatchRecord | null> {
    try {
      const row = await this.tablesDb.getRow({
        databaseId: this.dbId,
        tableId: TABLES.syncBatches,
        rowId: batchRowId(batchId),
        transactionId,
      });
      return this.mapSyncBatch(row);
    } catch (err) {
      if (isNotFound(err)) return null;
      throw err;
    }
  }

  async reserveSyncBatchAtomically(input: ReserveQuotaInput): Promise<ReserveQuotaResult> {
    const rowId = batchRowId(input.batchId);
    // 只有尚未建立恢复点的账号可提交 full_backup。免额也要保存批次，便于安全重试。
    const usageRowId = input.kind === "full_backup"
      ? null
      : await this.ensureDailyUsageRow(input.userId, input.dateKey);
    const column = input.kind === "progress_events" ? "progressCount" : "fullCount";
    try {
      const result = await this.inTransaction(async (transactionId): Promise<ReserveQuotaResult> => {
        const existing = await this.getSyncBatch(input.batchId, transactionId);
        if (existing) {
          const duplicate = matchSyncBatch(existing, input);
          if (duplicate) return duplicate;
        }
        const batch = {
          databaseId: this.dbId,
          tableId: TABLES.syncBatches,
          rowId,
          transactionId,
          data: {
            batchId: input.batchId,
            userId: input.userId,
            schoolId: input.schoolId,
            kind: input.kind,
            contentSha256: input.contentSha256,
            status: "pending",
            stagingFileId: null,
            receiptJson: null,
            createdAt: new Date().toISOString(),
          },
        };
        if (existing) await this.tablesDb.updateRow(batch);
        else await this.tablesDb.createRow(batch);
        if (usageRowId) await this.tablesDb.incrementRowColumn({
          databaseId: this.dbId,
          tableId: TABLES.userDailyUsage,
          rowId: usageRowId,
          column,
          value: 1,
          max: input.limit ?? undefined,
          transactionId,
        });
        return { outcome: "reserved" };
      });
      if (result.outcome !== "reserved" || !usageRowId) return result;
      // 事务内 incrementRowColumn 的返回只含本次增量，不回传累加后的总数，提交后读回真实值。
      // 计数已在事务中预留，读数失败不能让已成功的批次卡在 pending。
      const usage = await this.getUserDailyUsage(input.userId, input.dateKey).catch(() => null);
      return { outcome: "reserved", usedAfter: usage?.[column] };
    } catch (err) {
      const existing = await this.getSyncBatch(input.batchId);
      if (existing) {
        const duplicate = matchSyncBatch(existing, input);
        if (duplicate) return duplicate;
      }
      if (usageRowId && input.limit !== null) {
        const usage = await this.getUserDailyUsage(input.userId, input.dateKey);
        if (usage[column] >= input.limit) return { outcome: "quota_exceeded" };
      }
      throw err;
    }
  }

  async commitSyncBatch(input: {
    batchId: string;
    userId: string;
    schoolId: string;
    head: SyncHeadRecord;
    receiptJson: string;
  }): Promise<void> {
    await this.inTransaction(async (transactionId) => {
      const pending = await this.getSyncBatch(input.batchId, transactionId);
      if (!pending || pending.batchId !== input.batchId || pending.status !== "pending" ||
          pending.userId !== input.userId || pending.schoolId !== input.schoolId) {
        throw new Error("INVALID_SYNC_BATCH");
      }
      const target = {
        databaseId: this.dbId,
        tableId: TABLES.syncHeads,
        rowId: safeRowId(input.userId),
        transactionId,
      };
      const data = {
        userId: input.head.userId,
        schoolId: input.head.schoolId,
        manifestFileId: input.head.manifestFileId,
        contentSha256: input.head.contentSha256,
        mcpSnapshotFileId: input.head.mcpSnapshotFileId,
        backupRefsJson: JSON.stringify(input.head.backupRefs),
        totalStorageBytes: input.head.totalStorageBytes,
        updatedAt: input.head.updatedAt,
      };
      // 用唯一首行或带版本上界的原子递增防止两个设备覆盖同一基线。
      if (input.head.headVersion === 1) {
        await this.tablesDb.createRow({
          ...target,
          data: { ...data, headVersion: 1 },
          permissions: [Permission.read(Role.user(input.userId))],
        });
      } else {
        await this.tablesDb.incrementRowColumn({
          ...target,
          column: "headVersion",
          value: 1,
          max: input.head.headVersion,
        });
        await this.tablesDb.updateRow({ ...target, data });
      }
      await this.tablesDb.updateRow({
        databaseId: this.dbId,
        tableId: TABLES.syncBatches,
        rowId: batchRowId(input.batchId),
        transactionId,
        data: { status: "committed", receiptJson: input.receiptJson },
      });
    });
  }

  async setSyncBatchStagingFile(
    batchId: string,
    userId: string,
    fileId: string
  ): Promise<void> {
    const batch = await this.getSyncBatch(batchId);
    if (!batch || batch.userId !== userId || batch.status !== "pending") {
      throw new Error("INVALID_SYNC_BATCH");
    }
    await this.tablesDb.updateRow({
      databaseId: this.dbId,
      tableId: TABLES.syncBatches,
      rowId: batchRowId(batchId),
      data: { stagingFileId: fileId },
    });
  }

  async listSyncBatchesForUser(
    userId: string,
    schoolId: string,
    progress?: { after: number; through: number }
  ): Promise<SyncBatchRecord[]> {
    const result: SyncBatchRecord[] = [];
    const versions = new Set<number>();
    const expected = progress ? progress.through - progress.after : 0;
    if (progress && expected <= 0) return [];
    for (let offset = 0; ;) {
      const pageSize = !offset && progress ? Math.min(100, expected) : 100;
      const res = await this.tablesDb.listRows({
        databaseId: this.dbId,
        tableId: TABLES.syncBatches,
        queries: [
          Query.equal("userId", userId),
          Query.equal("schoolId", schoolId),
          ...(progress ? [Query.equal("kind", "progress_events"), Query.equal("status", "committed")] : []),
          Query.orderDesc("createdAt"),
          Query.limit(pageSize),
          Query.offset(offset),
        ],
      });
      for (const row of res.rows) {
        const batch = this.mapSyncBatch(row as unknown as Record<string, unknown>);
        if (progress) {
          let version: number;
          try { version = JSON.parse(batch.receiptJson ?? "{}").headVersion; }
          catch { continue; }
          if (!Number.isSafeInteger(version) || version <= progress.after || version > progress.through) continue;
          versions.add(version);
        }
        result.push(batch);
      }
      if (res.rows.length < pageSize || (progress && versions.size === expected)) break;
      offset += res.rows.length;
    }
    return result;
  }

  async abortSyncBatchAndReleaseQuota(
    batchId: string,
    userId: string,
    kind: SyncBatchRecord["kind"],
    dateKey: string
  ): Promise<void> {
    await this.inTransaction(async (transactionId) => {
      const pending = await this.getSyncBatch(batchId, transactionId);
      if (!pending || pending.batchId !== batchId || pending.status !== "pending" ||
          pending.userId !== userId || pending.kind !== kind) return;
      await this.tablesDb.updateRow({
        databaseId: this.dbId,
        tableId: TABLES.syncBatches,
        rowId: batchRowId(batchId),
        transactionId,
        data: { status: "aborted" },
      });
      if (kind === "full_backup") return;
      await this.tablesDb.decrementRowColumn({
        databaseId: this.dbId,
        tableId: TABLES.userDailyUsage,
        rowId: this.usageRowId(userId, dateKey),
        column: kind === "record_delta" ? "fullCount" : "progressCount",
        value: 1,
        min: 0,
        transactionId,
      });
    });
  }

  async incrementMcpCallAtomically(
    userId: string,
    dateKey: string,
    limit: number | null
  ): Promise<{ allowed: boolean; count: number }> {
    const rowId = await this.ensureDailyUsageRow(userId, dateKey);
    try {
      const updated = (await this.tablesDb.incrementRowColumn({
        databaseId: this.dbId,
        tableId: TABLES.userDailyUsage,
        rowId,
        column: "mcpCalls",
        value: 1,
        max: limit ?? undefined,
      })) as unknown as Record<string, unknown>;
      return { allowed: true, count: Number(updated.mcpCalls ?? 1) };
    } catch (err) {
      if (isLimitReached(err)) {
        const cur = await this.getUserDailyUsage(userId, dateKey);
        return { allowed: false, count: cur.mcpCalls };
      }
      throw err;
    }
  }

  async getSyncHead(userId: string): Promise<SyncHeadRecord | null> {
    try {
      const r = (await this.tablesDb.getRow({
        databaseId: this.dbId,
        tableId: TABLES.syncHeads,
        rowId: safeRowId(userId),
      })) as unknown as Record<string, unknown>;
      const headVersion = Number(r.headVersion ?? 0);
      const backupRefs = JSON.parse(String(r.backupRefsJson ?? "[]")) as BackupRef[];
      if (!Number.isSafeInteger(headVersion) || headVersion < 0 || !Array.isArray(backupRefs) ||
          (headVersion === 0 && (Boolean(r.manifestFileId) || backupRefs.length > 0)) ||
          backupRefs.some(b => !b?.fileId || !b.contentSha256 || !Number.isSafeInteger(b.version))) {
        throw new Error("INVALID_BACKUP_MANIFEST");
      }
      return {
        userId: String(r.userId),
        schoolId: String(r.schoolId),
        headVersion,
        manifestFileId: r.manifestFileId ? String(r.manifestFileId) : null,
        contentSha256: r.contentSha256 ? String(r.contentSha256) : null,
        mcpSnapshotFileId: r.mcpSnapshotFileId ? String(r.mcpSnapshotFileId) : null,
        backupRefs,
        totalStorageBytes: Number(r.totalStorageBytes ?? 0),
        updatedAt: String(r.updatedAt ?? ""),
      };
    } catch (err) {
      if (isNotFound(err)) return null;
      throw err;
    }
  }

  async deleteSyncHead(userId: string): Promise<void> {
    try {
      await this.tablesDb.deleteRow({
        databaseId: this.dbId,
        tableId: TABLES.syncHeads,
        rowId: safeRowId(userId),
      });
    } catch (err) {
      if (!isNotFound(err)) throw err;
    }
  }

  async deleteUserSyncBatches(userId: string, schoolId: string): Promise<void> {
    for (;;) {
      const res = await this.tablesDb.listRows({
        databaseId: this.dbId,
        tableId: TABLES.syncBatches,
        queries: [
          Query.equal("userId", userId),
          Query.equal("schoolId", schoolId),
          Query.limit(100),
        ],
      });
      const deletable = res.rows.filter((row) => String(row.kind) !== "blob_cleanup");
      if (deletable.length === 0) break;
      for (const row of deletable) {
        try {
          await this.tablesDb.deleteRow({
            databaseId: this.dbId,
            tableId: TABLES.syncBatches,
            rowId: String(row.$id),
          });
        } catch (err) {
          if (!isNotFound(err)) throw err;
        }
      }
      if (res.rows.length < 100) break;
    }
  }

  async deleteUserDailyUsage(userId: string): Promise<void> {
    for (;;) {
      const res = await this.tablesDb.listRows({
        databaseId: this.dbId,
        tableId: TABLES.userDailyUsage,
        queries: [Query.equal("userId", userId), Query.limit(100)],
      });
      if (res.rows.length === 0) break;
      for (const row of res.rows) {
        try {
          await this.tablesDb.deleteRow({
            databaseId: this.dbId,
            tableId: TABLES.userDailyUsage,
            rowId: String(row.$id),
          });
        } catch (err) {
          if (!isNotFound(err)) throw err;
        }
      }
      if (res.rows.length < 100) break;
    }
  }

  async putPrivateBlob(fileId: string, bytes: Uint8Array, ownerUserId: string): Promise<void> {
    // 只兼容旧文件的截断读取。新文件不可截断，也不能在写入失败时损坏已有恢复点。
    if (safeRowId(fileId) !== fileId) throw new Error("INVALID_BLOB_ID");
    const extension = bytes[0] === 0x1f && bytes[1] === 0x8b ? "gz" : "json";
    try {
      await this.storage.createFile({
        bucketId: this.bucketId,
        fileId,
        file: InputFile.fromBuffer(Buffer.from(bytes), `${fileId}.${extension}`),
        permissions: ownerUserId === "official" ? [] : [Permission.read(Role.user(ownerUserId))],
      });
    } catch (err) {
      if (!isAlreadyExists(err)) throw err;
      const existing = await this.getPrivateBlob(fileId);
      if (existing?.ownerUserId !== ownerUserId || !Buffer.from(bytes).equals(existing.bytes)) throw err;
    }
  }

  async privateBlobSize(fileId: string): Promise<number> {
    try {
      const file = await this.storage.getFile({ bucketId: this.bucketId, fileId: safeRowId(fileId) });
      return file.sizeOriginal;
    } catch (err) {
      if (isNotFound(err)) return 0;
      throw err;
    }
  }

  async getPrivateBlob(fileId: string): Promise<{ bytes: Uint8Array; ownerUserId: string } | null> {
    const safeId = safeRowId(fileId);
    try {
      const meta = await this.storage.getFile({ bucketId: this.bucketId, fileId: safeId });
      const buf = await this.downloadPrivateBlobBytes(safeId);
      if (!buf) return null;
      const ownerPerm = (meta.$permissions ?? []).find((p) => p.includes('user:'));
      const match = ownerPerm?.match(/user:([^")]+)/);
      return {
        bytes: buf,
        ownerUserId: match ? match[1] : "official",
      };
    } catch (err) {
      if (isNotFound(err)) return null;
      throw err;
    }
  }

  /**
   * node-appwrite 的 getFileDownload 在响应为 application/json 时会走 JSON 解析分支而不是返回
   * ArrayBuffer，`.json` 的 MCP 摘要因此会被读成空字节。这里直接走 REST 下载拿到原始字节。
   */
  private async downloadPrivateBlobBytes(fileId: string): Promise<Uint8Array | null> {
    const res = await fetch(
      `${this.endpoint}/storage/buckets/${encodeURIComponent(this.bucketId)}/files/${encodeURIComponent(fileId)}/download`,
      {
        headers: {
          "X-Appwrite-Project": this.projectId,
          "X-Appwrite-Key": this.apiKey,
        },
      }
    );
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`STORAGE_DOWNLOAD_FAILED_${res.status}`);
    return new Uint8Array(await res.arrayBuffer());
  }

  async listPrivateBlobIdsForUser(userId: string): Promise<string[]> {
    const out: string[] = [];
    const ownerPerm = Permission.read(Role.user(userId));
    for (let offset = 0; ; ) {
      const res = await this.storage.listFiles({
        bucketId: this.bucketId,
        queries: [Query.limit(100), Query.offset(offset)],
      });
      for (const file of res.files) {
        const perms = Array.isArray(file.$permissions) ? file.$permissions : [];
        if (perms.includes(ownerPerm) || perms.some((p) => p.includes(`user:${userId}`))) {
          out.push(file.$id);
        }
      }
      if (res.files.length < 100) break;
      offset += res.files.length;
    }
    return out;
  }

  async deletePrivateBlob(fileId: string): Promise<void> {
    try {
      await this.storage.deleteFile({ bucketId: this.bucketId, fileId: safeRowId(fileId) });
    } catch (err) {
      if (!isNotFound(err)) throw err;
    }
  }

  async listOrphanPendingBatches(olderThanIso: string): Promise<SyncBatchRecord[]> {
    const res = await this.tablesDb.listRows({
      databaseId: this.dbId,
      tableId: TABLES.syncBatches,
      queries: [
        Query.equal("status", "pending"),
        Query.lessThan("createdAt", olderThanIso),
        Query.limit(50),
      ],
    });
    return res.rows
      .map((r) => this.mapSyncBatch(r as unknown as Record<string, unknown>))
      .filter((b) => b.kind !== "blob_cleanup");
  }

  async enqueueBlobCleanup(input: {
    fileId: string;
    userId: string;
    schoolId: string;
    nowIso: string;
  }): Promise<void> {
    const digest = sha256Hex(input.fileId);
    const batchId = `cln_${digest.slice(0, 28)}`;
    await this.tablesDb.upsertRow({
      databaseId: this.dbId,
      tableId: TABLES.syncBatches,
      rowId: batchRowId(batchId),
      data: {
        batchId,
        userId: input.userId,
        schoolId: input.schoolId,
        kind: "blob_cleanup",
        contentSha256: digest,
        status: "pending",
        stagingFileId: input.fileId,
        receiptJson: null,
        createdAt: input.nowIso,
      },
    });
  }

  async listPendingBlobCleanups(limit = 50): Promise<SyncBatchRecord[]> {
    const res = await this.tablesDb.listRows({
      databaseId: this.dbId,
      tableId: TABLES.syncBatches,
      queries: [
        Query.equal("status", "pending"),
        Query.equal("kind", "blob_cleanup"),
        Query.orderAsc("createdAt"),
        Query.limit(Math.min(limit, 100)),
      ],
    });
    return res.rows.map((r) => this.mapSyncBatch(r as unknown as Record<string, unknown>));
  }

  async completeBlobCleanup(batchId: string): Promise<void> {
    try {
      await this.tablesDb.deleteRow({
        databaseId: this.dbId,
        tableId: TABLES.syncBatches,
        rowId: batchRowId(batchId),
      });
    } catch (err) {
      if (!isNotFound(err)) throw err;
    }
  }

  private mapSyncBatch(r: Record<string, unknown>): SyncBatchRecord {
    return {
      batchId: String(r.batchId),
      userId: String(r.userId),
      schoolId: String(r.schoolId),
      kind: r.kind as SyncBatchRecord["kind"],
      contentSha256: String(r.contentSha256),
      status: r.status as SyncBatchRecord["status"],
      stagingFileId: r.stagingFileId ? String(r.stagingFileId) : null,
      receiptJson: r.receiptJson ? String(r.receiptJson) : null,
      createdAt: String(r.createdAt),
    };
  }

  async getMcpGrant(userId: string): Promise<McpGrantRecord | null> {
    try {
      const r = (await this.tablesDb.getRow({
        databaseId: this.dbId,
        tableId: TABLES.mcpGrants,
        rowId: safeRowId(userId),
      })) as unknown as Record<string, unknown>;
      return {
        userId: String(r.userId),
        schoolId: String(r.schoolId),
        revokedBefore: String(r.revokedBefore),
        allowStudy: Boolean(r.allowStudy),
        allowSchedule: Boolean(r.allowSchedule),
        allowExams: Boolean(r.allowExams),
        allowTasks: Boolean(r.allowTasks),
        allowCountdowns: Boolean(r.allowCountdowns),
        updatedAt: String(r.updatedAt),
      };
    } catch (err) {
      if (isNotFound(err)) return null;
      throw err;
    }
  }

  async upsertMcpGrant(grant: McpGrantRecord): Promise<void> {
    await this.tablesDb.upsertRow({
      databaseId: this.dbId,
      tableId: TABLES.mcpGrants,
      rowId: safeRowId(grant.userId),
      data: { ...grant },
      permissions: [Permission.read(Role.user(grant.userId))],
    });
  }

  async deleteMcpGrant(userId: string): Promise<void> {
    try {
      await this.tablesDb.deleteRow({
        databaseId: this.dbId,
        tableId: TABLES.mcpGrants,
        rowId: safeRowId(userId),
      });
    } catch (err) {
      if (!isNotFound(err)) throw err;
    }
  }

  async listCatalog(
    schoolId: string,
    kind?: "official_bank",
    transactionId?: string
  ): Promise<CatalogItemRecord[]> {
    const queries = [Query.equal("schoolId", schoolId), Query.limit(100)];
    if (kind) queries.push(Query.equal("kind", kind));
    const rows: Record<string, unknown>[] = [];
    let cursor: string | undefined;
    do {
      const page = await this.tablesDb.listRows({
        databaseId: this.dbId,
        tableId: TABLES.officialCatalog,
        transactionId,
        queries: cursor ? [...queries, Query.cursorAfter(cursor)] : queries,
      });
      rows.push(...page.rows);
      cursor = page.rows.length === 100 ? page.rows[99].$id : undefined;
    } while (cursor);
    return rows.map((r) => ({
      itemId: String(r.itemId),
      schoolId: String(r.schoolId),
      kind: r.kind as CatalogItemRecord["kind"],
      version: Number(r.version ?? 1),
      title: String(r.title),
      summary: String(r.summary ?? ""),
      active: Boolean(r.active),
      startsAt: r.startsAt ? String(r.startsAt) : null,
      endsAt: r.endsAt ? String(r.endsAt) : null,
      fileId: r.fileId ? String(r.fileId) : null,
      contentSha256: r.contentSha256 ? String(r.contentSha256) : null,
      questionCount: r.questionCount == null ? null : Number(r.questionCount),
      byteLength: r.byteLength == null ? null : Number(r.byteLength),
      externalUrl: r.externalUrl ? String(r.externalUrl) : null,
      updatedBy: String(r.updatedBy ?? ""),
      updatedAt: String(r.updatedAt ?? ""),
    }));
  }

  async upsertCatalogItem(item: CatalogItemRecord, transactionId?: string): Promise<void> {
    const data: Record<string, unknown> = {
      itemId: item.itemId,
      schoolId: item.schoolId,
      kind: item.kind,
      version: item.version,
      title: item.title,
      summary: item.summary,
      active: item.active,
      startsAt: item.startsAt ?? null,
      endsAt: item.endsAt ?? null,
      fileId: item.fileId ?? null,
      contentSha256: item.contentSha256 ?? null,
      updatedBy: item.updatedBy,
      updatedAt: item.updatedAt,
    };
    if (item.questionCount !== undefined) data.questionCount = item.questionCount;
    if (item.byteLength !== undefined) data.byteLength = item.byteLength;
    if (item.externalUrl !== undefined) data.externalUrl = item.externalUrl;
    await this.tablesDb.upsertRow({
      databaseId: this.dbId,
      tableId: TABLES.officialCatalog,
      rowId: safeRowId(item.itemId),
      transactionId,
      data,
      // 官方题库由 Core API 按学校、发布时间及启用状态返回。
      permissions: [],
    });
  }

  async getCatalogItem(itemId: string): Promise<CatalogItemRecord | null> {
    try {
      const r = (await this.tablesDb.getRow({
        databaseId: this.dbId,
        tableId: TABLES.officialCatalog,
        rowId: safeRowId(itemId),
      })) as unknown as Record<string, unknown>;
      return {
        itemId: String(r.itemId),
        schoolId: String(r.schoolId),
        kind: r.kind as CatalogItemRecord["kind"],
        version: Number(r.version ?? 1),
        title: String(r.title),
        summary: String(r.summary ?? ""),
        active: Boolean(r.active),
        startsAt: r.startsAt ? String(r.startsAt) : null,
        endsAt: r.endsAt ? String(r.endsAt) : null,
        fileId: r.fileId ? String(r.fileId) : null,
        contentSha256: r.contentSha256 ? String(r.contentSha256) : null,
        questionCount: r.questionCount == null ? null : Number(r.questionCount),
        byteLength: r.byteLength == null ? null : Number(r.byteLength),
        externalUrl: r.externalUrl ? String(r.externalUrl) : null,
        updatedBy: String(r.updatedBy ?? ""),
        updatedAt: String(r.updatedAt ?? ""),
      };
    } catch (err) {
      if (isNotFound(err)) return null;
      throw err;
    }
  }

  async deleteCatalogItem(itemId: string): Promise<boolean> {
    try {
      await this.tablesDb.deleteRow({
        databaseId: this.dbId,
        tableId: TABLES.officialCatalog,
        rowId: safeRowId(itemId),
      });
      return true;
    } catch (err) {
      if (isNotFound(err)) return false;
      throw err;
    }
  }

  private officialBankFeedRowId(schoolId: string): string {
    return `obfeed_${sha256Hex(schoolId).slice(0, 24)}`;
  }

  async getOfficialBankFeed(schoolId: string, transactionId?: string): Promise<OfficialBankFeedDoc | null> {
    try {
      const row = (await this.tablesDb.getRow({
        databaseId: this.dbId,
        tableId: TABLES.officialBankFeeds,
        rowId: this.officialBankFeedRowId(schoolId),
        transactionId,
      })) as unknown as Record<string, unknown>;
      const rawJson = typeof row.entriesJson === "string" ? row.entriesJson : "[]";
      const parsed = JSON.parse(rawJson);
      const entries: OfficialBankFeedEntry[] = Array.isArray(parsed)
        ? (parsed as OfficialBankFeedEntry[])
        : [];
      return {
        schoolId: String(row.schoolId ?? schoolId),
        revision: Number(row.revision ?? 0),
        entries,
        updatedAt: String(row.updatedAt ?? ""),
      };
    } catch (err) {
      if (isNotFound(err)) return null;
      throw err;
    }
  }

  private officialBankFeedRow(doc: OfficialBankFeedDoc) {
    return {
      databaseId: this.dbId,
      tableId: TABLES.officialBankFeeds,
      rowId: this.officialBankFeedRowId(doc.schoolId),
      data: {
        schoolId: doc.schoolId,
        revision: doc.revision,
        entriesJson: JSON.stringify(doc.entries),
        updatedAt: doc.updatedAt,
      },
      permissions: [],
    };
  }

  async createOfficialBankFeed(doc: OfficialBankFeedDoc): Promise<void> {
    await this.tablesDb.createRow(this.officialBankFeedRow(doc));
  }

  async commitOfficialBankChange(
    previous: CatalogItemRecord | null,
    item: CatalogItemRecord,
    audit: AdminAuditLogRecord
  ): Promise<void> {
    await this.inTransaction(async (transactionId) => {
      const existing = await this.getOfficialBankFeed(item.schoolId, transactionId);
      const catalog = await this.listCatalog(item.schoolId, "official_bank", transactionId);
      const feed = nextOfficialBankFeed(previous, item, catalog, existing);
      await this.upsertCatalogItem(item, transactionId);
      await this.tablesDb.upsertRow({ ...this.officialBankFeedRow(feed), transactionId });
      await this.appendAuditLog(audit, transactionId);
    });
  }

  async appendAuditLog(entry: AdminAuditLogRecord, transactionId?: string): Promise<void> {
    await this.tablesDb.createRow({
      databaseId: this.dbId,
      tableId: TABLES.adminAuditLogs,
      transactionId,
      rowId: safeRowId(entry.logId),
      data: { ...entry },
    });
  }

  async listAuditLogs(limit = 50): Promise<AdminAuditLogRecord[]> {
    const res = await this.tablesDb.listRows({
      databaseId: this.dbId,
      tableId: TABLES.adminAuditLogs,
      queries: [Query.orderDesc("createdAt"), Query.limit(Math.min(limit, 100))],
    });
    return res.rows.map((r) => ({
      logId: String(r.logId),
      operatorId: String(r.operatorId),
      action: String(r.action),
      target: String(r.target),
      beforeJson: r.beforeJson ? String(r.beforeJson) : null,
      afterJson: r.afterJson ? String(r.afterJson) : null,
      createdAt: String(r.createdAt),
    }));
  }

  async cleanupOperationalRecords(input: {
    batchBeforeIso: string;
    usageBeforeDate: string;
    auditBeforeIso: string;
    limit?: number;
  }): Promise<OperationalCleanupResult> {
    const limit = Math.max(1, Math.min(input.limit ?? 500, 1000));
    let batches = 0;
    let userDailyUsage = 0;
    let auditLogs = 0;

    const batchRows = await this.tablesDb.listRows({
      databaseId: this.dbId,
      tableId: TABLES.syncBatches,
      queries: [
        Query.lessThan("createdAt", input.batchBeforeIso),
        Query.orderAsc("createdAt"),
        Query.limit(limit),
      ],
    });
    for (const row of batchRows.rows) {
      if (String(row.status) === "pending" ||
          (row.status === "committed" && row.kind === "progress_events")) continue;
      try {
        await this.tablesDb.deleteRow({
          databaseId: this.dbId,
          tableId: TABLES.syncBatches,
          rowId: String(row.$id),
        });
        batches += 1;
      } catch (err) {
        if (!isNotFound(err)) {
          // 清理失败不阻断主流程，下一次维护继续重试。
        }
      }
    }

    const usageRows = await this.tablesDb.listRows({
      databaseId: this.dbId,
      tableId: TABLES.userDailyUsage,
      queries: [
        Query.lessThan("date", input.usageBeforeDate),
        Query.orderAsc("date"),
        Query.limit(limit),
      ],
    });
    for (const row of usageRows.rows) {
      try {
        await this.tablesDb.deleteRow({
          databaseId: this.dbId,
          tableId: TABLES.userDailyUsage,
          rowId: String(row.$id),
        });
        userDailyUsage += 1;
      } catch (err) {
        if (!isNotFound(err)) {
          // 同上，留待下一次小时维护重试。
        }
      }
    }

    const auditRows = await this.tablesDb.listRows({
      databaseId: this.dbId,
      tableId: TABLES.adminAuditLogs,
      queries: [
        Query.lessThan("createdAt", input.auditBeforeIso),
        Query.orderAsc("createdAt"),
        Query.limit(limit),
      ],
    });
    for (const row of auditRows.rows) {
      try {
        await this.tablesDb.deleteRow({
          databaseId: this.dbId,
          tableId: TABLES.adminAuditLogs,
          rowId: String(row.$id),
        });
        auditLogs += 1;
      } catch (err) {
        if (!isNotFound(err)) {
          // 清理失败不阻断主流程。
        }
      }
    }

    return { batches, userDailyUsage, auditLogs };
  }
}
