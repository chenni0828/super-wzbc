import { randomUUID } from "node:crypto";
import { gunzipSync } from "node:zlib";
import { Hono } from "hono";
import {
  CreateInviteBatchSchema,
  PublishCatalogItemSchema,
  RegisterWithInviteSchema,
  SyncCommitRequestSchema,
  UpdateMcpGrantSchema,
  UpdateQuotaPolicySchema,
  apiErr,
  apiOk,
  findForbiddenUploadViolation,
} from "../../../shared/contracts.ts";
import {
  DEFAULT_USER_QUOTAS,
  MAX_SYNC_CHUNK_BYTES,
  beijingDateKey,
  billingCycleKey,
} from "../../../shared/constants.ts";
import {
  generateInviteCode,
  generateRecoveryCode,
  hashInviteCode,
  sha256Hex,
} from "../../../shared/crypto.ts";
import type {
  AuthenticatedActor,
  BackupRef,
  CloudStore,
  McpGrantRecord,
} from "./repositories/store.ts";

export interface CoreApiDeps {
  store: CloudStore;
  resolveActor: (req: Request) => Promise<AuthenticatedActor | null>;
  now?: () => Date;
}

function jsonStatus(c: { json: (body: unknown, status?: number) => Response }, body: unknown, status = 200) {
  return c.json(body, status as never);
}

/**
 * SuperWZBC v0.3.0 Function 1 (`core-api`) 路由与应用核心。
 * 职责：邀请码原子注册、个人双额度事务控制、分片全站预算、白名单隐私校验、备份轮换、MCP 即时撤权与精简管理后台。
 */
