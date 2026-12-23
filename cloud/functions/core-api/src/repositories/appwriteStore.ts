import {
  Client,
  Permission,
  Query,
  Role,
  Storage,
  TablesDB,
  Users,
} from "node-appwrite";
import { InputFile } from "node-appwrite/file";
import {
  BUCKET_ID,
  DATABASE_ID,
  GLOBAL_USAGE_SHARD_COUNT,
  TABLES,
  shardIndexForUser,
} from "../../../../shared/constants.ts";
import {
  computeAggregatedGlobalUsage,
  defaultQuotaPolicy,
  type AdminAuditLogRecord,
  type AggregatedGlobalUsage,
  type BackupRef,
  type CatalogItemRecord,
  type CloudStore,
  type GlobalUsageShard,
  type InviteCodeRecord,
  type McpGrantRecord,
  type QuotaPolicyRecord,
  type ReserveQuotaInput,
  type ReserveQuotaResult,
  type SyncBatchRecord,
  type SyncHeadRecord,
  type UserDailyUsageRecord,
  type UserProfileRecord,
} from "./store.ts";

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
      await this.users.updateLabels({
        userId: input.userId,
        labels: input.labels,
      });
    }
  }

  async updateAuthPassword(userId: string, newPassword: string): Promise<void> {
    await this.users.updatePassword({ userId, password: newPassword });
  }

  async deleteAllUserSessions(userId: string): Promise<void> {
    await this.users.deleteSessions({ userId });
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
  ): Promise<{ ok: true; invite: InviteCodeRecord } | { ok: false; reason: string }> {
    const rowId = safeRowId(codeHash);
    let row: Record<string, unknown>;
    try {
      row = (await this.tablesDb.getRow({
        databaseId: this.dbId,
        tableId: TABLES.inviteCodes,
        rowId,
      })) as unknown as Record<string, unknown>;
    } catch (err) {
      if (isNotFound(err)) return { ok: false, reason: "邀请码不存在或输入有误" };
      throw err;
    }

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

  private mapProfile(r: Record<string, unknown>): UserProfileRecord {
    return {
      userId: String(r.userId),
      email: String(r.email),
      displayName: String(r.displayName ?? ""),
      schoolId: String(r.schoolId),
      status: (r.status as UserProfileRecord["status"]) ?? "active",
      inviteCodeHash: String(r.inviteCodeHash ?? ""),
      recoveryCodeHash: String(r.recoveryCodeHash ?? ""),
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
            min: 0,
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
      queries: [Query.equal("period", period), Query.limit(GLOBAL_USAGE_SHARD_COUNT)],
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

  async reserveSyncBatchAtomically(input: ReserveQuotaInput): Promise<ReserveQuotaResult> {
    const batchRowId = safeRowId(input.batchId);
    // 1. 先尝试插入唯一 batchId 行实现分布式幂等锁
    try {
      await this.tablesDb.createRow({
        databaseId: this.dbId,
        tableId: TABLES.syncBatches,
        rowId: batchRowId,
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
      });
    } catch (err) {
      if (!isAlreadyExists(err)) throw err;
      const existing = (await this.tablesDb.getRow({
        databaseId: this.dbId,
        tableId: TABLES.syncBatches,
        rowId: batchRowId,
      })) as unknown as Record<string, unknown>;
      if (existing.status === "committed") {
        return {
          outcome: "duplicate_committed",
          existingReceiptJson: existing.receiptJson ? String(existing.receiptJson) : null,
        };
      }
      if (existing.status === "pending") {
        return { outcome: "duplicate_pending" };
      }
      // aborted 批次允许重试：重置为 pending
      await this.tablesDb.updateRow({
        databaseId: this.dbId,
        tableId: TABLES.syncBatches,
        rowId: batchRowId,
        data: { status: "pending" },
      });
    }

    // 2. 数据库侧原子递增个人日额度（带 max 上限约束）
    const usageRowId = await this.ensureDailyUsageRow(input.userId, input.dateKey);
    const column = input.kind === "full_backup" ? "fullCount" : "progressCount";
    try {
      const updated = (await this.tablesDb.incrementRowColumn({
        databaseId: this.dbId,
        tableId: TABLES.userDailyUsage,
        rowId: usageRowId,
        column,
        value: 1,
        max: input.limit ?? undefined,
      })) as unknown as Record<string, unknown>;
      return {
        outcome: "reserved",
        usedAfter: Number(updated[column] ?? 1),
      };
    } catch (err) {
      if (isLimitReached(err)) {
        await this.tablesDb.updateRow({
          databaseId: this.dbId,
          tableId: TABLES.syncBatches,
          rowId: batchRowId,
          data: { status: "aborted" },
        });
        return { outcome: "quota_exceeded" };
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
    await this.tablesDb.upsertRow({
      databaseId: this.dbId,
      tableId: TABLES.syncHeads,
      rowId: safeRowId(input.userId),
      data: {
        userId: input.head.userId,
        schoolId: input.head.schoolId,
        headVersion: input.head.headVersion,
        manifestFileId: input.head.manifestFileId,
        contentSha256: input.head.contentSha256,
        mcpSnapshotFileId: input.head.mcpSnapshotFileId,
        backupRefsJson: JSON.stringify(input.head.backupRefs),
        totalStorageBytes: input.head.totalStorageBytes,
        updatedAt: input.head.updatedAt,
      },
      permissions: [Permission.read(Role.user(input.userId))],
    });
    await this.tablesDb.updateRow({
      databaseId: this.dbId,
      tableId: TABLES.syncBatches,
      rowId: safeRowId(input.batchId),
      data: {
        status: "committed",
        receiptJson: input.receiptJson,
      },
    });
  }

  async abortSyncBatchAndReleaseQuota(
    batchId: string,
    userId: string,
    kind: "full_backup" | "progress_events",
    dateKey: string
  ): Promise<void> {
    const batchRowId = safeRowId(batchId);
    const usageRowId = this.usageRowId(userId, dateKey);
    const column = kind === "full_backup" ? "fullCount" : "progressCount";
    await this.tablesDb.updateRow({
      databaseId: this.dbId,
      tableId: TABLES.syncBatches,
      rowId: batchRowId,
      data: { status: "aborted" },
    });
    await this.tablesDb.decrementRowColumn({
      databaseId: this.dbId,
      tableId: TABLES.userDailyUsage,
      rowId: usageRowId,
      column,
      value: 1,
      min: 0,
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
      let backupRefs: BackupRef[] = [];
      try {
        backupRefs = JSON.parse(String(r.backupRefsJson ?? "[]")) as BackupRef[];
      } catch {
        backupRefs = [];
      }
      return {
        userId: String(r.userId),
        schoolId: String(r.schoolId),
        headVersion: Number(r.headVersion ?? 0),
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

  async putPrivateBlob(fileId: string, bytes: Uint8Array, ownerUserId: string): Promise<void> {
    const safeId = safeRowId(fileId);
    const permissions =
      ownerUserId === "official"
        ? [Permission.read(Role.users())]
        : [Permission.read(Role.user(ownerUserId))];
    // 覆盖已有文件前先静默删除（内容寻址下几乎不发生碰撞）
    try {
      await this.storage.deleteFile({ bucketId: this.bucketId, fileId: safeId });
    } catch {
      // ignore if absent
    }
    await this.storage.createFile({
      bucketId: this.bucketId,
      fileId: safeId,
      file: InputFile.fromBuffer(Buffer.from(bytes), `${safeId}.bin`),
      permissions,
    });
  }

  async getPrivateBlob(fileId: string): Promise<{ bytes: Uint8Array; ownerUserId: string } | null> {
    const safeId = safeRowId(fileId);
    try {
      const meta = await this.storage.getFile({ bucketId: this.bucketId, fileId: safeId });
      const buf = await this.storage.getFileDownload({ bucketId: this.bucketId, fileId: safeId });
      const ownerPerm = (meta.$permissions ?? []).find((p) => p.includes('user:'));
      const match = ownerPerm?.match(/user:([^")]+)/);
      return {
        bytes: new Uint8Array(buf),
        ownerUserId: match ? match[1] : "official",
      };
    } catch (err) {
      if (isNotFound(err)) return null;
      throw err;
    }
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
    return res.rows.map((r) => ({
      batchId: String(r.batchId),
      userId: String(r.userId),
      schoolId: String(r.schoolId),
      kind: r.kind as SyncBatchRecord["kind"],
      contentSha256: String(r.contentSha256),
      status: r.status as SyncBatchRecord["status"],
      stagingFileId: r.stagingFileId ? String(r.stagingFileId) : null,
      receiptJson: r.receiptJson ? String(r.receiptJson) : null,
      createdAt: String(r.createdAt),
    }));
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

  async listCatalog(
    schoolId: string,
    kind?: "announcement" | "official_bank"
  ): Promise<CatalogItemRecord[]> {
    const queries = [Query.equal("schoolId", schoolId), Query.limit(100)];
    if (kind) queries.push(Query.equal("kind", kind));
    const res = await this.tablesDb.listRows({
      databaseId: this.dbId,
      tableId: TABLES.officialCatalog,
      queries,
    });
    return res.rows.map((r) => ({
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
      updatedBy: String(r.updatedBy ?? ""),
      updatedAt: String(r.updatedAt ?? ""),
    }));
  }

  async upsertCatalogItem(item: CatalogItemRecord): Promise<void> {
    await this.tablesDb.upsertRow({
      databaseId: this.dbId,
      tableId: TABLES.officialCatalog,
      rowId: safeRowId(item.itemId),
      data: { ...item },
      permissions: [Permission.read(Role.users())],
    });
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

  async appendAuditLog(entry: AdminAuditLogRecord): Promise<void> {
    await this.tablesDb.createRow({
      databaseId: this.dbId,
      tableId: TABLES.adminAuditLogs,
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
}
