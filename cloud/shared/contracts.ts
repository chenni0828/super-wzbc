import { z } from "zod";

export type ApiCode =
  | "OK"
  | "EMPTY"
  | "NOT_IMPLEMENTED"
  | "UNAUTHENTICATED"
  | "SESSION_EXPIRED"
  | "VALIDATION_ERROR"
  | "INTERNAL_ERROR"
  | "QUOTA_EXCEEDED"
  | "UPLOAD_PAUSED"
  | "VERSION_CONFLICT"
  | "SCHOOL_MISMATCH"
  | "BACKUP_INVALID"
  | "SYNC_BATCH_PENDING"
  | "INVITE_REQUIRED"
  | "INVITE_INVALID"
  | "MFA_REQUIRED"
  | "FORBIDDEN";

export interface ApiResponse<T> {
  ok: boolean;
  code: ApiCode;
  message: string;
  data: T | null;
}

export function apiOk<T>(data: T, message = "操作成功"): ApiResponse<T> {
  return { ok: true, code: "OK", message, data };
}

export function apiErr<T = null>(
  code: ApiCode,
  message: string,
  data: T | null = null
): ApiResponse<T> {
  return { ok: false, code, message, data };
}

/**
 * 严格隐私黑名单字段（出现任意键名或嵌套键名直接拒绝上传，防止校园凭证误上云）。
 */
export const FORBIDDEN_UPLOAD_KEYS = new Set([
  "password",
  "passwd",
  "cookie",
  "cookies",
  "set_cookie",
  "session_secret",
  "sessionid",
  "jsessionid",
  "token",
  "access_token",
  "refresh_token",
  "auth_header",
  "authorization",
  "account_key",
  "campus_account_hash",
  "account_identifier",
  "student_id",
  "xh",
  "action_url",
  "room_label",
  "custom_room_alias",
  "room",
  "recharge_records",
  "electricity_recharge_records",
  "seat_id",
  "seat_reserve_token",
  "raw_response",
  "diagnostic_log",
  "webview_cache",
]);

const normalizeForbiddenUploadKey = (key: string) =>
  key.toLowerCase().replace(/[^a-z0-9]/g, "");

const FORBIDDEN_UPLOAD_KEYS_COMPACT = new Set(
  [...FORBIDDEN_UPLOAD_KEYS].map(normalizeForbiddenUploadKey)
);

/** 递归扫描任意上传 JSON 对象，拦截任何敏感键名或疑似 Cookie/Bearer 凭证串。 */
export function findForbiddenUploadViolation(
  value: unknown,
  path = "$"
): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "string") {
    if (/(?:JSESSIONID|route=|cx_p_token=|PHPSESSID=|Bearer\s+[A-Za-z0-9._-]{20,})/i.test(value)) {
      return `字段 ${path} 包含疑似会话凭证或 Token 片段`;
    }
    return null;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      const hit = findForbiddenUploadViolation(value[i], `${path}[${i}]`);
      if (hit) return hit;
    }
    return null;
  }
  if (typeof value === "object") {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (FORBIDDEN_UPLOAD_KEYS_COMPACT.has(normalizeForbiddenUploadKey(k))) {
        return `包含禁止上传的敏感字段：${path}.${k}`;
      }
      const hit = findForbiddenUploadViolation(v, `${path}.${k}`);
      if (hit) return hit;
    }
  }
  return null;
}

// ============================================================================
// Zod Request Schemas (Strict Whitelist — .strict() rejects unknown fields!)
// ============================================================================

export const RegisterWithInviteSchema = z
  .object({
    inviteCode: z.string().min(4).max(64),
    email: z.string().email().max(160),
    password: z.string().min(8).max(128),
    displayName: z.string().trim().min(1).max(40).optional(),
  })
  .strict();

export const SyncKindSchema = z.enum(["full_backup", "record_delta", "progress_events"]);

