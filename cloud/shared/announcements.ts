/**
 * 全员公告系统共用领域层（纯 TypeScript，零 Node / React / Appwrite 依赖）。
 * 供 Core API 服务端、React 前端与自动化测试共同复用。
 */

export const ANNOUNCEMENT_TITLE_MAX_LEN = 120;
export const ANNOUNCEMENT_BODY_MAX_LEN = 500;
export const ANNOUNCEMENT_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
export const MAX_ANNOUNCEMENT_RECORD_JSON_BYTES = 16 * 1024;
export const MAX_ANNOUNCEMENT_FEED_JSON_BYTES = 256 * 1024;
export const SHANGHAI_OFFSET_MS = 8 * 60 * 60 * 1000;

export const ANNOUNCEMENT_ID_REGEX = /^ann_[A-Za-z0-9_-]{1,32}$/;
export const ANNOUNCEMENT_MUTATION_ID_REGEX = /^[A-Za-z0-9][A-Za-z0-9._:-]{3,63}$/;
export const ANNOUNCEMENT_SCHOOL_ID_REGEX = /^[A-Za-z0-9][A-Za-z0-9_-]{1,31}$/;

export interface AnnouncementDraft {
  title: string;
  body: string;
  important: boolean;
  startsAt: string | null;
  endsAt: string | null;
}

export interface AnnouncementRelease {
  title: string;
  body: string;
  important: boolean;
  publishedAt: string;
  endsAt: string | null;
}

export interface AnnouncementAdminView {
  id: string;
  schoolId: string;
  revision: number;
  withdrawn: boolean;
  draft: AnnouncementDraft | null;
  published: AnnouncementRelease | null;
  scheduled: AnnouncementRelease | null;
  updatedAt: string;
}

export interface AnnouncementRecord extends AnnouncementAdminView {
  lastMutationId: string | null;
  updatedBy: string;
}

export interface PublicAnnouncement {
  id: string;
  title: string;
  body: string;
  important: boolean;
  publishedAt: string;
  endsAt: string | null;
}

export interface PublicFeed {
  schoolId: string;
  items: PublicAnnouncement[];
}

export interface AnnouncementFeedEntry {
  id: string;
  published: AnnouncementRelease | null;
  scheduled: AnnouncementRelease | null;
}

export type AnnouncementStatus =
  | "draft"
  | "scheduled"
  | "active"
  | "expired"
  | "withdrawn";

export interface DerivedAnnouncementState {
  status: AnnouncementStatus;
  /** 展示中且同时存在尚未生效的定时更新 */
  hasPendingUpdate: boolean;
  /** 已有公开/定时/过期版本的同时，还保留着尚未发布的草稿修改 */
  hasUnpublishedChanges: boolean;
  /** 当前对用户实际可见的版本（仅 status === "active" 时非空） */
  visibleRelease: AnnouncementRelease | null;
  /** 尚未到点的未来定时版本 */
  futureScheduled: AnnouncementRelease | null;
}

export type AnnouncementMutationAction =
  | "save_draft"
  | "publish_now"
  | "publish_scheduled"
  | "withdraw"
  | "discard_draft"
  | "cancel_scheduled";

export interface AnnouncementMutationInput {
  id: string;
  schoolId: string;
  expectedRevision: number;
  mutationId: string;
  action: AnnouncementMutationAction;
  title?: string;
  body?: string;
  important?: boolean;
  startsAt?: string | null;
  endsAt?: string | null;
}

export type AnnouncementMutationErrorCode =
  | "VALIDATION_ERROR"
  | "VERSION_CONFLICT"
  | "FORBIDDEN"
  | "NOT_FOUND";

export type AnnouncementMutationResult =
  | {
      ok: true;
      idempotent: boolean;
      record: AnnouncementRecord;
      feedChanged: boolean;
    }
  | {
      ok: false;
      code: AnnouncementMutationErrorCode;
      message: string;
      current?: AnnouncementAdminView | null;
    };

// ============================================================================
// 标识生成、文本归一化与严格 ISO / 北京时间工具
// ============================================================================

export function createAnnouncementId(): string {
  const hex = randomHex32();
  return `ann_${hex}`;
}

export function createAnnouncementMutationId(): string {
  return `mut_${randomHex32()}`;
}

