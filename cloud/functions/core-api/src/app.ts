import { randomUUID } from "node:crypto";
import { gunzipSync } from "node:zlib";
import { materialize, progressSummary, summaryBytes, verifyProgressOnlyHead } from "./recordSync.ts";
import { Hono } from "hono";
import {
  checkOfficialBank,
  diffOfficialBanks,
  parseNormalizedOfficialQuestions,
  validateSafeExternalBankUrl,
} from "../../../shared/officialBank.ts";
import { isValidSchoolId } from "../../../shared/announcements.ts";
import {
  CreateInviteBatchSchema,
  DiffCatalogItemSchema,
  ProgressEventsPayloadSchema,
  PublishCatalogItemSchema,
  RegisterWithInviteSchema,
  SyncCommitRequestSchema,
  ToggleCatalogActiveSchema,
  UpdateMcpGrantSchema,
  UpdateQuotaPolicySchema,
  apiErr,
  apiOk,
  findForbiddenUploadViolation,
} from "../../../shared/contracts.ts";
import {
  DEFAULT_USER_QUOTAS,
  MAX_SYNC_CHUNK_BYTES,
  PUBLIC_OFFICIAL_BANK_BANDWIDTH_THROTTLE_RATIO,
  beijingDateKey,
  billingCycleKey,
} from "../../../shared/constants.ts";
import {
  generateInviteCode,
  hashInviteCode,
  sha256Hex,
} from "../../../shared/crypto.ts";
import type {
  AuthenticatedActor,
  BackupRef,
  CatalogItemRecord,
  CloudStore,
  McpGrantRecord,
  QuotaPolicyRecord,
  SyncHeadRecord,
  UserProfileRecord,
} from "./repositories/store.ts";
import {
  InMemoryCloudStore,
  defaultQuotaPolicy,
  matchSyncBatch,
} from "./repositories/store.ts";
import { InMemoryAnnouncementRepository } from "./features/announcements/memoryRepository.ts";
import type { AnnouncementRepository } from "./features/announcements/repository.ts";
import { registerAnnouncementRoutes } from "./features/announcements/routes.ts";
import {
  buildPublicOfficialBankResponse,
  isOfficialBankVisible,
  loadOfficialBankFeedDoc,
} from "./officialBankFeed.ts";

const MAX_UNCOMPRESSED_SYNC_BYTES = 64 * 1024 * 1024;
const MAX_MCP_SNAPSHOT_BYTES = 512 * 1024;
let lastMaintenanceAt = 0;
const MAINTENANCE_INTERVAL_MS = 60 * 60 * 1000;

export interface PublicDownloadGuardCache {
  value?: { period: string; expiresAt: number; writePaused: boolean; bandwidthRatio: number };
}

const DEFAULT_ALLOWED_CORS_ORIGINS = [
  "https://superwzbc.appwrite.network",
  "tauri://localhost",
  "http://tauri.localhost",
  "https://tauri.localhost",
  "http://localhost:1420",
  "http://127.0.0.1:1420",
  "http://localhost:5173",
  "http://127.0.0.1:5173",
];

function normalizeOrigin(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed === "tauri://localhost") return trimmed;
  try {
    const parsed = new URL(trimmed);
    if (!["http:", "https:", "tauri:"].includes(parsed.protocol)) return null;
    return `${parsed.protocol}//${parsed.host}`.toLowerCase();
  } catch {
    return null;
  }
}

function buildAllowedCorsOriginSet(extra?: string[]): Set<string> {
  const allowed = new Set<string>();
  const add = (candidate?: string | null) => {
    if (!candidate) return;
    const norm = normalizeOrigin(candidate);
    if (norm) allowed.add(norm);
  };
  for (const origin of DEFAULT_ALLOWED_CORS_ORIGINS) add(origin);
  if (typeof process !== "undefined" && process.env) {
    add(process.env.WEB_APP_URL);
    const rawList = process.env.ALLOWED_CORS_ORIGINS || "";
    for (const part of rawList.split(",")) add(part);
  }
  for (const origin of extra ?? []) add(origin);
  return allowed;
}

export interface CoreApiDeps {
  store: CloudStore;
  announcementsRepo?: AnnouncementRepository;
  resolveActor: (req: Request, checkAdmin?: boolean) => Promise<AuthenticatedActor | null>;
  now?: () => Date;
  /** 公开下载路径读取全站策略与当月带宽比例的实例内短时缓存毫秒数（默认 0，生产函数传 30000） */
  publicCacheTtlMs?: number;
  publicGuardCache?: PublicDownloadGuardCache;
  allowedCorsOrigins?: string[];
}

function jsonStatus(c: { json: (body: unknown, status?: number) => Response }, body: unknown, status = 200) {
  return c.json(body, status as never);
}

// 把完整归属及内容摘要纳入 ID。Appwrite 的 36 字符限制不能截掉末尾的摘要。
function blobId(prefix: string, ...parts: string[]): string {
  return prefix + sha256Hex(JSON.stringify(parts)).slice(0, 36 - prefix.length);
}

// Appwrite users.updateLabels 仅允许字母数字（最多 36 字符），不支持连字符或点号。
export function appwriteLabel(raw: string): string {
  const cleaned = raw.replace(/[^A-Za-z0-9]+/g, "").slice(0, 36);
  return cleaned || "user";
}

function officialFilePrefix(schoolId: string): string {
  return `official_${sha256Hex(schoolId).slice(0, 8)}_`;
}

const MAX_OFFICIAL_BANK_PLAIN_BYTES = 4 * 1024 * 1024;

function decodeOfficialBankPlainText(bytes: Uint8Array): { error: string | null; text: string | null } {
  if (bytes.byteLength === 0) return { error: "官方题库内容为空", text: null };
  let plain: Uint8Array = bytes;
  if (bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b) {
    try {
      plain = gunzipSync(bytes, { maxOutputLength: MAX_OFFICIAL_BANK_PLAIN_BYTES + 1 });
    } catch {
      return { error: "官方题库内容解压失败或超过 4 MB 上限", text: null };
    }
  }
  if (plain.byteLength > MAX_OFFICIAL_BANK_PLAIN_BYTES) {
    return { error: "官方题库内容超过 4 MB 安全上限", text: null };
  }
  try {
    return { error: null, text: new TextDecoder("utf-8", { fatal: true }).decode(plain) };
  } catch {
    return { error: "官方题库不是有效的 UTF-8 文本", text: null };
  }
}

function validateOfficialBankPayload(bytes: Uint8Array): { error: string | null; count: number; text: string | null } {
  const decoded = decodeOfficialBankPlainText(bytes);
  if (decoded.error || decoded.text === null) {
    return { error: decoded.error ?? "官方题库内容无效", count: 0, text: null };
  }
  const result = checkOfficialBank(decoded.text);
  return { error: result.error, count: result.count, text: decoded.text };
}

function conflictResponse(head: SyncHeadRecord | null) {
  // v0.3.0 旧指针也可能是增量事件包，不能交给客户端做覆盖恢复。
  return apiErr("VERSION_CONFLICT", "云端已有更新版本，请先拉取并解决冲突后再提交", {
    serverVersion: head?.headVersion ?? 0,
    manifestFileId: head?.backupRefs[0]?.fileId ?? null,
  });
}

/**
 * SuperWZBC v0.3.0 Function 1 (`core-api`) 路由与应用核心。
 * 职责：邀请码原子注册、个人双额度事务控制、分片全站预算、白名单隐私校验、备份轮换、MCP 即时撤权与精简管理后台。
 */