export function createCoreApiApp(deps: CoreApiDeps) {
  const app = new Hono();
  const getNow = () => (deps.now ? deps.now() : new Date());

  // 允许单域网页端（/app, /admin, /oauth/consent）与本地开发预览跨域调用 Core API
  app.use("*", async (c, next) => {
    const origin = c.req.header("origin") || "*";
    c.header("Access-Control-Allow-Origin", origin);
    c.header("Vary", "Origin");
    c.header(
      "Access-Control-Allow-Headers",
      "Content-Type, Authorization, X-Appwrite-User-JWT, X-Appwrite-Session"
    );
    c.header("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE, OPTIONS");
    if (c.req.method === "OPTIONS") {
      return c.body(null, 204);
    }
    await next();
  });

  app.get("/health", (c) =>
    jsonStatus(
      c,
      apiOk({
        service: "superwzbc-core-api",
        version: "0.3.0",
        timestamp: getNow().toISOString(),
      })
    )
  );

  // ==========================================================================
  // 1. 邀请码受控注册（零 SMTP 依赖，原子消耗名额并绑定 school_id）
  // ==========================================================================
  app.post("/auth/register", async (c) => {
    const raw = await c.req.json().catch(() => null);
    const parsed = RegisterWithInviteSchema.safeParse(raw);
    if (!parsed.success) {
      return jsonStatus(
        c,
        apiErr("VALIDATION_ERROR", `注册参数无效：${parsed.error.issues[0]?.message ?? "格式错误"}`),
        400
      );
    }

    const now = getNow();
    const nowIso = now.toISOString();
    const codeHash = hashInviteCode(parsed.data.inviteCode);
    const redeemed = await deps.store.redeemInviteCodeAtomically(codeHash, nowIso);
    if (!redeemed.ok) {
      return jsonStatus(c, apiErr("INVITE_INVALID", redeemed.reason), 403);
    }

    const userId = `u_${randomUUID().replace(/-/g, "").slice(0, 24)}`;
    const recoveryCode = generateRecoveryCode();
    const recoveryCodeHash = sha256Hex(`superwzbc:recovery:v3:${userId}:${recoveryCode}`);
    const displayName =
      parsed.data.displayName || parsed.data.email.split("@")[0]?.slice(0, 24) || "同学";

    try {
      await deps.store.createAuthUser({
        userId,
        email: parsed.data.email,
        password: parsed.data.password,
        name: displayName,
        labels: ["invited", `school_${redeemed.invite.schoolId}`],
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes("EMAIL_ALREADY_EXISTS") || msg.includes("already exists")) {
        return jsonStatus(c, apiErr("VALIDATION_ERROR", "该邮箱已注册，请直接登录"), 409);
      }
      return jsonStatus(c, apiErr("INTERNAL_ERROR", `创建云账号失败：${msg}`), 500);
    }

    await deps.store.createUserProfile({
      userId,
      email: parsed.data.email.toLowerCase(),
      displayName,
      schoolId: redeemed.invite.schoolId,
      status: "active",
      inviteCodeHash: codeHash,
      recoveryCodeHash,
      tier: "pilot",
      createdAt: nowIso,
    });

    await deps.store.upsertMcpGrant({
      userId,
      schoolId: redeemed.invite.schoolId,
      revokedBefore: nowIso,
      allowStudy: true,
      allowSchedule: false,
      allowExams: false,
      allowTasks: false,
      allowCountdowns: false,
      updatedAt: nowIso,
    });

    await deps.store.incrementGlobalUsageShard(userId, billingCycleKey(now), {
      dbReads: 2,
      dbWrites: 3,
      functionExecutions: 1,
    });

    return jsonStatus(
      c,
      apiOk(
        {
          userId,
          email: parsed.data.email.toLowerCase(),
          schoolId: redeemed.invite.schoolId,
          displayName,
          recoveryCode,
        },
        "注册成功，请妥善保存一次性恢复码"
      ),
      201
    );
  });

  // 无 SMTP 阶段使用一次性恢复码重置密码
  app.post("/auth/recover-password", async (c) => {
    const body = (await c.req.json().catch(() => null)) as {
      email?: string;
      recoveryCode?: string;
      newPassword?: string;
    } | null;
    if (
      !body?.email ||
      !body?.recoveryCode ||
      !body?.newPassword ||
      body.newPassword.length < 8
    ) {
      return jsonStatus(c, apiErr("VALIDATION_ERROR", "请填写邮箱、恢复码及至少 8 位新密码"), 400);
    }
    const profile = await deps.store.getUserProfileByEmail(body.email);
    if (!profile || profile.status !== "active") {
      return jsonStatus(c, apiErr("VALIDATION_ERROR", "账号不存在或恢复码无效"), 403);
    }
    const expected = sha256Hex(
      `superwzbc:recovery:v3:${profile.userId}:${body.recoveryCode.trim().toUpperCase()}`
    );
    if (expected !== profile.recoveryCodeHash) {
      return jsonStatus(c, apiErr("VALIDATION_ERROR", "恢复码不匹配"), 403);
    }
    const nextRecovery = generateRecoveryCode();
    const nextHash = sha256Hex(`superwzbc:recovery:v3:${profile.userId}:${nextRecovery}`);
    await deps.store.updateAuthPassword(profile.userId, body.newPassword);
    await deps.store.updateUserProfile(profile.userId, { recoveryCodeHash: nextHash });
    await deps.store.deleteAllUserSessions(profile.userId);
    return jsonStatus(
      c,
      apiOk({ nextRecoveryCode: nextRecovery }, "密码已重置，旧设备会话已退出，请保存新恢复码")
    );
  });

  // ==========================================================================
  // 内部鉴权辅助：校验已登录 + 持有 active user_profiles（防止绕过邀请码）
  // ==========================================================================
  async function requireActiveUser(req: Request, expectedSchoolId?: string) {
    const actor = await deps.resolveActor(req);
    if (!actor) {
      return { ok: false as const, status: 401, response: apiErr("UNAUTHENTICATED", "请先登录云账号") };
    }
    const profile = await deps.store.getUserProfile(actor.userId);
    if (!profile || profile.status !== "active") {
      return {
        ok: false as const,
        status: 403,
        response: apiErr("INVITE_REQUIRED", "当前账号未完成邀请码激活或已停用"),
      };
    }
    if (expectedSchoolId && profile.schoolId !== expectedSchoolId) {
      return {
        ok: false as const,
        status: 403,
        response: apiErr("SCHOOL_MISMATCH", "账号所属学校与当前应用配置不匹配"),
      };
    }
    return { ok: true as const, actor, profile };
  }

  async function requireAdmin(req: Request) {
    const userRes = await requireActiveUser(req);
    if (!userRes.ok) return userRes;
    if (!userRes.actor.isAdmin) {
      return {
        ok: false as const,
        status: 403,
        response: apiErr("FORBIDDEN", "需要管理员权限（admins Team）"),
      };
    }
    if (!userRes.actor.mfaVerified) {
      return {
        ok: false as const,
        status: 403,
        response: apiErr("MFA_REQUIRED", "管理员操作需要完成 TOTP 多因素认证"),
      };
    }
    return userRes;
  }

  // ==========================================================================
  // 2. 单行版本指针与个人额度查询（仅 1 次主表点查，极大省读）
  // ==========================================================================
  app.get("/sync/head", async (c) => {
    const schoolId = c.req.query("schoolId") || undefined;
    const auth = await requireActiveUser(c.req.raw, schoolId);
    if (!auth.ok) return jsonStatus(c, auth.response, auth.status);

    const now = getNow();
    const dateKey = beijingDateKey(now);
    const period = billingCycleKey(now);
    const [head, usage, policy, catalog] = await Promise.all([
      deps.store.getSyncHead(auth.profile.userId),
      deps.store.getUserDailyUsage(auth.profile.userId, dateKey),
      deps.store.getActivePolicy(),
      deps.store.listCatalog(auth.profile.schoolId),
    ]);
    const globalUsage = await deps.store.getAggregatedGlobalUsage(period, policy.budgetRatio);

    const fullLimit =
      auth.actor.isAdmin && policy.adminBypassPersonalQuota
        ? null
        : (auth.profile.customFullDaily ?? policy.normalFullDaily);
    const progressLimit =
      auth.actor.isAdmin && policy.adminBypassPersonalQuota
        ? null
        : (auth.profile.customProgressDaily ?? policy.normalProgressDaily);

    await deps.store.incrementGlobalUsageShard(auth.profile.userId, period, {
      dbReads: 4,
      functionExecutions: 1,
    });

    return jsonStatus(
      c,
      apiOk({
        profile: {
          userId: auth.profile.userId,
          email: auth.profile.email,
          displayName: auth.profile.displayName,
          schoolId: auth.profile.schoolId,
          isAdmin: auth.actor.isAdmin,
        },
        head,
        quota: {
          dateKey,
          fullUsed: usage.fullCount,
          fullLimit,
          progressUsed: usage.progressCount,
          progressLimit,
          writePaused: policy.writePaused,
          globalLevel: globalUsage.level,
          maxChunkBytes: policy.maxChunkBytes,
          backupRetentionCount: policy.backupRetentionCount,
        },
        announcements: catalog.filter((i) => i.kind === "announcement" && i.active),
        officialBanks: catalog.filter((i) => i.kind === "official_bank" && i.active),
      })
    );
  });

  // ==========================================================================
  // 3. 受控数据提交（幂等去重 + 隐私白名单校验 + 原子扣额 + 备份轮换）
  // ==========================================================================
  app.post("/sync/commit", async (c) => {
    const rawBody = await c.req.json().catch(() => null);
    const parsed = SyncCommitRequestSchema.safeParse(rawBody);
    if (!parsed.success) {
      return jsonStatus(
        c,
        apiErr("VALIDATION_ERROR", `同步请求校验失败：${parsed.error.issues[0]?.message ?? "包含未知或非法字段"}`),
        400
      );
    }
    const input = parsed.data;
    const auth = await requireActiveUser(c.req.raw, input.schoolId);
    if (!auth.ok) return jsonStatus(c, auth.response, auth.status);

    const now = getNow();
    const nowIso = now.toISOString();
    const dateKey = beijingDateKey(now);
    const period = billingCycleKey(now);
    const policy = await deps.store.getActivePolicy();

    // 1. 紧急停写（管理员亦不可绕过）
    if (policy.writePaused) {
      return jsonStatus(c, apiErr("UPLOAD_PAUSED", "云端已开启紧急停写保护，数据保留在本机队列"), 503);
    }

    // 2. 全站六项预算硬检查
    const globalUsage = await deps.store.getAggregatedGlobalUsage(period, policy.budgetRatio);
    const enforceGlobal = !auth.actor.isAdmin || policy.adminFollowGlobalBudget;
    if (enforceGlobal && globalUsage.level === "block") {
      return jsonStatus(
        c,
        apiErr("UPLOAD_PAUSED", "全站云资源已达安全预算上限，已自动降级为本机模式"),
        503
      );
    }
    if (enforceGlobal && globalUsage.level === "throttle" && input.kind === "full_backup") {
      return jsonStatus(
        c,
        apiErr("UPLOAD_PAUSED", "全站资源已达 95% 限流阈值，非必要完整备份已延后"),
        429
      );
    }

    // 3. 解码 gzip、校验体积上限、内容摘要与隐私黑名单（任何凭证直接拒收）
    const gzipBytes = Buffer.from(input.payloadGzipBase64, "base64");
    if (gzipBytes.byteLength === 0 || gzipBytes.byteLength > Math.min(policy.maxChunkBytes, MAX_SYNC_CHUNK_BYTES)) {
      return jsonStatus(
        c,
        apiErr("VALIDATION_ERROR", `压缩分块体积超过上限（最大 ${policy.maxChunkBytes} 字节）`),
        413
      );
    }
    if (gzipBytes.byteLength !== input.byteLength) {
      return jsonStatus(c, apiErr("VALIDATION_ERROR", "分块字节长度与声明不一致"), 400);
    }
    const actualSha = sha256Hex(gzipBytes);
    if (actualSha !== input.contentSha256) {
      return jsonStatus(c, apiErr("VALIDATION_ERROR", "内容 SHA-256 校验失败，上传包可能已损坏"), 400);
    }

    let decodedPayload: unknown;
    try {
      const plainBytes = gunzipSync(gzipBytes);
      decodedPayload = JSON.parse(plainBytes.toString("utf-8"));
    } catch {
      return jsonStatus(c, apiErr("BACKUP_INVALID", "上传包无法解压或不是合法 JSON 结构"), 400);
    }

    const violation = findForbiddenUploadViolation(decodedPayload);
    if (violation) {
      return jsonStatus(c, apiErr("VALIDATION_ERROR", `安全策略拦截：${violation}`), 400);
    }
    if (input.mcpSnapshot) {
      const mcpViolation = findForbiddenUploadViolation(input.mcpSnapshot);
      if (mcpViolation) {
        return jsonStatus(c, apiErr("VALIDATION_ERROR", `MCP 摘要安全拦截：${mcpViolation}`), 400);
      }
    }

    // 学习进度小批量接口禁止夹带题库正文/完整备份
    if (input.kind === "progress_events" && typeof decodedPayload === "object" && decodedPayload !== null) {
      const obj = decodedPayload as Record<string, unknown>;
      if ("questions" in obj || "banks" in obj || "fullBackup" in obj) {
        return jsonStatus(
          c,
          apiErr("VALIDATION_ERROR", "学习进度接口禁止夹带题库正文或完整备份数据"),
          400
        );
      }
    }

    // 4. 内容未变化零上传短路（不消耗个人日额度）
    const currentHead = await deps.store.getSyncHead(auth.profile.userId);
    if (
      currentHead &&
      currentHead.contentSha256 === input.contentSha256 &&
      currentHead.headVersion === input.baseVersion
    ) {
      return jsonStatus(
        c,
        apiOk(
          {
            skipped: true,
            headVersion: currentHead.headVersion,
            manifestFileId: currentHead.manifestFileId,
          },
          "数据无变化，已跳过云端上传（未扣减个人额度）"
        )
      );
    }

    // 5. 乐观版本检查（避免静默覆盖）
    const currentVersion = currentHead?.headVersion ?? 0;
    if (input.baseVersion !== currentVersion) {
      return jsonStatus(
        c,
        apiErr("VERSION_CONFLICT", "云端已有更新版本，请先拉取并解决冲突后再提交", {
          serverVersion: currentVersion,
          manifestFileId: currentHead?.manifestFileId ?? null,
        }),
        409
      );
    }

    // 6. 原子预留个人日额度与批次幂等锁
    const personalLimit =
      auth.actor.isAdmin && policy.adminBypassPersonalQuota
        ? null
        : input.kind === "full_backup"
          ? (auth.profile.customFullDaily ?? policy.normalFullDaily)
          : (auth.profile.customProgressDaily ?? policy.normalProgressDaily);

    const reservation = await deps.store.reserveSyncBatchAtomically({
      userId: auth.profile.userId,
      schoolId: auth.profile.schoolId,
      batchId: input.batchId,
      kind: input.kind,
      contentSha256: input.contentSha256,
      limit: personalLimit,
      dateKey,
    });

    if (reservation.outcome === "duplicate_committed") {
      const cachedReceipt = reservation.existingReceiptJson
        ? JSON.parse(reservation.existingReceiptJson)
        : { headVersion: currentVersion };
      return jsonStatus(c, apiOk(cachedReceipt, "重复批次已幂等返回原回执（未重复扣额）"));
    }
    if (reservation.outcome === "duplicate_pending") {
      return jsonStatus(c, apiErr("SYNC_BATCH_PENDING", "相同批次正在处理中，请稍后重试"), 409);
    }
    if (reservation.outcome === "quota_exceeded") {
      return jsonStatus(
        c,
        apiErr(
          "QUOTA_EXCEEDED",
          input.kind === "full_backup"
            ? "今日题库/综合备份次数已用完（北京时间次日 00:00 重置），本地功能不受影响"
            : "今日学习进度同步次数已用完（北京时间次日 00:00 重置），已保留在本地队列"
        ),
        429
      );
    }

    // 7. 写入私有暂存文件（单 Bucket + 空公开权限）并在失败时补偿回滚
    const blobFileId = `blob_${auth.profile.schoolId}_${auth.profile.userId}_${actualSha.slice(0, 16)}`;
    let mcpFileId = currentHead?.mcpSnapshotFileId ?? null;
    try {
      const existingBlob = await deps.store.getPrivateBlob(blobFileId);
      let addedStorageBytes = 0;
      if (!existingBlob) {
        const projectedStorage = (currentHead?.totalStorageBytes ?? 0) + gzipBytes.byteLength;
        if (projectedStorage > DEFAULT_USER_QUOTAS.maxUserStorageBytes && !auth.actor.isAdmin) {
          throw new Error("USER_STORAGE_LIMIT_EXCEEDED");
        }
        await deps.store.putPrivateBlob(blobFileId, gzipBytes, auth.profile.userId);
        addedStorageBytes += gzipBytes.byteLength;
      }

      if (input.mcpSnapshot) {
        const mcpBytes = Buffer.from(JSON.stringify(input.mcpSnapshot), "utf-8");
        mcpFileId = `mcp_${auth.profile.schoolId}_${auth.profile.userId}`;
        await deps.store.putPrivateBlob(mcpFileId, mcpBytes, auth.profile.userId);
      }

      const nextVersion = currentVersion + 1;
      const backups: BackupRef[] = [...(currentHead?.backupRefs ?? [])];
      if (input.kind === "full_backup") {
        backups.unshift({
          backupId: `bk_${nextVersion}_${actualSha.slice(0, 8)}`,
          version: nextVersion,
          fileId: blobFileId,
          contentSha256: actualSha,
          byteLength: gzipBytes.byteLength,
          createdAt: nowIso,
          deviceId: input.deviceId,
        });
      }

      // 轮换旧恢复点（保留最近 policy.backupRetentionCount 个，且共享内容块仅在无任何引用时删除）
      const retainedBackups = backups.slice(0, policy.backupRetentionCount);
      const evictedBackups = backups.slice(policy.backupRetentionCount);
      const activeFileIds = new Set<string>([
        blobFileId,
        ...retainedBackups.map((b) => b.fileId),
      ]);
      let reclaimedBytes = 0;
      for (const old of evictedBackups) {
        if (!activeFileIds.has(old.fileId)) {
          await deps.store.deletePrivateBlob(old.fileId);
          reclaimedBytes += old.byteLength;
        }
      }

      const nextHead = {
        userId: auth.profile.userId,
        schoolId: auth.profile.schoolId,
        headVersion: nextVersion,
        manifestFileId: blobFileId,
        contentSha256: actualSha,
        mcpSnapshotFileId: mcpFileId,
        backupRefs: retainedBackups,
        totalStorageBytes: Math.max(
          0,
          (currentHead?.totalStorageBytes ?? 0) + addedStorageBytes - reclaimedBytes
        ),
        updatedAt: nowIso,
      };

      const receipt = {
        batchId: input.batchId,
        headVersion: nextVersion,
        manifestFileId: blobFileId,
        contentSha256: actualSha,
        committedAt: nowIso,
        usedToday: reservation.usedAfter ?? 0,
      };

      await deps.store.commitSyncBatch({
        batchId: input.batchId,
        userId: auth.profile.userId,
        schoolId: auth.profile.schoolId,
        head: nextHead,
        receiptJson: JSON.stringify(receipt),
      });

      await deps.store.incrementGlobalUsageShard(auth.profile.userId, period, {
        dbReads: 4,
        dbWrites: 4,
        storageBytes: addedStorageBytes - reclaimedBytes,
        bandwidthBytes: gzipBytes.byteLength,
        functionExecutions: 1,
        functionGbHours: 0.0002,
      });

      return jsonStatus(c, apiOk(receipt, "同步提交成功"));
    } catch (err) {
      await deps.store.abortSyncBatchAndReleaseQuota(
        input.batchId,
        auth.profile.userId,
        input.kind,
        dateKey
      );
      const msg = err instanceof Error ? err.message : String(err);
      if (msg === "USER_STORAGE_LIMIT_EXCEEDED") {
        return jsonStatus(c, apiErr("QUOTA_EXCEEDED", "个人云端存储空间已达上限"), 413);
      }
      return jsonStatus(c, apiErr("INTERNAL_ERROR", `同步提交失败并已回滚额度：${msg}`), 500);
    }
  });

  // 受控文件下载（严格归属与学校校验 + 流量统计）
  app.get("/sync/download/:fileId", async (c) => {
    const schoolId = c.req.query("schoolId") || undefined;
    const auth = await requireActiveUser(c.req.raw, schoolId);
    if (!auth.ok) return jsonStatus(c, auth.response, auth.status);

    const fileId = c.req.param("fileId");
    const blob = await deps.store.getPrivateBlob(fileId);
    if (!blob) {
      return jsonStatus(c, apiErr("BACKUP_INVALID", "未找到对应的云端数据块"), 404);
    }
    const isOfficial = fileId.startsWith(`official_${auth.profile.schoolId}_`);
    if (!isOfficial && blob.ownerUserId !== auth.profile.userId) {
      return jsonStatus(c, apiErr("FORBIDDEN", "无权访问其他用户的私人同步数据"), 403);
    }

    const now = getNow();
    const policy = await deps.store.getActivePolicy();
    const globalUsage = await deps.store.getAggregatedGlobalUsage(
      billingCycleKey(now),
      policy.budgetRatio
    );
    if (globalUsage.level === "block" && (!auth.actor.isAdmin || policy.adminFollowGlobalBudget)) {
      return jsonStatus(c, apiErr("UPLOAD_PAUSED", "全站流量已达月度上限，受控下载已暂停"), 503);
    }

    await deps.store.incrementGlobalUsageShard(auth.profile.userId, billingCycleKey(now), {
      bandwidthBytes: blob.bytes.byteLength,
      functionExecutions: 1,
    });

    return jsonStatus(
      c,
      apiOk({
        fileId,
        contentSha256: sha256Hex(blob.bytes),
        byteLength: blob.bytes.byteLength,
        payloadGzipBase64: Buffer.from(blob.bytes).toString("base64"),
      })
    );
  });

  // ==========================================================================
  // 4. MCP 授权配置与即时撤销（与 Function 2 共享 mcp_grants 表）
  // ==========================================================================
  app.get("/mcp/grants", async (c) => {
    const auth = await requireActiveUser(c.req.raw);
    if (!auth.ok) return jsonStatus(c, auth.response, auth.status);
    const grant =
      (await deps.store.getMcpGrant(auth.profile.userId)) ?? {
        userId: auth.profile.userId,
        schoolId: auth.profile.schoolId,
        revokedBefore: auth.profile.createdAt,
        allowStudy: true,
        allowSchedule: false,
        allowExams: false,
        allowTasks: false,
        allowCountdowns: false,
        updatedAt: getNow().toISOString(),
      };
    return jsonStatus(c, apiOk(grant));
  });

  app.put("/mcp/grants", async (c) => {
    const auth = await requireActiveUser(c.req.raw);
    if (!auth.ok) return jsonStatus(c, auth.response, auth.status);
    const parsed = UpdateMcpGrantSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      return jsonStatus(c, apiErr("VALIDATION_ERROR", "MCP 授权参数无效"), 400);
    }
    const nowIso = getNow().toISOString();
    const prev = await deps.store.getMcpGrant(auth.profile.userId);
    const next: McpGrantRecord = {
      userId: auth.profile.userId,
      schoolId: auth.profile.schoolId,
      revokedBefore: parsed.data.revokeAllTokensNow
        ? nowIso
        : (prev?.revokedBefore ?? auth.profile.createdAt),
      allowStudy: parsed.data.allowStudy ?? prev?.allowStudy ?? true,
      allowSchedule: parsed.data.allowSchedule ?? prev?.allowSchedule ?? false,
      allowExams: parsed.data.allowExams ?? prev?.allowExams ?? false,
      allowTasks: parsed.data.allowTasks ?? prev?.allowTasks ?? false,
      allowCountdowns: parsed.data.allowCountdowns ?? prev?.allowCountdowns ?? false,
      updatedAt: nowIso,
    };
    await deps.store.upsertMcpGrant(next);
    return jsonStatus(
      c,
      apiOk(
        next,
        parsed.data.revokeAllTokensNow ? "已立即撤销全部 MCP 访问令牌" : "已更新 MCP 权限开关"
      )
    );
  });

  // 账号注销（撤销所有会话与 MCP 授权、标记停用、清理云端私有文件）
  app.delete("/account/me", async (c) => {
    const auth = await requireActiveUser(c.req.raw);
    if (!auth.ok) return jsonStatus(c, auth.response, auth.status);
    const nowIso = getNow().toISOString();
    const head = await deps.store.getSyncHead(auth.profile.userId);
    if (head) {
      if (head.manifestFileId) await deps.store.deletePrivateBlob(head.manifestFileId);
      if (head.mcpSnapshotFileId) await deps.store.deletePrivateBlob(head.mcpSnapshotFileId);
      for (const bk of head.backupRefs) {
        await deps.store.deletePrivateBlob(bk.fileId);
      }
    }
    await deps.store.upsertMcpGrant({
      userId: auth.profile.userId,
      schoolId: auth.profile.schoolId,
      revokedBefore: nowIso,
      allowStudy: false,
      allowSchedule: false,
      allowExams: false,
      allowTasks: false,
      allowCountdowns: false,
      updatedAt: nowIso,
    });
    await deps.store.updateUserProfile(auth.profile.userId, { status: "deleted" });
    await deps.store.deleteAllUserSessions(auth.profile.userId);
    return jsonStatus(c, apiOk({ deleted: true }, "已注销云账号并清理全部云端私人数据"));
  });

  // ==========================================================================
  // 5. 精简管理后台（唯一 admins Team + TOTP MFA 强校验 + 审计落表）
  // ==========================================================================
  app.post("/admin/invites", async (c) => {
    const admin = await requireAdmin(c.req.raw);
    if (!admin.ok) return jsonStatus(c, admin.response, admin.status);
    const parsed = CreateInviteBatchSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      return jsonStatus(c, apiErr("VALIDATION_ERROR", "邀请码生成参数无效"), 400);
    }
    const now = getNow();
    const expiresAt = new Date(
      now.getTime() + parsed.data.expiresInDays * 24 * 3600 * 1000
    ).toISOString();
    const created: Array<{ code: string; codeHash: string; maxUses: number; expiresAt: string }> = [];

    for (let i = 0; i < parsed.data.count; i++) {
      const code = generateInviteCode(parsed.data.prefix);
      const codeHash = hashInviteCode(code);
      await deps.store.createInviteCode({
        codeHash,
        codePreview: `${code.slice(0, 9)}****`,
        schoolId: parsed.data.schoolId,
        maxUses: parsed.data.maxUses,
        usedCount: 0,
        expiresAt,
        revoked: false,
        note: parsed.data.note,
        createdBy: admin.profile.userId,
        createdAt: now.toISOString(),
      });
      created.push({ code, codeHash, maxUses: parsed.data.maxUses, expiresAt });
    }

    await deps.store.appendAuditLog({
      logId: `aud_${randomUUID().slice(0, 16)}`,
      operatorId: admin.profile.userId,
      action: "CREATE_INVITES",
      target: parsed.data.schoolId,
      beforeJson: null,
      afterJson: JSON.stringify({ count: created.length, maxUses: parsed.data.maxUses, note: parsed.data.note }),
      createdAt: now.toISOString(),
    });

    return jsonStatus(c, apiOk({ codes: created }, `已生成 ${created.length} 个邀请码`), 201);
  });

  app.get("/admin/invites", async (c) => {
    const admin = await requireAdmin(c.req.raw);
    if (!admin.ok) return jsonStatus(c, admin.response, admin.status);
    const schoolId = c.req.query("schoolId") || undefined;
    const items = await deps.store.listInviteCodes(schoolId);
    return jsonStatus(c, apiOk(items));
  });

  app.delete("/admin/invites/:codeHash", async (c) => {
    const admin = await requireAdmin(c.req.raw);
    if (!admin.ok) return jsonStatus(c, admin.response, admin.status);
    const codeHash = c.req.param("codeHash");
    const ok = await deps.store.revokeInviteCode(codeHash);
    if (!ok) return jsonStatus(c, apiErr("VALIDATION_ERROR", "邀请码不存在"), 404);
    await deps.store.appendAuditLog({
      logId: `aud_${randomUUID().slice(0, 16)}`,
      operatorId: admin.profile.userId,
      action: "REVOKE_INVITE",
      target: codeHash,
      beforeJson: null,
      afterJson: JSON.stringify({ revoked: true }),
      createdAt: getNow().toISOString(),
    });
    return jsonStatus(c, apiOk({ revoked: true }, "邀请码已作废"));
  });

  app.get("/admin/policy", async (c) => {
    const admin = await requireAdmin(c.req.raw);
    if (!admin.ok) return jsonStatus(c, admin.response, admin.status);
    const [active, history] = await Promise.all([
      deps.store.getActivePolicy(),
      deps.store.listPolicyHistory(),
    ]);
    const usage = await deps.store.getAggregatedGlobalUsage(
      billingCycleKey(getNow()),
      active.budgetRatio
    );
    return jsonStatus(c, apiOk({ active, history, globalUsage: usage }));
  });

  app.put("/admin/policy", async (c) => {
    const admin = await requireAdmin(c.req.raw);
    if (!admin.ok) return jsonStatus(c, admin.response, admin.status);
    const parsed = UpdateQuotaPolicySchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      return jsonStatus(c, apiErr("VALIDATION_ERROR", "额度策略参数非法"), 400);
    }
    const prev = await deps.store.getActivePolicy();
    const nowIso = getNow().toISOString();
    const next = {
      ...prev,
      ...parsed.data,
      version: prev.version + 1,
      updatedBy: admin.profile.userId,
      updatedAt: nowIso,
    };
    await deps.store.savePolicy(next);
    await deps.store.appendAuditLog({
      logId: `aud_${randomUUID().slice(0, 16)}`,
      operatorId: admin.profile.userId,
      action: "UPDATE_QUOTA_POLICY",
      target: `v${next.version}`,
      beforeJson: JSON.stringify(prev),
      afterJson: JSON.stringify(next),
      createdAt: nowIso,
    });
    return jsonStatus(c, apiOk(next, `额度策略已更新至 v${next.version}`));
  });

  app.post("/admin/policy/rollback", async (c) => {
    const admin = await requireAdmin(c.req.raw);
    if (!admin.ok) return jsonStatus(c, admin.response, admin.status);
    const history = (await deps.store.listPolicyHistory())
      .filter((p) => p.policyId !== "active")
      .sort((a, b) => a.version - b.version);
    const ordered = history.length >= 2 ? history : (await deps.store.listPolicyHistory()).sort((a, b) => a.version - b.version);
    if (ordered.length < 2) {
      return jsonStatus(c, apiErr("VALIDATION_ERROR", "没有可回滚的历史策略版本"), 400);
    }
    const current = ordered[ordered.length - 1];
    const target = ordered[ordered.length - 2];
    const nowIso = getNow().toISOString();
    const restored = {
      ...target,
      version: current.version + 1,
      updatedBy: admin.profile.userId,
      updatedAt: nowIso,
    };
    await deps.store.savePolicy(restored);
    await deps.store.appendAuditLog({
      logId: `aud_${randomUUID().slice(0, 16)}`,
      operatorId: admin.profile.userId,
      action: "ROLLBACK_QUOTA_POLICY",
      target: `v${target.version}->v${restored.version}`,
      beforeJson: JSON.stringify(current),
      afterJson: JSON.stringify(restored),
      createdAt: nowIso,
    });
    return jsonStatus(c, apiOk(restored, `已回滚至历史策略并发布为 v${restored.version}`));
  });

  app.post("/admin/catalog", async (c) => {
    const admin = await requireAdmin(c.req.raw);
    if (!admin.ok) return jsonStatus(c, admin.response, admin.status);
    const parsed = PublishCatalogItemSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      return jsonStatus(c, apiErr("VALIDATION_ERROR", "公告或官方题库参数无效"), 400);
    }
    const nowIso = getNow().toISOString();
    const itemId = parsed.data.itemId || `cat_${randomUUID().slice(0, 12)}`;
    let fileId: string | null = null;
    if (parsed.data.kind === "official_bank" && parsed.data.payloadGzipBase64) {
      const bytes = Buffer.from(parsed.data.payloadGzipBase64, "base64");
      const sha = sha256Hex(bytes);
      fileId = `official_${parsed.data.schoolId}_${sha.slice(0, 16)}`;
      await deps.store.putPrivateBlob(fileId, bytes, "official");
    }
    const item = {
      itemId,
      schoolId: parsed.data.schoolId,
      kind: parsed.data.kind,
      version: 1,
      title: parsed.data.title,
      summary: parsed.data.summary,
      active: parsed.data.active,
      startsAt: parsed.data.startsAt ?? null,
      endsAt: parsed.data.endsAt ?? null,
      fileId,
      contentSha256: parsed.data.contentSha256 ?? null,
      updatedBy: admin.profile.userId,
      updatedAt: nowIso,
    };
    await deps.store.upsertCatalogItem(item);
    await deps.store.appendAuditLog({
      logId: `aud_${randomUUID().slice(0, 16)}`,
      operatorId: admin.profile.userId,
      action: "PUBLISH_CATALOG",
      target: itemId,
      beforeJson: null,
      afterJson: JSON.stringify({ kind: item.kind, title: item.title, active: item.active }),
      createdAt: nowIso,
    });
    return jsonStatus(c, apiOk(item, "发布成功"));
  });

  app.get("/admin/audit-logs", async (c) => {
    const admin = await requireAdmin(c.req.raw);
    if (!admin.ok) return jsonStatus(c, admin.response, admin.status);
    const logs = await deps.store.listAuditLogs(100);
    return jsonStatus(c, apiOk(logs));
  });

  app.post("/admin/maintenance", async (c) => {
    const admin = await requireAdmin(c.req.raw);
    if (!admin.ok) return jsonStatus(c, admin.response, admin.status);
    const summary = await runScheduledMaintenance(deps.store, getNow());
    return jsonStatus(c, apiOk(summary, "已完成孤儿批次与暂存文件清理"));
  });

  return app;
}

/** 定时维护任务（Function 1 `schedule` 触发，每小时执行：释放过期未确认批次 + 清理孤儿暂存块）。 */
export async function runScheduledMaintenance(store: CloudStore, now: Date = new Date()) {
  const cutoffIso = new Date(now.getTime() - 30 * 60 * 1000).toISOString();
  const orphans = await store.listOrphanPendingBatches(cutoffIso);
  let released = 0;
  for (const batch of orphans) {
    await store.abortSyncBatchAndReleaseQuota(
      batch.batchId,
      batch.userId,
      batch.kind,
      beijingDateKey(new Date(batch.createdAt))
    );
    if (batch.stagingFileId) {
      await store.deletePrivateBlob(batch.stagingFileId);
    }
    released += 1;
  }
  return { releasedOrphans: released, checkedAt: now.toISOString() };
}