function randomHex32(): string {
  const cryptoObj = typeof globalThis !== "undefined" ? globalThis.crypto : undefined;
  if (cryptoObj && typeof cryptoObj.randomUUID === "function") {
    return cryptoObj.randomUUID().replace(/-/g, "").toLowerCase();
  }
  if (cryptoObj && typeof cryptoObj.getRandomValues === "function") {
    const bytes = new Uint8Array(16);
    cryptoObj.getRandomValues(bytes);
    return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  }
  let out = "";
  for (let i = 0; i < 32; i++) {
    out += Math.floor(Math.random() * 16).toString(16);
  }
  return out;
}

export function isValidAnnouncementId(id: unknown): id is string {
  return typeof id === "string" && ANNOUNCEMENT_ID_REGEX.test(id);
}

export function isValidMutationId(id: unknown): id is string {
  return typeof id === "string" && ANNOUNCEMENT_MUTATION_ID_REGEX.test(id);
}

export function isValidSchoolId(schoolId: unknown): schoolId is string {
  return typeof schoolId === "string" && ANNOUNCEMENT_SCHOOL_ID_REGEX.test(schoolId);
}

/** 规范化标题：统一换行符为空格并去除首尾无用空白。 */
export function normalizeAnnouncementTitle(raw: string): string {
  return raw.replace(/\r\n?|\n/g, " ").trim();
}

/** 规范化正文：保留内部换行（统一为 `\n`），仅去除首尾无用空白。 */
export function normalizeAnnouncementBody(raw: string): string {
  return raw.replace(/\r\n?/g, "\n").trim();
}

export function utf8ByteLength(text: string): number {
  if (typeof TextEncoder !== "undefined") {
    return new TextEncoder().encode(text).byteLength;
  }
  let bytes = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff) {
      bytes += 4;
      i += 1;
    } else bytes += 3;
  }
  return bytes;
}

function daysInMonth(year: number, month: number): number {
  if (month === 2) {
    const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
    return leap ? 29 : 28;
  }
  return [0, 31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month] ?? 0;
}

const STRICT_ISO_WITH_TZ_REGEX =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(Z|([+-])(\d{2}):(\d{2}))$/;

/**
 * 严格解析带显式时区偏移（`Z` 或 `±HH:MM`）的 ISO 时间字符串。
 * 拒绝缺时区、非法日历日期（如 2 月 30 日）或越界时分秒。
 */
export function parseIsoTimestampMs(raw: unknown): number | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  const match = STRICT_ISO_WITH_TZ_REGEX.exec(trimmed);
  if (!match) return null;

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = match[6] !== undefined ? Number(match[6]) : 0;
  if (month < 1 || month > 12) return null;
  if (day < 1 || day > daysInMonth(year, month)) return null;
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59 || second < 0 || second > 59) {
    return null;
  }
  if (match[8] !== "Z") {
    const tzHour = Number(match[10]);
    const tzMinute = Number(match[11]);
    if (tzHour > 23 || tzMinute > 59) return null;
  }

  const ms = Date.parse(trimmed);
  return Number.isFinite(ms) ? ms : null;
}

export function normalizeIsoTimestamp(raw: unknown): string | null {
  const ms = parseIsoTimestampMs(raw);
  return ms === null ? null : new Date(ms).toISOString();
}

const DATETIME_LOCAL_REGEX = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/;

/** 将 ISO 时间转换为北京时区（+08:00）`datetime-local` 输入值（`YYYY-MM-DDTHH:mm`）。 */
export function isoToBeijingDateTimeLocal(iso: string | null | undefined): string {
  const ms = parseIsoTimestampMs(iso);
  if (ms === null) return "";
  const shifted = new Date(ms + SHANGHAI_OFFSET_MS);
  const y = String(shifted.getUTCFullYear()).padStart(4, "0");
  const m = String(shifted.getUTCMonth() + 1).padStart(2, "0");
  const d = String(shifted.getUTCDate()).padStart(2, "0");
  const hh = String(shifted.getUTCHours()).padStart(2, "0");
  const mm = String(shifted.getUTCMinutes()).padStart(2, "0");
  return `${y}-${m}-${d}T${hh}:${mm}`;
}

/** 将界面 `datetime-local` 输入显式按北京时间 `+08:00` 转为带时区 ISO，不依赖设备本地时区。 */
export function beijingDateTimeLocalToIso(localValue: string | null | undefined): string | null {
  if (!localValue) return null;
  const trimmed = localValue.trim();
  if (!trimmed) return null;
  const match = DATETIME_LOCAL_REGEX.exec(trimmed);
  if (!match) return null;
  const sec = match[6] ?? "00";
  const withOffset = `${match[1]}-${match[2]}-${match[3]}T${match[4]}:${match[5]}:${sec}+08:00`;
  return normalizeIsoTimestamp(withOffset);
}