export function createCoreApiApp(deps: CoreApiDeps) {
  const app = new Hono();
  const getNow = () => (deps.now ? deps.now() : new Date());
  const publicCacheTtlMs = Math.max(0, deps.publicCacheTtlMs ?? 0);
  const publicGuardCache = deps.publicGuardCache ?? {};

  async function readPublicDownloadGuard(now: Date) {
    const period = billingCycleKey(now);
    const nowMs = now.getTime();
    const cachedPublicGuard = publicGuardCache.value;
    if (
      publicCacheTtlMs > 0 &&
      cachedPublicGuard &&
      cachedPublicGuard.period === period &&
      cachedPublicGuard.expiresAt > nowMs
    ) {
      return cachedPublicGuard;
    }
    const policy = await deps.store.getActivePolicy();
    const bandwidthRatio = await deps.store.getPeriodBandwidthRatio(period, policy.budgetRatio);
    const next = {
      period,
      expiresAt: nowMs + publicCacheTtlMs,
      writePaused: policy.writePaused,
      bandwidthRatio,
    };
    if (publicCacheTtlMs > 0) publicGuardCache.value = next;
    return next;
  }

  // 仅允许正式 Web 站点、Tauri 容器源与本地开发预览跨域调用 Core API，拒绝任意 Origin 反射
  const allowedCorsOrigins = buildAllowedCorsOriginSet(deps.allowedCorsOrigins);
  app.use("*", async (c, next) => {
    const rawOrigin = c.req.header("origin");
    const normalizedOrigin = rawOrigin ? normalizeOrigin(rawOrigin) : null;
    const originAllowed = Boolean(normalizedOrigin && allowedCorsOrigins.has(normalizedOrigin));
    c.header("Vary", "Origin");
    if (originAllowed && rawOrigin) {
      c.header("Access-Control-Allow-Origin", rawOrigin);
      c.header("Access-Control-Max-Age", "600");
      c.header(
        "Access-Control-Allow-Headers",
        "Content-Type, Authorization, X-Appwrite-User-JWT, X-Appwrite-Session, If-None-Match"
      );
      c.header(
        "Access-Control-Expose-Headers",
        "ETag, X-Content-Sha256, Content-Length"
      );
      c.header("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE, OPTIONS");
    }
    if (c.req.method === "OPTIONS") {
      c.header("Cache-Control", "no-store");
      if (rawOrigin && !originAllowed) {
        return c.body(null, 403);
      }
      return c.body(null, 204);
    }
    await next();
    if (!c.res.headers.has("Cache-Control")) {
      c.header("Cache-Control", "no-store");
    }
  });

  app.get("/health", (c) =>
    jsonStatus(
      c,
      apiOk({
        service: "superwzbc-core-api",
        version: "0.3.10",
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
    let redeemed = await deps.store.redeemInviteCodeAtomically(codeHash, nowIso);
    // 兼容早期 provision 脚本按去掉连字符的文本生成的首批邀请码。
    if (!redeemed.ok && redeemed.missing && parsed.data.inviteCode.includes("-")) {
      const legacyHash = hashInviteCode(parsed.data.inviteCode.replace(/-/g, ""));
      redeemed = await deps.store.redeemInviteCodeAtomically(legacyHash, nowIso);
    }
    if (!redeemed.ok) {
      return jsonStatus(c, apiErr("INVITE_INVALID", redeemed.reason), 403);
    }

    const userId = `u_${randomUUID().replace(/-/g, "").slice(0, 24)}`;
    const displayName =
      parsed.data.displayName || parsed.data.email.split("@")[0]?.slice(0, 24) || "同学";

    const invite = redeemed.invite;
    let authCreated = false;
    try {
      await deps.store.createAuthUser({
        userId,
        email: parsed.data.email,
        password: parsed.data.password,
        name: displayName,
        labels: ["invited", appwriteLabel(`school-${invite.schoolId}`)],
      });
      authCreated = true;
      await deps.store.createUserProfile({
        userId,
        email: parsed.data.email.toLowerCase(),
        displayName,
        schoolId: invite.schoolId,
        status: "active",
        inviteCodeHash: invite.codeHash,
        tier: "pilot",
        createdAt: nowIso,
      });
    } catch (err) {
      // 请求可能在写入已成功、回执尚未到达时失败，先确认本次生成的账号是否真的未激活。
      if (!authCreated || !(await deps.store.getUserProfile(userId))) {
        try {
          if (authCreated) await deps.store.deleteAuthUser(userId);
        } finally {
          await deps.store.releaseInviteUse(invite.codeHash);
        }
        const msg = err instanceof Error ? err.message : String(err);
        if (msg.includes("EMAIL_ALREADY_EXISTS") || msg.includes("already exists")) {
          return jsonStatus(c, apiErr("VALIDATION_ERROR", "该邮箱已注册，请直接登录"), 409);
        }
        return jsonStatus(c, apiErr("INTERNAL_ERROR", "创建云账号失败，邀请码名额已退回"), 500);
      }
    }

    // 账号激活后，辅助写入失败不能阻断注册成功。
    await Promise.allSettled([deps.store.upsertMcpGrant({
      userId,
      schoolId: redeemed.invite.schoolId,
      revokedBefore: nowIso,
      allowStudy: true,
      allowSchedule: false,
      allowExams: false,
      allowTasks: false,
      allowCountdowns: false,
      updatedAt: nowIso,
    }), deps.store.incrementGlobalUsageShard(userId, billingCycleKey(now), {
      dbReads: 2,
      dbWrites: 3,
      functionExecutions: 1,
    })]);

    return jsonStatus(
      c,
      apiOk(
        {
          userId,
          email: parsed.data.email.toLowerCase(),
          schoolId: redeemed.invite.schoolId,
          displayName,
        },
        "注册成功"
      ),
      201
    );
  });

  // ==========================================================================
  // 内部鉴权辅助：校验已登录 + 持有 active user_profiles（防止绕过邀请码）
  // ==========================================================================
  async function requireActiveUser(req: Request, expectedSchoolId?: string, checkAdmin = true) {
    let actor;
    try {
      actor = await deps.resolveActor(req, checkAdmin);
    } catch {
      return { ok: false as const, status: 503, response: apiErr("INTERNAL_ERROR", "暂时无法验证云账号，请稍后重试") };
    }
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
  // 2. 登录会话与同步预检分别按需读取数据（公告由独立公开路由提供）
  // ==========================================================================
  const announcementsRepo: AnnouncementRepository =
    deps.announcementsRepo ??
    ("createAnnouncementRepository" in deps.store &&
    typeof (deps.store as { createAnnouncementRepository?: unknown }).createAnnouncementRepository === "function"
      ? (deps.store as { createAnnouncementRepository: () => AnnouncementRepository }).createAnnouncementRepository()
      : deps.store instanceof InMemoryCloudStore
        ? new InMemoryAnnouncementRepository(deps.store.auditLogs)
        : new InMemoryAnnouncementRepository());

  registerAnnouncementRoutes(app, {
    repo: announcementsRepo,
    requireAdmin,
    getNow,
  });

  // ==========================================================================
  // 2.5 全员免登录公开云题库接口（单行 Feed + ETag 304 + 二进制 gzip 直出 + 带宽熔断）
  // ==========================================================================
  app.get("/official-banks", async (c) => {
    const schoolId = (c.req.query("schoolId") || "").trim();
    if (!isValidSchoolId(schoolId)) {
      return jsonStatus(c, apiErr("VALIDATION_ERROR", "请提供有效的学校标识 schoolId"), 400);
    }
    const now = getNow();
    const doc = await loadOfficialBankFeedDoc(deps.store, schoolId, now);
    const { feed, etag } = buildPublicOfficialBankResponse(doc, now);
    const ifNoneMatch = (c.req.header("if-none-match") || "").trim();
    c.header("ETag", etag);
    c.header("Cache-Control", "public, max-age=60");
    if (ifNoneMatch && ifNoneMatch === etag) {
      return c.body(null, 304);
    }
    return jsonStatus(c, apiOk(feed, "获取官方题库列表成功"));
  });

  app.get("/official-banks/:itemId/download", async (c) => {
    const schoolId = (c.req.query("schoolId") || "").trim();
    const fileId = (c.req.query("fileId") || "").trim();
    const itemId = c.req.param("itemId").trim();
    if (!isValidSchoolId(schoolId) || !itemId || !fileId) {
      return jsonStatus(c, apiErr("VALIDATION_ERROR", "官方题库下载参数无效"), 400);
    }
    if (!fileId.startsWith(officialFilePrefix(schoolId)) || fileId.length > 36) {
      return jsonStatus(c, apiErr("SCHOOL_MISMATCH", "官方题库文件归属与学校不匹配"), 403);
    }
    const now = getNow();
    const guard = await readPublicDownloadGuard(now);
    if (
      guard.writePaused ||
      guard.bandwidthRatio >= PUBLIC_OFFICIAL_BANK_BANDWIDTH_THROTTLE_RATIO
    ) {
      return jsonStatus(
        c,
        apiErr(
          "UPLOAD_PAUSED",
          "本月官方题库公共下载流量已达安全保护上限，请稍后再试或使用本地文件导入"
        ),
        503
      );
    }
    const doc = await loadOfficialBankFeedDoc(deps.store, schoolId, now);
    const entry = doc.entries.find(
      (item) =>
        item.itemId === itemId &&
        item.fileId === fileId &&
        isOfficialBankVisible(item, now)
    );
    if (!entry || !entry.contentSha256) {
      return jsonStatus(c, apiErr("BACKUP_INVALID", "题库已更新或下架，请刷新官方题库列表"), 404);
    }
    const etag = `"${entry.contentSha256}"`;
    const ifNoneMatch = (c.req.header("if-none-match") || "").trim();
    if (ifNoneMatch && (ifNoneMatch === etag || ifNoneMatch === entry.contentSha256)) {
      c.header("ETag", etag);
      c.header("X-Content-Sha256", entry.contentSha256);
      c.header("Cache-Control", "public, max-age=31536000, immutable");
      return c.body(null, 304);
    }

    const blob = await deps.store.getPrivateBlob(fileId);
    if (!blob || sha256Hex(blob.bytes) !== entry.contentSha256) {
      return jsonStatus(c, apiErr("BACKUP_INVALID", "题库文件已失效或校验不匹配，请刷新重试"), 404);
    }

    await deps.store
      .incrementGlobalUsageShard("public_official_banks", billingCycleKey(now), {
        bandwidthBytes: blob.bytes.byteLength,
        functionExecutions: 1,
      })
      .catch(() => undefined);

    c.header("Content-Type", "application/gzip");
    c.header("Content-Length", String(blob.bytes.byteLength));
    c.header("ETag", etag);
    c.header("X-Content-Sha256", entry.contentSha256);
    c.header("Cache-Control", "public, max-age=31536000, immutable");
    return c.body(new Uint8Array(blob.bytes), 200);
  });

  app.get("/sync/head", async (c) => {
    const schoolId = c.req.query("schoolId") || undefined;
    const view = c.req.query("view");
    const lightweight = view === "session" || view === "sync";
    const auth = await requireActiveUser(c.req.raw, schoolId, !lightweight);
    if (!auth.ok) return jsonStatus(c, auth.response, auth.status);
    const now = getNow();
    if (lightweight) {
      const profile = { userId: auth.profile.userId, schoolId: auth.profile.schoolId };
      if (view === "session") return jsonStatus(c, apiOk({ profile }));
      const [head, policy] = await Promise.all([deps.store.getSyncHead(profile.userId), deps.store.getActivePolicy()]);
      if (head && head.headVersion > 0 && !head.backupRefs.length &&
          !(await verifyProgressOnlyHead(deps.store, head))) {
        return jsonStatus(c, apiErr("BACKUP_INVALID", "云端恢复点清单损坏，已暂停同步以保护数据"), 400);
      }
      return jsonStatus(c, apiOk({ profile, head, recordDeltaVersion: 1, preferencesMergeVersion: 1, quota: { maxChunkBytes: policy.maxChunkBytes } }));
    }
    const dateKey = beijingDateKey(now);
    const period = billingCycleKey(now);
    const [head, usage, policy, officialFeedDoc] = await Promise.all([
      deps.store.getSyncHead(auth.profile.userId),
      deps.store.getUserDailyUsage(auth.profile.userId, dateKey),
      deps.store.getActivePolicy(),
      loadOfficialBankFeedDoc(deps.store, auth.profile.schoolId, now),
    ]);
    if (head && head.headVersion > 0 && !head.backupRefs.length &&
        !(await verifyProgressOnlyHead(deps.store, head))) {
      return jsonStatus(c, apiErr("BACKUP_INVALID", "云端恢复点清单损坏，已暂停同步以保护数据"), 400);
    }
    const globalUsage = await deps.store.getAggregatedGlobalUsage(period, policy.budgetRatio);
    const { feed: publicOfficialFeed } = buildPublicOfficialBankResponse(officialFeedDoc, now);

    const fullLimit =
      auth.actor.isAdmin && policy.adminBypassPersonalQuota
        ? null
        : (auth.profile.customFullDaily ?? policy.normalFullDaily);
    const progressLimit =
      auth.actor.isAdmin && policy.adminBypassPersonalQuota
        ? null
        : (auth.profile.customProgressDaily ?? policy.normalProgressDaily);

    await deps.store.incrementGlobalUsageShard(auth.profile.userId, period, {
      dbReads: 5,
      dbWrites: 3,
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
        recordDeltaVersion: 1,
        preferencesMergeVersion: 1,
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
        officialBanks: publicOfficialFeed.items,
      })
    );
  });

  // 增量学习事件的受控批量描述。客户端再逐个走 /sync/download 下载并重放。
  app.get("/sync/progress", async (c) => {
    const schoolId = c.req.query("schoolId") || undefined;
    const auth = await requireActiveUser(c.req.raw, schoolId, false);
    if (!auth.ok) return jsonStatus(c, auth.response, auth.status);

    const afterVersion = Math.max(
      0,
      Math.trunc(Number(c.req.query("afterVersion") || 0)) || 0
    );
    const head = await deps.store.getSyncHead(auth.profile.userId);
    const headVersion = head?.headVersion ?? 0;
    const fullVersion = (head?.backupRefs ?? []).reduce(
      (latest, backup) => Math.max(latest, backup.version),
      0
    );
    if (fullVersion > afterVersion || headVersion <= afterVersion) {
      return jsonStatus(c, apiOk({ headVersion, fullVersion, fullRestoreRequired: fullVersion > afterVersion, entries: [] }));
    }
    const batches = await deps.store.listSyncBatchesForUser(
      auth.profile.userId,
      auth.profile.schoolId,
      { after: afterVersion, through: headVersion }
    );
    const entries = batches
      .filter(
        (batch) =>
          batch.kind === "progress_events" &&
          batch.status === "committed" &&
          Boolean(batch.receiptJson)
      )
      .map((batch) => {
        try {
          const receipt = JSON.parse(batch.receiptJson!) as Record<string, unknown>;
          return {
            batchId: batch.batchId,
            version: Number(receipt.headVersion ?? 0),
            fileId:
              typeof receipt.manifestFileId === "string"
                ? receipt.manifestFileId
                : null,
            contentSha256:
              typeof receipt.contentSha256 === "string"
                ? receipt.contentSha256
                : batch.contentSha256,
            byteLength: Number(receipt.byteLength ?? 0),
            committedAt:
              typeof receipt.committedAt === "string"
                ? receipt.committedAt
                : batch.createdAt,
          };
        } catch {
          return null;
        }
      })
      .filter(
        (
          entry
        ): entry is {
          batchId: string;
          version: number;
          fileId: string;
          contentSha256: string;
          byteLength: number;
          committedAt: string;
        } =>
          entry !== null &&
          entry.version > Math.max(afterVersion, fullVersion) &&
          entry.version <= headVersion &&
          Boolean(entry.fileId)
      )
      .sort((a, b) => a.version - b.version);

    return jsonStatus(
      c,
      apiOk({
        headVersion,
        fullVersion,
        fullRestoreRequired: fullVersion > afterVersion,
        entries,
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
    if (now.getTime() - lastMaintenanceAt >= MAINTENANCE_INTERVAL_MS) {
      lastMaintenanceAt = now.getTime();
      await runScheduledMaintenance(deps.store, now).catch(() => undefined);
    }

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
    if (enforceGlobal && globalUsage.level === "throttle" && input.kind !== "progress_events") {
      return jsonStatus(
        c,
        apiErr("UPLOAD_PAUSED", "全站资源已达 95% 限流阈值，普通同步已延后"),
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
      const plainBytes = gunzipSync(gzipBytes, {
        maxOutputLength: MAX_UNCOMPRESSED_SYNC_BYTES,
      });
      decodedPayload = JSON.parse(plainBytes.toString("utf-8"));
    } catch (err) {
      if (
        err instanceof Error &&
        (err.name === "RangeError" ||
          err.message.includes("maxOutputLength") ||
          (err as Error & { code?: string }).code === "ERR_BUFFER_TOO_LARGE")
      ) {
        return jsonStatus(
          c,
          apiErr("BACKUP_INVALID", "同步包解压后超过 64 MB 安全上限"),
          400
        );
      }
      return jsonStatus(c, apiErr("BACKUP_INVALID", "上传包无法解压或不是合法 JSON 结构"), 400);
    }

    const violation = findForbiddenUploadViolation(decodedPayload);
    if (violation) {
      return jsonStatus(c, apiErr("VALIDATION_ERROR", `安全策略拦截：${violation}`), 400);
    }
    if (input.kind !== "full_backup") delete input.mcpSnapshot;
    if (input.mcpSnapshot) {
      const mcpViolation = findForbiddenUploadViolation(input.mcpSnapshot);
      if (mcpViolation) {
        return jsonStatus(c, apiErr("VALIDATION_ERROR", `MCP 摘要安全拦截：${mcpViolation}`), 400);
      }
      if (Buffer.byteLength(JSON.stringify(input.mcpSnapshot), "utf-8") > MAX_MCP_SNAPSHOT_BYTES) {
        return jsonStatus(c, apiErr("VALIDATION_ERROR", "MCP 摘要超过 512 KB 上限"), 413);
      }
    }

    // 学习进度小批量接口只允许严格的事件队列结构，禁止夹带任意嵌套业务数据。
    if (input.kind === "progress_events") {
      const progress = ProgressEventsPayloadSchema.safeParse(decodedPayload);
      if (!progress.success) {
        return jsonStatus(
          c,
          apiErr("VALIDATION_ERROR", "学习进度接口禁止夹带题库正文或完整备份数据"),
          400
        );
      }
      if (
        progress.data.schoolId !== input.schoolId ||
        progress.data.deviceId !== input.deviceId
      ) {
        return jsonStatus(
          c,
          apiErr("VALIDATION_ERROR", "学习进度包的学校或设备标识与提交请求不一致"),
          400
        );
      }
    }

    const currentHead = await deps.store.getSyncHead(auth.profile.userId);
    const currentVersion = currentHead?.headVersion ?? 0;
    const personalLimit =
      input.kind === "full_backup" || (auth.actor.isAdmin && policy.adminBypassPersonalQuota)
        ? null
        : input.kind === "record_delta"
          ? (auth.profile.customFullDaily ?? policy.normalFullDaily)
          : (auth.profile.customProgressDaily ?? policy.normalProgressDaily);
    const batch = {
      userId: auth.profile.userId,
      schoolId: auth.profile.schoolId,
      batchId: input.batchId,
      kind: input.kind,
      contentSha256: input.contentSha256,
      limit: personalLimit,
      dateKey,
    };

    // 首次提交可能已成功但客户端未收到响应。只给同一用户、同一内容重放原回执。
    if (input.baseVersion !== currentVersion) {
      const existing = await deps.store.getSyncBatch(input.batchId);
      const duplicate = existing && matchSyncBatch(existing, batch);
      if (duplicate?.outcome === "duplicate_committed" && duplicate.existingReceiptJson) {
        return jsonStatus(c, apiOk(JSON.parse(duplicate.existingReceiptJson), "批次已提交，未重复扣额"));
      }
      return jsonStatus(c, conflictResponse(currentHead), 409);
    }

    const previousBackup = currentHead?.backupRefs[0];
    if (currentHead && (currentHead.schoolId !== input.schoolId || currentHead.userId !== auth.profile.userId)) {
      return jsonStatus(c, apiErr("SCHOOL_MISMATCH", "云端备份与当前账号或学校不符"), 403);
    }
    // 首次上传资格由已提交的恢复点决定，设备重装和本地版本归零不会重新获得。
    if (input.kind === "full_backup" && previousBackup) {
      if (previousBackup.contentSha256 === actualSha) {
        const stored = await deps.store.getPrivateBlob(previousBackup.fileId);
        if (stored?.ownerUserId === batch.userId && sha256Hex(stored.bytes) === actualSha) {
          return jsonStatus(c, apiOk({ skipped: true, headVersion: currentVersion,
            manifestFileId: previousBackup.fileId }, "内容未变化，无需上传"));
        }
      }
      return jsonStatus(c, apiErr("VALIDATION_ERROR", "已有云端备份，请更新客户端后使用增量同步"), 409);
    }
    if (!previousBackup && input.kind !== "full_backup") {
      return jsonStatus(c, apiErr("VALIDATION_ERROR", "请先手动完成首次全量上传"), 409);
    }
    let storedBytes = gzipBytes;
    let mcpBytes: Buffer | null = null;
    let absorbed = new Map<string, number>();
    if (input.kind !== "progress_events") {
      try {
        const result = await materialize(deps.store, currentHead, input.schoolId, input.deviceId,
          decodedPayload, input.kind === "full_backup", nowIso);
        if (!result.changed) {
          return jsonStatus(c, apiOk({ skipped: true, headVersion: currentVersion,
            manifestFileId: previousBackup?.fileId }, "云端已包含这些改动，未扣减额度"));
        }
        absorbed = result.files;
        if (input.kind === "record_delta" || absorbed.size) storedBytes = result.bytes;
        if (storedBytes.length > MAX_SYNC_CHUNK_BYTES) {
          return jsonStatus(c, apiErr("VALIDATION_ERROR", "合并后恢复点超出 2 MB 上限，请先整理题库"), 413);
        }
        mcpBytes = summaryBytes(result.bundle, nowIso, MAX_MCP_SNAPSHOT_BYTES,
          absorbed.size ? undefined : input.mcpSnapshot);
      } catch (error) {
        return jsonStatus(c, apiErr("BACKUP_INVALID",
          error instanceof Error && /^[\u4e00-\u9fff]/.test(error.message)
            ? error.message : "无法合并或校验备份，已保留原云端版本"), 400);
      }
    }
    if (input.kind === "progress_events" && currentHead) {
      try {
        mcpBytes = await progressSummary(deps.store, currentHead, decodedPayload, nowIso, MAX_MCP_SNAPSHOT_BYTES);
      } catch {
        // 摘要不可用时保留上一份快照，独立的作答事件仍可提交。
        console.warn("MCP 进度摘要暂未刷新");
      }
    }
    const storedSha = storedBytes === gzipBytes ? actualSha : sha256Hex(storedBytes);
    const previousMcpBytes = mcpBytes && currentHead?.mcpSnapshotFileId
      ? await deps.store.privateBlobSize(currentHead.mcpSnapshotFileId) : 0;
    const reservation = await deps.store.reserveSyncBatchAtomically(batch);
    if (reservation.outcome === "batch_mismatch") {
      return jsonStatus(c, apiErr("VALIDATION_ERROR", "批次编号与待提交数据不匹配"), 409);
    }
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
          input.kind === "record_delta"
            ? "今日增量同步次数已用完（北京时间次日 00:00 重置），本地功能不受影响"
            : "今日学习进度同步次数已用完（北京时间次日 00:00 重置），已保留在本地队列"
        ),
        429
      );
    }

    // 每次预留独占暂存文件，并发失败只清理本次写入。旧恢复点必须等指针和回执一起提交后才可轮换。
    const attemptId = randomUUID();
    const blobFileId = blobId("blob_", batch.schoolId, batch.userId, actualSha, attemptId);
    const mcpFileId = mcpBytes
      ? blobId("mcp_", batch.schoolId, batch.userId, attemptId)
      : currentHead?.mcpSnapshotFileId ?? null;
    const nextVersion = currentVersion + 1;
    const backups = [...(currentHead?.backupRefs ?? [])];
    if (input.kind !== "progress_events") {
      backups.unshift({
        batchId: input.batchId,
        uploadKind: input.kind,
        uploadBytes: gzipBytes.byteLength,
        backupId: `bk_${nextVersion}_${storedSha.slice(0, 8)}`,
        version: nextVersion,
        fileId: blobFileId,
        contentSha256: storedSha,
        byteLength: storedBytes.byteLength,
        createdAt: nowIso,
        deviceId: input.deviceId,
      });
    }

    // v0.3.0 旧备份的多个长 ID 可能指向同一个实际文件。仍有引用时不得删除它。
    const retainedBackups = backups.slice(0, policy.backupRetentionCount);
    const activeFileIds = new Set(retainedBackups.map((b) => b.fileId.slice(0, 36)));
    const obsolete = new Map<string, BackupRef>();
    for (const old of backups.slice(policy.backupRetentionCount)) {
      const physicalId = old.fileId.slice(0, 36);
      if (!activeFileIds.has(physicalId)) obsolete.set(physicalId, old);
    }
    const obsoleteBytes = [...obsolete.values()].reduce(
      (total, old) => total + old.byteLength,
      0
    );
    const progressCleanup = [...absorbed].filter(([id]) => !activeFileIds.has(id.slice(0, 36)));
    const deltaBytes =
      storedBytes.byteLength -
      obsoleteBytes -
      progressCleanup.reduce((sum, [, bytes]) => sum + bytes, 0) +
      (mcpBytes?.byteLength ?? 0) -
      previousMcpBytes;
    const nextHead: SyncHeadRecord = {
      userId: batch.userId,
      schoolId: batch.schoolId,
      headVersion: nextVersion,
      manifestFileId: retainedBackups[0]?.fileId ?? null,
      contentSha256: retainedBackups[0]?.contentSha256 ?? null,
      mcpSnapshotFileId: mcpFileId,
      backupRefs: retainedBackups,
      totalStorageBytes: Math.max(0, (currentHead?.totalStorageBytes ?? 0) + deltaBytes),
      updatedAt: nowIso,
    };
    const receipt = {
      batchId: input.batchId,
      headVersion: nextVersion,
      manifestFileId: blobFileId,
      contentSha256: actualSha,
      byteLength: gzipBytes.byteLength,
      committedAt: nowIso,
      usedToday: reservation.usedAfter ?? 0,
      quotaCharged: input.kind !== "full_backup",
    };
    const stagedFiles: string[] = [];
    try {
      if (nextHead.totalStorageBytes > DEFAULT_USER_QUOTAS.maxUserStorageBytes && !auth.actor.isAdmin) {
        throw new Error("USER_STORAGE_LIMIT_EXCEEDED");
      }
      await deps.store.putPrivateBlob(blobFileId, storedBytes, batch.userId);
      stagedFiles.push(blobFileId);
      await deps.store.setSyncBatchStagingFile(input.batchId, batch.userId, blobFileId);
      if (mcpBytes && mcpFileId) {
        await deps.store.putPrivateBlob(mcpFileId, mcpBytes, batch.userId);
        stagedFiles.push(mcpFileId);
      }
      await deps.store.commitSyncBatch({
        batchId: input.batchId,
        userId: batch.userId,
        schoolId: batch.schoolId,
        head: nextHead,
        receiptJson: JSON.stringify(receipt),
      });
    } catch (err) {
      await deps.store.abortSyncBatchAndReleaseQuota(input.batchId, batch.userId, input.kind, dateKey);
      const saved = await deps.store.getSyncBatch(input.batchId);
      // 提交成功后连接中断时，不应释放额度或删除已发布的文件。
      if (saved && matchSyncBatch(saved, batch)?.outcome === "duplicate_committed" && saved.receiptJson) {
        return jsonStatus(c, apiOk(JSON.parse(saved.receiptJson), "同步提交成功"));
      }
      await Promise.allSettled(stagedFiles.map((fileId) => deps.store.deletePrivateBlob(fileId)));
      const latest = await deps.store.getSyncHead(batch.userId);
      if ((latest?.headVersion ?? 0) !== currentVersion) {
        return jsonStatus(c, conflictResponse(latest), 409);
      }
      if (err instanceof Error && err.message === "USER_STORAGE_LIMIT_EXCEEDED") {
        return jsonStatus(c, apiErr("QUOTA_EXCEEDED", "个人云端存储空间已达上限"), 413);
      }
      return jsonStatus(c, apiErr("INTERNAL_ERROR", "同步提交失败并已回滚额度"), 500);
    }

    // 统计或删除旧文件失败不能将已成功提交的批次改回 aborted，但需持久化记录待清理文件以便维护任务重试。
    const cleanupFileIds = new Set<string>();
    for (const old of obsolete.values()) cleanupFileIds.add(old.fileId);
    if (mcpBytes && currentHead?.mcpSnapshotFileId) {
      cleanupFileIds.add(currentHead.mcpSnapshotFileId);
    }
    for (const [fileId] of progressCleanup) cleanupFileIds.add(fileId);

    const cleanupNowIso = getNow().toISOString();
    const cleanupTasks = Array.from(cleanupFileIds).map(async (fileId) => {
      try {
        await deps.store.deletePrivateBlob(fileId);
      } catch {
        await deps.store
          .enqueueBlobCleanup({
            fileId,
            userId: batch.userId,
            schoolId: batch.schoolId,
            nowIso: cleanupNowIso,
          })
          .catch(() => undefined);
      }
    });
    await Promise.allSettled([
      ...cleanupTasks,
      deps.store.incrementGlobalUsageShard(batch.userId, period, {
        dbReads: 4,
        dbWrites: 4 + (deltaBytes ? 6 : 5),
        storageBytes: deltaBytes,
        bandwidthBytes: gzipBytes.byteLength,
        functionExecutions: 1,
        functionGbHours: 0.0002,
      }),
    ]);
    return jsonStatus(c, apiOk(receipt, "同步提交成功"));
  });

  // 受控文件下载（严格归属与学校校验 + 流量统计）
  app.get("/sync/download/:fileId", async (c) => {
    const schoolId = c.req.query("schoolId") || undefined;
    const auth = await requireActiveUser(c.req.raw, schoolId);
    if (!auth.ok) return jsonStatus(c, auth.response, auth.status);
    const now = getNow();
    const policy = await deps.store.getActivePolicy();
    const globalUsage = await deps.store.getAggregatedGlobalUsage(
      billingCycleKey(now),
      policy.budgetRatio
    );
    if (globalUsage.level === "block" && (!auth.actor.isAdmin || policy.adminFollowGlobalBudget)) {
      return jsonStatus(c, apiErr("UPLOAD_PAUSED", "全站流量已达月度上限，受控下载已暂停"), 503);
    }


    const fileId = c.req.param("fileId");
    const blob = await deps.store.getPrivateBlob(fileId);
    if (!blob) {
      return jsonStatus(c, apiErr("BACKUP_INVALID", "未找到对应的云端数据块"), 404);
    }
    const isOfficial = fileId.startsWith("official_");
    if (isOfficial) {
      const entries = await deps.store.listCatalog(auth.profile.schoolId, "official_bank");
      if (!entries.some(item => item.active &&
          (!item.startsAt || Date.parse(item.startsAt) <= now.getTime()) &&
          (!item.endsAt || Date.parse(item.endsAt) > now.getTime()) && item.fileId === fileId &&
          item.contentSha256 === sha256Hex(blob.bytes))) {
        return jsonStatus(c, apiErr("BACKUP_INVALID", "题库已更新或下架，请刷新目录"), 404);
      }
    }
    if (!isOfficial && blob.ownerUserId !== auth.profile.userId) {
      return jsonStatus(c, apiErr("FORBIDDEN", "无权访问其他用户的私人同步数据"), 403);
    }

    await deps.store.incrementGlobalUsageShard(auth.profile.userId, billingCycleKey(now), {
      bandwidthBytes: 4 * Math.ceil(blob.bytes.byteLength / 3),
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
    const auth = await requireActiveUser(c.req.raw, undefined, false);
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
    const auth = await requireActiveUser(c.req.raw, undefined, false);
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
    let grantMessage = parsed.data.revokeAllTokensNow
      ? "已立即撤销全部 MCP 访问令牌"
      : "已更新 MCP 权限开关";
    if (parsed.data.revokeAllTokensNow) {
      // 仅比较 revokedBefore 挡不住 refresh_token 换发的新令牌（新令牌 iat 更晚），
      // 还需撤销 Appwrite 侧对 MCP 资源的 OAuth 同意，才能让 refresh_token 一并失效。
      const authHeader = c.req.header("authorization") ?? "";
      const jwt =
        c.req.header("x-appwrite-user-jwt") ||
        (authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "");
      if (jwt) {
        const revoked = await deps.store.revokeMcpOAuthConsents(jwt).catch(() => -1);
        if (revoked < 0) grantMessage = "已撤销访问令牌，但清理 OAuth 同意失败，请重试撤销";
        else if (revoked > 0) grantMessage = `已立即撤销全部 MCP 访问令牌（清理 ${revoked} 项 OAuth 同意）`;
      }
    }
    return jsonStatus(
      c,
      apiOk(next, grantMessage)
    );
  });

  // 账号注销（可恢复状态机：先停用并吊销授权 -> 枚举清理全部私有文件与云端表 -> 删会话与 Auth -> 最后移除 profile）
  app.delete("/account/me", async (c) => {
    let actor;
    try {
      actor = await deps.resolveActor(c.req.raw, false);
    } catch {
      return jsonStatus(c, apiErr("INTERNAL_ERROR", "暂时无法验证云账号，请稍后重试"), 503);
    }
    if (!actor) {
      return jsonStatus(c, apiErr("UNAUTHENTICATED", "请先登录云账号"), 401);
    }
    const profile = await deps.store.getUserProfile(actor.userId);
    if (!profile || (profile.status !== "active" && profile.status !== "deleting")) {
      return jsonStatus(c, apiErr("INVITE_REQUIRED", "当前账号未完成邀请码激活或已停用"), 403);
    }
    const authHeader = c.req.header("authorization") ?? "";
    const userJwt =
      c.req.header("x-appwrite-user-jwt") ||
      (authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "");
    const outcome = await finalizeAccountDeletion(
      deps.store,
      profile,
      userJwt || null,
      getNow().toISOString()
    );
    if (!outcome.completed) {
      return jsonStatus(
        c,
        apiErr(
          "INTERNAL_ERROR",
          "云账号已停用并停止同步访问，部分云端数据清理遇到临时异常，请稍后重试注销"
        ),
        503
      );
    }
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
    const globalUsage = {
      ...usage,
      totals: {
        dbReads: usage.dbReads,
        dbWrites: usage.dbWrites,
        storageBytes: usage.storageBytes,
        bandwidthBytes: usage.bandwidthBytes,
        functionExecutions: usage.functionExecutions,
        functionGbHours: usage.functionGbHours,
      },
      ratios: {
        ...usage.ratios,
        storageBytes: usage.ratios.storage,
        bandwidthBytes: usage.ratios.bandwidth,
      },
    };
    return jsonStatus(c, apiOk({ active, history, globalUsage }));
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
    delete publicGuardCache.value;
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
    const byVersion = new Map<number, QuotaPolicyRecord>();
    for (const policy of await deps.store.listPolicyHistory()) {
      const existing = byVersion.get(policy.version);
      if (!existing || policy.updatedAt >= existing.updatedAt) {
        byVersion.set(policy.version, policy);
      }
    }
    const active = await deps.store.getActivePolicy();
    byVersion.set(active.version, active);
    const ordered = [...byVersion.values()].sort((a, b) => a.version - b.version);
    const current = ordered[ordered.length - 1];
    const target =
      ordered[ordered.length - 2] ??
      ({
        ...defaultQuotaPolicy(),
        version: 1,
      } as QuotaPolicyRecord);
    const nowIso = getNow().toISOString();
    const restored = {
      ...target,
      policyId: "active",
      version: current.version + 1,
      updatedBy: admin.profile.userId,
      updatedAt: nowIso,
    };
    await deps.store.savePolicy(restored);
    delete publicGuardCache.value;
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

  app.get("/admin/catalog", async (c) => {
    const admin = await requireAdmin(c.req.raw);
    if (!admin.ok) return jsonStatus(c, admin.response, admin.status);
    const schoolId = c.req.query("schoolId") || admin.profile.schoolId;
    if (schoolId !== admin.profile.schoolId) {
      return jsonStatus(c, apiErr("FORBIDDEN", "只能查看本校的内容"), 403);
    }
    const kindRaw = c.req.query("kind");
    if (kindRaw && kindRaw !== "official_bank") {
      return jsonStatus(
        c,
        apiErr("VALIDATION_ERROR", "目录接口仅管理官方题库，公告请使用 /admin/announcements"),
        400
      );
    }
    const items = await deps.store.listCatalog(schoolId, "official_bank");
    const sorted = [...items].sort((a, b) =>
      a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : 0
    );
    return jsonStatus(c, apiOk(sorted));
  });

  async function loadExistingOfficialBankQuestions(existing: CatalogItemRecord | null) {
    if (!existing?.fileId) return { ok: true as const, questions: [] };
    const blob = await deps.store.getPrivateBlob(existing.fileId);
    if (!blob) return { ok: false as const, error: "无法读取线上当前版本的题库文件，请刷新后重试" };
    const decoded = decodeOfficialBankPlainText(blob.bytes);
    if (decoded.error || decoded.text === null) {
      return { ok: false as const, error: "线上当前版本题库文件损坏，无法完成对比" };
    }
    const parsed = parseNormalizedOfficialQuestions(decoded.text);
    if (parsed.error) {
      return { ok: false as const, error: `线上当前版本题库解析失败：${parsed.error}` };
    }
    return { ok: true as const, questions: parsed.questions };
  }

  app.post("/admin/catalog/:itemId/diff", async (c) => {
    const admin = await requireAdmin(c.req.raw);
    if (!admin.ok) return jsonStatus(c, admin.response, admin.status);
    const parsed = DiffCatalogItemSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      return jsonStatus(c, apiErr("VALIDATION_ERROR", "官方题库校验参数无效"), 400);
    }
    if (parsed.data.schoolId !== admin.profile.schoolId) {
      return jsonStatus(c, apiErr("FORBIDDEN", "只能管理本校的内容"), 403);
    }
    const itemId = c.req.param("itemId").trim();
    const existing = await deps.store.getCatalogItem(itemId);
    if (!existing || existing.kind !== "official_bank") {
      return jsonStatus(c, apiErr("VALIDATION_ERROR", "待比对的官方题库不存在"), 404);
    }
    if (existing.schoolId !== parsed.data.schoolId) {
      return jsonStatus(c, apiErr("VALIDATION_ERROR", "该内容不属于当前学校"), 400);
    }
    const rawExternalUrl =
      parsed.data.externalUrl === undefined
        ? (existing.externalUrl ?? null)
        : (parsed.data.externalUrl?.trim() || null);
    const externalUrlError = validateSafeExternalBankUrl(rawExternalUrl);
    if (externalUrlError) {
      return jsonStatus(c, apiErr("VALIDATION_ERROR", externalUrlError), 400);
    }
    const prevLoaded = await loadExistingOfficialBankQuestions(existing);
    if (!prevLoaded.ok) {
      return jsonStatus(c, apiErr("INTERNAL_ERROR", prevLoaded.error), 503);
    }

    let nextQuestions: ReturnType<typeof parseNormalizedOfficialQuestions>["questions"] | null = null;
    let nextMissingSourceIdCount = 0;
    if (parsed.data.payloadGzipBase64) {
      const bytes = Buffer.from(parsed.data.payloadGzipBase64, "base64");
      if (bytes.length < 2 || bytes[0] !== 0x1f || bytes[1] !== 0x8b) {
        return jsonStatus(c, apiErr("VALIDATION_ERROR", "题库文件必须使用 gzip 压缩"), 400);
      }
      const decoded = decodeOfficialBankPlainText(bytes);
      if (decoded.error || decoded.text === null) {
        return jsonStatus(c, apiErr("VALIDATION_ERROR", decoded.error ?? "题库内容无效"), 400);
      }
      const nextParsed = parseNormalizedOfficialQuestions(decoded.text);
      if (nextParsed.error) {
        return jsonStatus(c, apiErr("VALIDATION_ERROR", nextParsed.error), 400);
      }
      nextQuestions = nextParsed.questions;
      nextMissingSourceIdCount = nextParsed.missingSourceIdCount;
    }

    const diff = diffOfficialBanks({
      prevMeta: {
        title: existing.title,
        summary: existing.summary ?? "",
        externalUrl: existing.externalUrl ?? null,
      },
      nextMeta: {
        title: parsed.data.title,
        summary: parsed.data.summary,
        externalUrl: rawExternalUrl,
      },
      prevQuestions: prevLoaded.questions,
      nextQuestions,
      nextMissingSourceIdCount,
    });

    return jsonStatus(
      c,
      apiOk(
        {
          itemId: existing.itemId,
          currentVersion: existing.version,
          diff,
        },
        diff.hasAnyChange
          ? "已完成变更对比"
          : `当前提交与线上 v${existing.version} 完全一致，无需重复上传`
      )
    );
  });

  app.post("/admin/catalog", async (c) => {
    const admin = await requireAdmin(c.req.raw);
    if (!admin.ok) return jsonStatus(c, admin.response, admin.status);
    const parsed = PublishCatalogItemSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      return jsonStatus(c, apiErr("VALIDATION_ERROR", "官方题库参数无效"), 400);
    }
    if (parsed.data.schoolId !== admin.profile.schoolId) {
      return jsonStatus(c, apiErr("FORBIDDEN", "只能管理本校的内容"), 403);
    }
    const existing = parsed.data.itemId
      ? await deps.store.getCatalogItem(parsed.data.itemId)
      : null;
    if (existing && existing.schoolId !== parsed.data.schoolId) {
      return jsonStatus(c, apiErr("VALIDATION_ERROR", "该内容不属于当前学校"), 400);
    }
    if (existing && existing.kind !== parsed.data.kind) {
      return jsonStatus(c, apiErr("VALIDATION_ERROR", "该内容类型与发布类型不一致"), 400);
    }
    const startsAt = parsed.data.startsAt === undefined ? existing?.startsAt ?? null : parsed.data.startsAt;
    const endsAt = parsed.data.endsAt === undefined ? existing?.endsAt ?? null : parsed.data.endsAt;
    if (startsAt && endsAt && Date.parse(startsAt) >= Date.parse(endsAt)) {
      return jsonStatus(c, apiErr("VALIDATION_ERROR", "结束时间必须晚于开始时间"), 400);
    }
    const rawExternalUrl =
      parsed.data.externalUrl === undefined
        ? (existing?.externalUrl ?? null)
        : (parsed.data.externalUrl?.trim() || null);
    const externalUrlError = validateSafeExternalBankUrl(rawExternalUrl);
    if (externalUrlError) {
      return jsonStatus(c, apiErr("VALIDATION_ERROR", externalUrlError), 400);
    }
    const nowIso = getNow().toISOString();
    const itemId = parsed.data.itemId || `cat_${randomUUID().slice(0, 12)}`;
    const previousFileId = existing?.fileId ?? null;
    let fileId: string | null = previousFileId;
    let resolvedSha256: string | null =
      existing?.contentSha256 ?? parsed.data.contentSha256 ?? null;
    let questionCount: number | null = existing?.questionCount ?? null;
    let byteLength: number | null = existing?.byteLength ?? null;
    if (!fileId && !parsed.data.payloadGzipBase64) {
      return jsonStatus(c, apiErr("VALIDATION_ERROR", "请提供题库文件"), 400);
    }

    let incomingBytes: Buffer | null = null;
    let incomingText: string | null = null;
    let incomingCount: number | null = null;
    let incomingSha: string | null = null;
    if (parsed.data.payloadGzipBase64) {
      const bytes = Buffer.from(parsed.data.payloadGzipBase64, "base64");
      if (bytes.length < 2 || bytes[0] !== 0x1f || bytes[1] !== 0x8b) {
        return jsonStatus(c, apiErr("VALIDATION_ERROR", "题库文件必须使用 gzip 压缩"), 400);
      }
      const payloadCheck = validateOfficialBankPayload(bytes);
      if (payloadCheck.error || payloadCheck.text === null) {
        return jsonStatus(c, apiErr("VALIDATION_ERROR", payloadCheck.error ?? "题库内容无效"), 400);
      }
      const sha = sha256Hex(bytes);
      if (parsed.data.contentSha256 && parsed.data.contentSha256 !== sha) {
        return jsonStatus(c, apiErr("VALIDATION_ERROR", "官方题库内容 SHA-256 与声明不一致"), 400);
      }
      incomingBytes = bytes;
      incomingText = payloadCheck.text;
      incomingCount = payloadCheck.count;
      incomingSha = sha;
    }

    let reusedExistingBlob = false;
    let auditDiffSummary: Record<string, unknown> | undefined;
    if (existing) {
      const prevLoaded = await loadExistingOfficialBankQuestions(existing);
      if (!prevLoaded.ok) {
        return jsonStatus(c, apiErr("INTERNAL_ERROR", prevLoaded.error), 503);
      }
      const nextParsed = incomingText !== null ? parseNormalizedOfficialQuestions(incomingText) : null;
      if (nextParsed?.error) {
        return jsonStatus(c, apiErr("VALIDATION_ERROR", nextParsed.error), 400);
      }
      const diff = diffOfficialBanks({
        prevMeta: {
          title: existing.title,
          summary: existing.summary ?? "",
          externalUrl: existing.externalUrl ?? null,
        },
        nextMeta: {
          title: parsed.data.title,
          summary: parsed.data.summary,
          externalUrl: rawExternalUrl,
        },
        prevQuestions: prevLoaded.questions,
        nextQuestions: nextParsed ? nextParsed.questions : null,
        nextMissingSourceIdCount: nextParsed?.missingSourceIdCount ?? 0,
      });
      const scheduleOrActiveChanged =
        existing.active !== parsed.data.active ||
        (existing.startsAt ?? null) !== (startsAt ?? null) ||
        (existing.endsAt ?? null) !== (endsAt ?? null);
      if (!diff.hasAnyChange && !scheduleOrActiveChanged) {
        return jsonStatus(
          c,
          apiErr(
            "VALIDATION_ERROR",
            `当前内容与线上 v${existing.version} 完全一致，无需重复上传`
          ),
          400
        );
      }
      auditDiffSummary = {
        metadataChanged: diff.metadataChanges.map((item) => item.field),
        contentChanged: diff.contentChanged,
        orderChanged: diff.orderChanged,
        added: diff.summary.addedCount,
        modified: diff.summary.modifiedCount,
        removed: diff.summary.removedCount,
        moved: diff.summary.movedCount,
      };
      if (incomingBytes && !diff.contentChanged && previousFileId) {
        reusedExistingBlob = true;
      }
    }

    if (incomingBytes && incomingSha && incomingCount !== null && !reusedExistingBlob) {
      resolvedSha256 = incomingSha;
      questionCount = incomingCount;
      byteLength = incomingBytes.byteLength;
      const prefix = officialFilePrefix(parsed.data.schoolId);
      fileId = `${prefix}${incomingSha.slice(0, 36 - prefix.length)}`;
      await deps.store.putPrivateBlob(fileId, incomingBytes, "official");
    }

    const item: CatalogItemRecord = {
      itemId,
      schoolId: parsed.data.schoolId,
      kind: parsed.data.kind,
      version: existing ? existing.version + 1 : 1,
      title: parsed.data.title,
      summary: parsed.data.summary,
      active: parsed.data.active,
      startsAt,
      endsAt,
      fileId,
      contentSha256: resolvedSha256,
      questionCount,
      byteLength,
      externalUrl: rawExternalUrl,
      updatedBy: admin.profile.userId,
      updatedAt: nowIso,
    };
    const committed = await deps.store.commitOfficialBankChange(existing, item, {
      logId: `aud_${randomUUID().slice(0, 16)}`,
      operatorId: admin.profile.userId,
      action: "PUBLISH_CATALOG",
      target: itemId,
      beforeJson: existing
        ? JSON.stringify({
            kind: existing.kind,
            title: existing.title,
            active: existing.active,
          })
        : null,
      afterJson: JSON.stringify({
        kind: item.kind,
        title: item.title,
        active: item.active,
        ...(auditDiffSummary ? { diff: auditDiffSummary } : {}),
      }),
      createdAt: nowIso,
    }).then(() => true, () => false);
    if (!committed) {
      return jsonStatus(c, apiErr("INTERNAL_ERROR", "未能确认题库发布结果，请刷新目录后重试"), 503);
    }
    // 仅在事务提交成功且确认没有其他引用（含已下架的题库）后清理旧文件。
    if (previousFileId && fileId && previousFileId !== fileId) {
      const remaining = await deps.store.listCatalog(item.schoolId, "official_bank").catch(() => null);
      if (remaining && !remaining.some((other) => other.fileId === previousFileId)) {
        await deps.store.deletePrivateBlob(previousFileId).catch(() => undefined);
      }
    }
    const successMsg = !existing
      ? "发布成功"
      : reusedExistingBlob
        ? `题目内容无变化，已沿用原文件并更新题库信息至 v${item.version}`
        : `更新成功（v${item.version}）`;
    return jsonStatus(c, apiOk(item, successMsg));
  });

  app.post("/admin/catalog/:itemId/active", async (c) => {
    const admin = await requireAdmin(c.req.raw);
    if (!admin.ok) return jsonStatus(c, admin.response, admin.status);
    const parsed = ToggleCatalogActiveSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      return jsonStatus(c, apiErr("VALIDATION_ERROR", "上下架参数无效"), 400);
    }
    const itemId = c.req.param("itemId");
    const existing = await deps.store.getCatalogItem(itemId);
    if (!existing) {
      return jsonStatus(c, apiErr("VALIDATION_ERROR", "内容不存在"), 404);
    }
    if (existing.kind !== "official_bank") {
      return jsonStatus(
        c,
        apiErr("VALIDATION_ERROR", "目录接口仅管理官方题库，公告请使用 /admin/announcements"),
        400
      );
    }
    if (existing.schoolId !== admin.profile.schoolId) {
      return jsonStatus(c, apiErr("FORBIDDEN", "只能管理本校的内容"), 403);
    }
    const nowIso = getNow().toISOString();
    const updated: CatalogItemRecord = {
      ...existing,
      active: parsed.data.active,
      updatedBy: admin.profile.userId,
      updatedAt: nowIso,
    };
    const committed = await deps.store.commitOfficialBankChange(existing, updated, {
      logId: `aud_${randomUUID().slice(0, 16)}`,
      operatorId: admin.profile.userId,
      action: "SET_CATALOG_ACTIVE",
      target: itemId,
      beforeJson: JSON.stringify({ active: existing.active }),
      afterJson: JSON.stringify({ active: updated.active }),
      createdAt: nowIso,
    }).then(() => true, () => false);
    if (!committed) {
      return jsonStatus(c, apiErr("INTERNAL_ERROR", "未能确认题库上下架结果，请刷新目录后重试"), 503);
    }
    return jsonStatus(c, apiOk(updated, updated.active ? "已重新上架" : "已下架"));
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

async function finalizeAccountDeletion(
  store: CloudStore,
  profile: UserProfileRecord,
  userJwt: string | null,
  nowIso: string
): Promise<{ completed: boolean; failedBlobs: number }> {
  // 1. 立即切为 deleting，阻断一切后续同步、下载与 MCP 读取，但允许幂等重试注销
  if (profile.status !== "deleting") {
    await store.updateUserProfile(profile.userId, { status: "deleting" });
  }
  await store.upsertMcpGrant({
    userId: profile.userId,
    schoolId: profile.schoolId,
    revokedBefore: nowIso,
    allowStudy: false,
    allowSchedule: false,
    allowExams: false,
    allowTasks: false,
    allowCountdowns: false,
    updatedAt: nowIso,
  });
  if (userJwt) {
    await store.revokeMcpOAuthConsents(userJwt).catch(() => undefined);
  }

  // 2. 收集并幂等删除全部归属该用户的云端私有文件（含 head、batches 与存储桶归属枚举）
  const files = new Map<string, string>();
  const remember = (id?: string | null) => {
    if (id) files.set(id.slice(0, 36), id);
  };
  const head = await store.getSyncHead(profile.userId);
  remember(head?.manifestFileId);
  remember(head?.mcpSnapshotFileId);
  for (const ref of head?.backupRefs ?? []) remember(ref.fileId);
  const batches = await store.listSyncBatchesForUser(profile.userId, profile.schoolId);
  for (const batch of batches) {
    remember(batch.stagingFileId);
    if (batch.kind === "progress_events" && batch.receiptJson) {
      try {
        const fileId = JSON.parse(batch.receiptJson).manifestFileId;
        if (typeof fileId === "string") remember(fileId);
      } catch {
        // 早期回执可能无法解析，仍按暂存记录与存储归属枚举清理
      }
    }
  }
  const ownedFiles = await store.listPrivateBlobIdsForUser(profile.userId);
  for (const fileId of ownedFiles) remember(fileId);

  let failedBlobs = 0;
  for (const fileId of files.values()) {
    try {
      await store.deletePrivateBlob(fileId);
    } catch {
      failedBlobs += 1;
      await store
        .enqueueBlobCleanup({
          fileId,
          userId: profile.userId,
          schoolId: profile.schoolId,
          nowIso,
        })
        .catch(() => undefined);
    }
  }
  if (failedBlobs > 0) {
    return { completed: false, failedBlobs };
  }

  // 3. 清理云端业务表行（若此处任一步失败，Auth 仍有效，用户或维护任务均可安全重入）
  try {
    await store.deleteSyncHead(profile.userId);
    await store.deleteUserSyncBatches(profile.userId, profile.schoolId);
    await store.deleteMcpGrant(profile.userId);
    await store.deleteUserDailyUsage(profile.userId);
  } catch {
    return { completed: false, failedBlobs: 0 };
  }

  // 4. 所有私有数据清理完毕后，注销会话与 Auth，最后移除处于 deleting 状态的 profile
  try {
    await store.deleteAllUserSessions(profile.userId).catch(() => undefined);
    await store.deleteAuthUser(profile.userId);
    await store.deleteUserProfile(profile.userId);
  } catch {
    return { completed: false, failedBlobs: 0 };
  }
  return { completed: true, failedBlobs: 0 };
}

/** 定时维护任务（释放超时暂存批次、重试失败文件清理、收尾半注销账号，并清理过期的幂等/额度/审计记录）。 */
export async function runScheduledMaintenance(store: CloudStore, now: Date = new Date()) {
  const nowIso = now.toISOString();
  const cutoffIso = new Date(now.getTime() - 30 * 60 * 1000).toISOString();
  const orphans = await store.listOrphanPendingBatches(cutoffIso);
  let released = 0;
  for (const batch of orphans) {
    await store.abortSyncBatchAndReleaseQuota(
      batch.batchId,
      batch.userId,
      batch.kind as "full_backup" | "record_delta" | "progress_events",
      beijingDateKey(new Date(batch.createdAt))
    );
    const current = await store.getSyncBatch(batch.batchId);
    if (current?.status !== "aborted" || current.createdAt !== batch.createdAt) continue;
    if (batch.stagingFileId) {
      try {
        await store.deletePrivateBlob(batch.stagingFileId);
      } catch {
        await store
          .enqueueBlobCleanup({
            fileId: batch.stagingFileId,
            userId: batch.userId,
            schoolId: batch.schoolId,
            nowIso,
          })
          .catch(() => undefined);
      }
    }
    released += 1;
  }

  // 重试此前清理失败的孤儿私有文件
  const pendingCleanups = await store.listPendingBlobCleanups(100);
  let retriedBlobCleanups = 0;
  for (const task of pendingCleanups) {
    if (!task.stagingFileId) {
      await store.completeBlobCleanup(task.batchId).catch(() => undefined);
      continue;
    }
    try {
      await store.deletePrivateBlob(task.stagingFileId);
      await store.completeBlobCleanup(task.batchId);
      retriedBlobCleanups += 1;
    } catch {
      // 保留待清理记录供下一次维护继续重试
    }
  }

  // 收尾处于 deleting 状态的半注销账号
  const deletingProfiles = await store.listDeletingUserProfiles(50);
  let finalizedDeletions = 0;
  for (const profile of deletingProfiles) {
    const res = await finalizeAccountDeletion(store, profile, null, nowIso).catch(() => ({
      completed: false,
      failedBlobs: 0,
    }));
    if (res.completed) finalizedDeletions += 1;
  }

  const dayMs = 24 * 60 * 60 * 1000;
  const cleaned = await store.cleanupOperationalRecords({
    batchBeforeIso: new Date(now.getTime() - 30 * dayMs).toISOString(),
    usageBeforeDate: beijingDateKey(new Date(now.getTime() - 90 * dayMs)),
    auditBeforeIso: new Date(now.getTime() - 365 * dayMs).toISOString(),
  });
  return {
    releasedOrphans: released,
    retriedBlobCleanups,
    finalizedDeletions,
    cleanedBatches: cleaned.batches,
    cleanedUsageRows: cleaned.userDailyUsage,
    cleanedAuditLogs: cleaned.auditLogs,
    checkedAt: nowIso,
  };
}