export const SyncCommitRequestSchema = z
  .object({
    batchId: z.string().min(8).max(64),
    deviceId: z.string().min(6).max(64),
    schoolId: z.string().min(2).max(32),
    kind: SyncKindSchema,
    recordDeltaVersion: z.literal(1).optional(),
    baseVersion: z.number().int().min(0),
    contentSha256: z.string().regex(/^[a-f0-9]{64}$/),
    byteLength: z.number().int().min(1).max(2 * 1024 * 1024),
    /** 是否与上次版本内容摘要一致（客户端无变更时可跳过，服务端二次核对） */
    chunkRefs: z.array(z.string().min(1).max(128)).max(64).default([]),
    /** base64 编码的 gzip 载荷（或单次 JSON 文本直传，受 2MB 上限约束） */
    payloadGzipBase64: z.string().min(4),
    /** 预计算的脱敏 MCP 摘要（仅允许白名单结构，可选） */
    mcpSnapshot: z
      .object({
        generatedAt: z.string(),
        truncated: z.boolean().optional(),
        study: z.record(z.unknown()).optional(),
        schedule: z.record(z.unknown()).optional(),
        exams: z.record(z.unknown()).optional(),
        tasks: z.record(z.unknown()).optional(),
        countdowns: z.record(z.unknown()).optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

const LearningEventPayloadItemSchema = z
  .object({
    eventId: z.string().min(1).max(128),
    deviceId: z.string().min(1).max(128).nullable().optional(),
    bankId: z.string().min(1).max(128),
    questionId: z.string().min(1).max(128),
    eventType: z.enum([
      "answer",
      "attempt",
      "revoke",
      "favorite_set",
      "wrong_dismiss",
      "bank_progress_reset",
    ]),
    targetEventId: z.string().min(1).max(128).nullable().optional(),
    sourceMode: z.string().min(1).max(64).nullable().optional(),
    rating: z.number().int().min(0).max(5).nullable().optional(),
    result: z
      .enum(["correct", "wrong", "unknown", "partial"])
      .nullable()
      .optional(),
    boolValue: z.boolean().nullable().optional(),
    occurredAt: z
      .string()
      .min(1)
      .max(64)
      .refine((value) => !Number.isNaN(Date.parse(value)), "学习事件时间格式无效"),
  })
  .strict();

export const ProgressEventsPayloadSchema = z
  .object({
    kind: z.literal("progress_events"),
    schemaVersion: z.literal(1),
    schoolId: z.string().min(2).max(32),
    deviceId: z.string().min(1).max(128),
    events: z.array(LearningEventPayloadItemSchema).max(500),
  })
  .strict();

export const CreateInviteBatchSchema = z
  .object({
    schoolId: z.string().min(2).max(32),
    count: z.number().int().min(1).max(50).default(1),
    maxUses: z.number().int().min(1).max(100).default(1),
    expiresInDays: z.number().int().min(1).max(365).default(30),
    prefix: z.string().min(2).max(6).default("WZBC"),
    note: z.string().max(120).default(""),
  })
  .strict();

export const UpdateQuotaPolicySchema = z
  .object({
    writePaused: z.boolean().optional(),
    normalFullDaily: z.number().int().min(0).max(50).optional(),
    normalProgressDaily: z.number().int().min(0).max(100).optional(),
    normalMcpDaily: z.number().int().min(0).max(500).optional(),
    adminBypassPersonalQuota: z.boolean().optional(),
    adminFollowGlobalBudget: z.boolean().optional(),
    backupRetentionCount: z.number().int().min(1).max(3).optional(),
    maxChunkBytes: z.number().int().min(65536).max(2 * 1024 * 1024).optional(),
    budgetRatio: z.number().min(0.1).max(1.0).optional(),
  })
  .strict();

export const UpdateMcpGrantSchema = z
  .object({
    allowStudy: z.boolean().optional(),
    allowSchedule: z.boolean().optional(),
    allowExams: z.boolean().optional(),
    allowTasks: z.boolean().optional(),
    allowCountdowns: z.boolean().optional(),
    revokeAllTokensNow: z.boolean().optional(),
  })
  .strict();

export const PublishCatalogItemSchema = z
  .object({
    itemId: z.string().min(2).max(64).optional(),
    schoolId: z.string().min(2).max(32),
    kind: z.literal("official_bank"),
    title: z.string().trim().min(1).max(120),
    summary: z.string().trim().max(500).default(""),
    active: z.boolean().default(true),
    startsAt: z.string().datetime({ offset: true }).nullable().optional(),
    endsAt: z.string().datetime({ offset: true }).nullable().optional(),
    payloadGzipBase64: z.string().optional(),
    contentSha256: z.string().optional(),
    externalUrl: z.string().trim().max(500).nullable().optional(),
  })
  .strict();

export const DiffCatalogItemSchema = z
  .object({
    schoolId: z.string().min(2).max(32),
    title: z.string().trim().min(1).max(120),
    summary: z.string().trim().max(500).default(""),
    externalUrl: z.string().trim().max(500).nullable().optional(),
    payloadGzipBase64: z.string().optional(),
  })
  .strict();

export const ToggleCatalogActiveSchema = z
  .object({
    active: z.boolean(),
  })
  .strict();

export interface PublicOfficialBankItem {
  itemId: string;
  schoolId: string;
  version: number;
  title: string;
  summary: string;
  fileId: string | null;
  contentSha256: string | null;
  questionCount: number | null;
  byteLength: number | null;
  externalUrl: string | null;
  updatedAt: string;
}

export interface PublicOfficialBankFeed {
  schoolId: string;
  revision: number;
  updatedAt: string;
  items: PublicOfficialBankItem[];
}