/** 按北京时间（UTC+8）格式化显示 `YYYY-MM-DD HH:mm` 或同年简写 `MM-DD HH:mm`。 */
export function formatBeijingDateTime(
  iso: string | null | undefined,
  options?: { includeYear?: boolean; nowMs?: number }
): string {
  const ms = parseIsoTimestampMs(iso);
  if (ms === null) return "";
  const p = new Date(ms + SHANGHAI_OFFSET_MS);
  const y = p.getUTCFullYear();
  const m = String(p.getUTCMonth() + 1).padStart(2, "0");
  const d = String(p.getUTCDate()).padStart(2, "0");
  const hh = String(p.getUTCHours()).padStart(2, "0");
  const mm = String(p.getUTCMinutes()).padStart(2, "0");
  if (options?.includeYear === true) {
    return `${y}-${m}-${d} ${hh}:${mm}`;
  }
  const nowYear = new Date((options?.nowMs ?? Date.now()) + SHANGHAI_OFFSET_MS).getUTCFullYear();
  if (options?.includeYear === false && y === nowYear) {
    return `${m}-${d} ${hh}:${mm}`;
  }
  return y === nowYear ? `${m}-${d} ${hh}:${mm}` : `${y}-${m}-${d} ${hh}:${mm}`;
}

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * 按北京时间（UTC+8）输出适合用户端快速扫读的相对/简写时间：
 * - 当天：`今天 HH:mm`
 * - 昨天：`昨天 HH:mm`
 * - 明天：`明天 HH:mm`（用于展示截止或定时提示）
 * - 同年其他日期：`MM-DD HH:mm`
 * - 跨年：`YYYY-MM-DD HH:mm`
 */
export function formatAnnouncementRelativeTime(
  iso: string | null | undefined,
  nowMs: number = Date.now()
): string {
  const ms = parseIsoTimestampMs(iso);
  if (ms === null) return "";
  const shifted = new Date(ms + SHANGHAI_OFFSET_MS);
  const nowShifted = new Date(nowMs + SHANGHAI_OFFSET_MS);
  const hh = String(shifted.getUTCHours()).padStart(2, "0");
  const mm = String(shifted.getUTCMinutes()).padStart(2, "0");

  const targetDayIndex = Math.floor((ms + SHANGHAI_OFFSET_MS) / DAY_MS);
  const nowDayIndex = Math.floor((nowMs + SHANGHAI_OFFSET_MS) / DAY_MS);
  const dayDiff = nowDayIndex - targetDayIndex;

  if (dayDiff === 0) return `今天 ${hh}:${mm}`;
  if (dayDiff === 1) return `昨天 ${hh}:${mm}`;
  if (dayDiff === -1) return `明天 ${hh}:${mm}`;

  const y = shifted.getUTCFullYear();
  const m = String(shifted.getUTCMonth() + 1).padStart(2, "0");
  const d = String(shifted.getUTCDate()).padStart(2, "0");
  return y === nowShifted.getUTCFullYear()
    ? `${m}-${d} ${hh}:${mm}`
    : `${y}-${m}-${d} ${hh}:${mm}`;
}

// ============================================================================
// 版本有效性、可见性与状态推导（纯函数）
// ============================================================================

export function isValidRelease(release: AnnouncementRelease | null | undefined): release is AnnouncementRelease {
  if (!release || typeof release !== "object") return false;
  if (typeof release.title !== "string" || typeof release.body !== "string") return false;
  if (typeof release.important !== "boolean") return false;
  const title = normalizeAnnouncementTitle(release.title);
  const body = normalizeAnnouncementBody(release.body);
  if (title.length < 1 || title.length > ANNOUNCEMENT_TITLE_MAX_LEN) return false;
  if (body.length < 1 || body.length > ANNOUNCEMENT_BODY_MAX_LEN) return false;
  const publishedMs = parseIsoTimestampMs(release.publishedAt);
  if (publishedMs === null) return false;
  if (release.endsAt !== null) {
    const endsMs = parseIsoTimestampMs(release.endsAt);
    if (endsMs === null || endsMs <= publishedMs) return false;
  }
  return true;
}

function isReleaseVisibleAt(
  release: AnnouncementRelease | null | undefined,
  nowMs: number
): release is AnnouncementRelease {
  if (!isValidRelease(release)) return false;
  const publishedMs = parseIsoTimestampMs(release.publishedAt)!;
  if (publishedMs > nowMs) return false;
  if (release.endsAt !== null) {
    const endsMs = parseIsoTimestampMs(release.endsAt)!;
    if (endsMs <= nowMs) return false;
  }
  return true;
}

/**
 * 计算某一公告条目在 `nowMs` 时刻对用户实际可见的版本。
 * 规则：
 * - 若 `scheduled` 已到点（`scheduled.publishedAt <= nowMs`），由 `scheduled` 永久接管，
 *   即便 `scheduled` 已到期或数据异常，也绝不回退展示旧的 `published`。
 * - 否则使用 `published`。
 * - 只有合法且 `publishedAt <= nowMs` 且（`endsAt === null` 或 `endsAt > nowMs`）的版本可见。
 */
export function resolveVisibleRelease(
  entry: Pick<AnnouncementFeedEntry, "published" | "scheduled">,
  nowMs: number
): AnnouncementRelease | null {
  const scheduled = entry.scheduled;
  const scheduledStartMs = scheduled ? parseIsoTimestampMs(scheduled.publishedAt) : null;
  if (scheduled !== null && scheduledStartMs !== null && scheduledStartMs <= nowMs) {
    return isReleaseVisibleAt(scheduled, nowMs) ? scheduled : null;
  }
  return isReleaseVisibleAt(entry.published, nowMs) ? entry.published : null;
}

/**
 * 推导管理后台展示的公告状态与辅助标记。
 */
export function deriveAnnouncementState(
  view: Pick<AnnouncementAdminView, "withdrawn" | "draft" | "published" | "scheduled">,
  nowMs: number
): DerivedAnnouncementState {
  if (view.withdrawn) {
    return {
      status: "withdrawn",
      hasPendingUpdate: false,
      hasUnpublishedChanges: false,
      visibleRelease: null,
      futureScheduled: null,
    };
  }

  const scheduled = view.scheduled;
  const scheduledStartMs = scheduled ? parseIsoTimestampMs(scheduled.publishedAt) : null;
  const futureScheduled =
    scheduled !== null &&
    isValidRelease(scheduled) &&
    scheduledStartMs !== null &&
    scheduledStartMs > nowMs
      ? scheduled
      : null;

  const visibleRelease = resolveVisibleRelease(view, nowMs);
  if (visibleRelease !== null) {
    return {
      status: "active",
      hasPendingUpdate: futureScheduled !== null,
      hasUnpublishedChanges: view.draft !== null,
      visibleRelease,
      futureScheduled,
    };
  }

  if (futureScheduled !== null) {
    return {
      status: "scheduled",
      hasPendingUpdate: false,
      hasUnpublishedChanges: view.draft !== null,
      visibleRelease: null,
      futureScheduled,
    };
  }

  if (view.published !== null || view.scheduled !== null) {
    return {
      status: "expired",
      hasPendingUpdate: false,
      hasUnpublishedChanges: view.draft !== null,
      visibleRelease: null,
      futureScheduled: null,
    };
  }

  return {
    status: "draft",
    hasPendingUpdate: false,
    hasUnpublishedChanges: false,
    visibleRelease: null,
    futureScheduled: null,
  };
}

export function toAnnouncementAdminView(record: AnnouncementRecord): AnnouncementAdminView {
  return {
    id: record.id,
    schoolId: record.schoolId,
    revision: record.revision,
    withdrawn: record.withdrawn,
    draft: record.draft ? { ...record.draft } : null,
    published: record.published ? { ...record.published } : null,
    scheduled: record.scheduled ? { ...record.scheduled } : null,
    updatedAt: record.updatedAt,
  };
}

export function comparePublicAnnouncements(a: PublicAnnouncement, b: PublicAnnouncement): number {
  const aMs = parseIsoTimestampMs(a.publishedAt) ?? 0;
  const bMs = parseIsoTimestampMs(b.publishedAt) ?? 0;
  if (bMs !== aMs) return bMs - aMs;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/** 仅保留白名单 6 字段，按 publishedAt 降序、同时间按 id 升序稳定排序。 */
export function buildPublicFeedFromEntries(
  schoolId: string,
  entries: readonly AnnouncementFeedEntry[],
  nowMs: number
): PublicFeed {
  const items: PublicAnnouncement[] = [];
  for (const entry of entries) {
    if (!entry || !isValidAnnouncementId(entry.id)) continue;
    const visible = resolveVisibleRelease(entry, nowMs);
    if (!visible) continue;
    items.push({
      id: entry.id,
      title: normalizeAnnouncementTitle(visible.title),
      body: normalizeAnnouncementBody(visible.body),
      important: Boolean(visible.important),
      publishedAt: normalizeIsoTimestamp(visible.publishedAt)!,
      endsAt: visible.endsAt ? normalizeIsoTimestamp(visible.endsAt) : null,
    });
  }
  items.sort(comparePublicAnnouncements);
  return { schoolId, items };
}

/** 客户端使用：按本机当前时间过滤缓存中已过期或异常的公开公告。 */
export function filterVisiblePublicAnnouncements(
  items: readonly PublicAnnouncement[],
  nowMs: number
): PublicAnnouncement[] {
  const visible: PublicAnnouncement[] = [];
  for (const item of items) {
    if (!item || !isValidAnnouncementId(item.id)) continue;
    const release: AnnouncementRelease = {
      title: item.title,
      body: item.body,
      important: item.important,
      publishedAt: item.publishedAt,
      endsAt: item.endsAt,
    };
    if (!isReleaseVisibleAt(release, nowMs)) continue;
    visible.push({
      id: item.id,
      title: normalizeAnnouncementTitle(item.title),
      body: normalizeAnnouncementBody(item.body),
      important: Boolean(item.important),
      publishedAt: normalizeIsoTimestamp(item.publishedAt)!,
      endsAt: item.endsAt ? normalizeIsoTimestamp(item.endsAt) : null,
    });
  }
  visible.sort(comparePublicAnnouncements);
  return visible;
}

/** 判断某条 feed entry 是否仍有保留价值（当前可见，或有未来待生效版本）。 */
export function isFeedEntryRetainable(
  entry: AnnouncementFeedEntry,
  nowMs: number
): boolean {
  if (!entry || !isValidAnnouncementId(entry.id)) return false;
  if (resolveVisibleRelease(entry, nowMs) !== null) return true;
  if (entry.scheduled !== null && isValidRelease(entry.scheduled)) {
    const startMs = parseIsoTimestampMs(entry.scheduled.publishedAt);
    if (startMs !== null && startMs > nowMs) return true;
  }
  return false;
}

/**
 * 增量维护单校公开汇总条目列表：
 * - 更新目标 id 对应条目（撤回或无可见/未来内容则移除）；
 * - 绝不写入草稿或任何管理元数据；
 * - 顺带清理同校已过期且无未来版本的旧条目，避免 JSON 无限增长。
 */
export function updateAnnouncementFeedEntries(
  currentEntries: readonly AnnouncementFeedEntry[],
  record: AnnouncementRecord,
  nowMs: number
): AnnouncementFeedEntry[] {
  const next: AnnouncementFeedEntry[] = [];
  for (const entry of currentEntries) {
    if (!entry || entry.id === record.id) continue;
    if (isFeedEntryRetainable(entry, nowMs)) {
      next.push({
        id: entry.id,
        published: entry.published ? { ...entry.published } : null,
        scheduled: entry.scheduled ? { ...entry.scheduled } : null,
      });
    }
  }

  if (!record.withdrawn) {
    const candidate: AnnouncementFeedEntry = {
      id: record.id,
      published: record.published ? { ...record.published } : null,
      scheduled: record.scheduled ? { ...record.scheduled } : null,
    };
    if (isFeedEntryRetainable(candidate, nowMs)) {
      next.push(candidate);
    }
  }

  next.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return next;
}

// ============================================================================
// 无 I/O 纯函数状态转换（发布 / 定时 / 草稿 / 撤回 / 放弃草稿 / 取消定时）
// ============================================================================

function validateOptionalIso(
  raw: string | null | undefined,
  fieldLabel: string
): { ok: true; value: string | null } | { ok: false; message: string } {
  if (raw === undefined || raw === null || raw === "") {
    return { ok: true, value: null };
  }
  const normalized = normalizeIsoTimestamp(raw);
  if (!normalized) {
    return { ok: false, message: `${fieldLabel}格式无效，请提供带时区的有效时间` };
  }
  return { ok: true, value: normalized };
}

function validateReleaseContent(
  rawTitle: string | undefined,
  rawBody: string | undefined
):
  | { ok: true; title: string; body: string }
  | { ok: false; message: string } {
  const title = normalizeAnnouncementTitle(rawTitle ?? "");
  const body = normalizeAnnouncementBody(rawBody ?? "");
  if (title.length < 1) {
    return { ok: false, message: "请填写公告标题" };
  }
  if (title.length > ANNOUNCEMENT_TITLE_MAX_LEN) {
    return {
      ok: false,
      message: `公告标题不能超过 ${ANNOUNCEMENT_TITLE_MAX_LEN} 字`,
    };
  }
  if (body.length < 1) {
    return { ok: false, message: "请填写公告正文" };
  }
  if (body.length > ANNOUNCEMENT_BODY_MAX_LEN) {
    return {
      ok: false,
      message: `公告正文不能超过 ${ANNOUNCEMENT_BODY_MAX_LEN} 字`,
    };
  }
  return { ok: true, title, body };
}

export function applyAnnouncementMutation(
  existing: AnnouncementRecord | null,
  input: AnnouncementMutationInput,
  operatorId: string,
  now: Date
): AnnouncementMutationResult {
  const nowMs = now.getTime();
  if (!Number.isFinite(nowMs)) {
    return { ok: false, code: "VALIDATION_ERROR", message: "服务端时间异常" };
  }
  const nowIso = new Date(nowMs).toISOString();

  if (!isValidAnnouncementId(input.id)) {
    return { ok: false, code: "VALIDATION_ERROR", message: "公告 ID 格式无效" };
  }
  if (!isValidSchoolId(input.schoolId)) {
    return { ok: false, code: "VALIDATION_ERROR", message: "学校标识无效" };
  }
  if (!isValidMutationId(input.mutationId)) {
    return { ok: false, code: "VALIDATION_ERROR", message: "提交幂等标识无效" };
  }
  if (!Number.isInteger(input.expectedRevision) || input.expectedRevision < 0) {
    return { ok: false, code: "VALIDATION_ERROR", message: "公告版本号无效" };
  }

  if (existing) {
    if (existing.schoolId !== input.schoolId) {
      return { ok: false, code: "FORBIDDEN", message: "该公告不属于当前学校" };
    }
    // 先检查幂等 mutationId：同一提交重试直接返回已保存结果，不加版本、不报冲突
    if (existing.lastMutationId === input.mutationId) {
      return { ok: true, idempotent: true, record: existing, feedChanged: false };
    }
    if (existing.revision !== input.expectedRevision) {
      return {
        ok: false,
        code: "VERSION_CONFLICT",
        message: "该公告已被其他管理操作修改，请刷新后确认最新版本",
        current: toAnnouncementAdminView(existing),
      };
    }
  } else {
    if (
      input.action === "withdraw" ||
      input.action === "discard_draft" ||
      input.action === "cancel_scheduled"
    ) {
      return { ok: false, code: "NOT_FOUND", message: "公告不存在" };
    }
    if (input.expectedRevision !== 0) {
      return {
        ok: false,
        code: "VERSION_CONFLICT",
        message: "公告不存在或版本号已过期，请刷新列表",
        current: null,
      };
    }
  }

  const nextRevision = (existing?.revision ?? 0) + 1;

  if (input.action === "save_draft") {
    const title = normalizeAnnouncementTitle(input.title ?? "");
    const body = normalizeAnnouncementBody(input.body ?? "");
    if (title.length > ANNOUNCEMENT_TITLE_MAX_LEN) {
      return {
        ok: false,
        code: "VALIDATION_ERROR",
        message: `公告标题不能超过 ${ANNOUNCEMENT_TITLE_MAX_LEN} 字`,
      };
    }
    if (body.length > ANNOUNCEMENT_BODY_MAX_LEN) {
      return {
        ok: false,
        code: "VALIDATION_ERROR",
        message: `公告正文不能超过 ${ANNOUNCEMENT_BODY_MAX_LEN} 字`,
      };
    }
    const startsCheck = validateOptionalIso(input.startsAt, "定时发布时间");
    if (!startsCheck.ok) {
      return { ok: false, code: "VALIDATION_ERROR", message: startsCheck.message };
    }
    const endsCheck = validateOptionalIso(input.endsAt, "结束时间");
    if (!endsCheck.ok) {
      return { ok: false, code: "VALIDATION_ERROR", message: endsCheck.message };
    }

    const important =
      typeof input.important === "boolean"
        ? input.important
        : (existing?.draft?.important ??
          existing?.scheduled?.important ??
          existing?.published?.important ??
          false);

    const record: AnnouncementRecord = {
      id: input.id,
      schoolId: input.schoolId,
      revision: nextRevision,
      withdrawn: existing?.withdrawn ?? false,
      draft: {
        title,
        body,
        important,
        startsAt: startsCheck.value,
        endsAt: endsCheck.value,
      },
      published: existing?.published ? { ...existing.published } : null,
      scheduled: existing?.scheduled ? { ...existing.scheduled } : null,
      lastMutationId: input.mutationId,
      updatedBy: operatorId,
      updatedAt: nowIso,
    };
    return { ok: true, idempotent: false, record, feedChanged: false };
  }

  if (input.action === "publish_now") {
    const content = validateReleaseContent(input.title, input.body);
    if (!content.ok) {
      return { ok: false, code: "VALIDATION_ERROR", message: content.message };
    }
    if (typeof input.important !== "boolean") {
      return { ok: false, code: "VALIDATION_ERROR", message: "请明确选择普通或重要公告" };
    }
    const endsCheck = validateOptionalIso(input.endsAt, "结束时间");
    if (!endsCheck.ok) {
      return { ok: false, code: "VALIDATION_ERROR", message: endsCheck.message };
    }
    if (endsCheck.value !== null && parseIsoTimestampMs(endsCheck.value)! <= nowMs) {
      return {
        ok: false,
        code: "VALIDATION_ERROR",
        message: "结束时间必须晚于当前时间",
      };
    }

    // 即时修订当前仍在展示中的原公告时，保留对外首次展示时间，避免列表顺序跳动
    const currentVisible =
      existing && !existing.withdrawn
        ? resolveVisibleRelease(existing, nowMs)
        : null;
    const publishedAt = currentVisible ? currentVisible.publishedAt : nowIso;

    const record: AnnouncementRecord = {
      id: input.id,
      schoolId: input.schoolId,
      revision: nextRevision,
      withdrawn: false,
      draft: null,
      published: {
        title: content.title,
        body: content.body,
        important: input.important,
        publishedAt,
        endsAt: endsCheck.value,
      },
      scheduled: null,
      lastMutationId: input.mutationId,
      updatedBy: operatorId,
      updatedAt: nowIso,
    };
    return { ok: true, idempotent: false, record, feedChanged: true };
  }

  if (input.action === "publish_scheduled") {
    const content = validateReleaseContent(input.title, input.body);
    if (!content.ok) {
      return { ok: false, code: "VALIDATION_ERROR", message: content.message };
    }
    if (typeof input.important !== "boolean") {
      return { ok: false, code: "VALIDATION_ERROR", message: "请明确选择普通或重要公告" };
    }
    const startsCheck = validateOptionalIso(input.startsAt, "定时发布时间");
    if (!startsCheck.ok) {
      return { ok: false, code: "VALIDATION_ERROR", message: startsCheck.message };
    }
    if (!startsCheck.value) {
      return { ok: false, code: "VALIDATION_ERROR", message: "请填写定时发布时间" };
    }
    const startsMs = parseIsoTimestampMs(startsCheck.value)!;
    if (startsMs <= nowMs) {
      return {
        ok: false,
        code: "VALIDATION_ERROR",
        message: "定时发布时间必须晚于当前时间",
      };
    }
    const endsCheck = validateOptionalIso(input.endsAt, "结束时间");
    if (!endsCheck.ok) {
      return { ok: false, code: "VALIDATION_ERROR", message: endsCheck.message };
    }
    if (endsCheck.value !== null && parseIsoTimestampMs(endsCheck.value)! <= startsMs) {
      return {
        ok: false,
        code: "VALIDATION_ERROR",
        message: "结束时间必须晚于定时发布时间",
      };
    }

    // 若旧定时版本已到点接管，则固化为当前 published，再挂新未来版本，绝不回退旧正文
    let nextPublished: AnnouncementRelease | null = null;
    if (existing && !existing.withdrawn) {
      const oldScheduledStart = existing.scheduled
        ? parseIsoTimestampMs(existing.scheduled.publishedAt)
        : null;
      if (existing.scheduled && oldScheduledStart !== null && oldScheduledStart <= nowMs) {
        nextPublished = { ...existing.scheduled };
      } else if (existing.published) {
        nextPublished = { ...existing.published };
      }
    }

    const record: AnnouncementRecord = {
      id: input.id,
      schoolId: input.schoolId,
      revision: nextRevision,
      withdrawn: false,
      draft: null,
      published: nextPublished,
      scheduled: {
        title: content.title,
        body: content.body,
        important: input.important,
        publishedAt: startsCheck.value,
        endsAt: endsCheck.value,
      },
      lastMutationId: input.mutationId,
      updatedBy: operatorId,
      updatedAt: nowIso,
    };
    return { ok: true, idempotent: false, record, feedChanged: true };
  }

  if (input.action === "withdraw") {
    if (!existing) {
      return { ok: false, code: "NOT_FOUND", message: "公告不存在" };
    }
    if (existing.withdrawn && !existing.published && !existing.scheduled) {
      return { ok: false, code: "VALIDATION_ERROR", message: "该公告已处于撤回状态" };
    }
    if (!existing.published && !existing.scheduled) {
      return { ok: false, code: "VALIDATION_ERROR", message: "草稿尚未发布或排期，无需撤回" };
    }

    let preservedDraft: AnnouncementDraft;
    if (existing.draft) {
      preservedDraft = { ...existing.draft };
    } else {
      const source = existing.scheduled ?? existing.published;
      const isFutureScheduled =
        existing.scheduled !== null &&
        (parseIsoTimestampMs(existing.scheduled.publishedAt) ?? 0) > nowMs;
      preservedDraft = source
        ? {
            title: source.title,
            body: source.body,
            important: source.important,
            startsAt: isFutureScheduled ? source.publishedAt : null,
            endsAt: source.endsAt,
          }
        : {
            title: "",
            body: "",
            important: false,
            startsAt: null,
            endsAt: null,
          };
    }

    const record: AnnouncementRecord = {
      id: existing.id,
      schoolId: existing.schoolId,
      revision: nextRevision,
      withdrawn: true,
      draft: preservedDraft,
      published: null,
      scheduled: null,
      lastMutationId: input.mutationId,
      updatedBy: operatorId,
      updatedAt: nowIso,
    };
    return { ok: true, idempotent: false, record, feedChanged: true };
  }

  if (input.action === "discard_draft") {
    if (!existing) {
      return { ok: false, code: "NOT_FOUND", message: "公告不存在" };
    }
    if (!existing.draft) {
      return { ok: false, code: "VALIDATION_ERROR", message: "当前没有可放弃的未发布草稿" };
    }
    if (existing.withdrawn || (!existing.published && !existing.scheduled)) {
      return {
        ok: false,
        code: "VALIDATION_ERROR",
        message: "纯草稿或已撤回公告没有线上版本可恢复",
      };
    }

    const record: AnnouncementRecord = {
      ...existing,
      revision: nextRevision,
      draft: null,
      lastMutationId: input.mutationId,
      updatedBy: operatorId,
      updatedAt: nowIso,
    };
    return { ok: true, idempotent: false, record, feedChanged: false };
  }

  if (input.action === "cancel_scheduled") {
    if (!existing) {
      return { ok: false, code: "NOT_FOUND", message: "公告不存在" };
    }
    const scheduledStartMs = existing.scheduled
      ? parseIsoTimestampMs(existing.scheduled.publishedAt)
      : null;
    if (
      existing.withdrawn ||
      !existing.scheduled ||
      scheduledStartMs === null ||
      scheduledStartMs <= nowMs
    ) {
      return {
        ok: false,
        code: "VALIDATION_ERROR",
        message: "当前没有尚未生效的定时发布计划",
      };
    }

    const nextDraft: AnnouncementDraft = existing.draft
      ? { ...existing.draft }
      : {
          title: existing.scheduled.title,
          body: existing.scheduled.body,
          important: existing.scheduled.important,
          startsAt: existing.scheduled.publishedAt,
          endsAt: existing.scheduled.endsAt,
        };

    const record: AnnouncementRecord = {
      ...existing,
      revision: nextRevision,
      draft: nextDraft,
      scheduled: null,
      lastMutationId: input.mutationId,
      updatedBy: operatorId,
      updatedAt: nowIso,
    };
    return { ok: true, idempotent: false, record, feedChanged: true };
  }

  return { ok: false, code: "VALIDATION_ERROR", message: "不支持的公告操作" };
}
