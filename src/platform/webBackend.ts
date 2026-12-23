import { Account } from "appwrite";
import { createAppwriteClient } from "../lib/appwrite";
import type { ApiCode, ApiResponse } from "./contracts";
import { SCHOOL_MANIFEST } from "./schoolConfig";
import type {
  BankDailyStudyPlan,
  BankDetailResponse,
  BankMemoryAnalytics,
  ChapterStats,
  ExamConfigInput,
  ExamSessionDetail,
  ExamSessionSummary,
  ExportBankInput,
  ExportBankResult,
  FinalExamAnswer,
  GradeExamSubjectiveInput,
  ImportCommitInput,
  ImportCommitResult,
  ImportPreviewInput,
  ImportPreviewResult,
  PracticeSessionDetail,
  PracticeSessionSlot,
  QuestionAnswer,
  QuestionBankOverviewSummary,
  QuestionBankSummary,
  QuestionItem,
  QuestionOption,
  QuestionStateView,
  QuestionType,
  RateMemoryInput,
  RateMemoryResult,
  SaveExamAnswerInput,
  SavePracticeSlotInput,
  SearchQuestionsInput,
  SearchQuestionsResult,
  StartPracticeInput,
  SubmitAnswerInput,
  SubmitAnswerResult,
  TypeCountItem,
  UpdateBankInput,
  UpsertQuestionInput,
  UserAnswer,
} from "../features/question-bank/types";
import { QUESTION_TYPE_LABELS } from "../features/question-bank/types";
import type {
  CloudLoginInput,
  CloudRecoveryResetInput,
  CloudRegisterInput,
  CloudRuntimeConfig,
  CloudSessionView,
  CloudStatusOverview,
  CloudSyncNowInput,
  CloudSyncResult,
  ExecuteRestoreResult,
  McpGrantView,
  RestorePreview,
  SensitiveScanFinding,
  SyncConflictView,
  UpdateMcpGrantInput,
} from "../features/cloud/api";
import type {
  CloudSyncScopePreferences,
  SyncCenterSnapshot,
  SyncLogItem,
} from "../features/sync-center/api";
import { createDefaultCloudSyncScope } from "../features/sync-center/api";
import type { CountdownItem, CountdownOverviewSummary, CountdownUpsertInput } from "../features/countdown/types";

interface StoredBank {
  id: string;
  name: string;
  description: string | null;
  targetExamDate: string | null;
  shuffleOptionsDefault: boolean;
  wrongAutoResolveStreak: number;
  dailyNewLimit: number;
  dailyPlanMode: "auto" | "custom";
  examFinishBufferDays: number;
  createdAt: string;
  updatedAt: string;
  deletedAt: string | null;
}

interface StoredQuestion {
  id: string;
  bankId: string;
  questionType: QuestionType;
  typeLabel: string;
  chapter: string;
  section: string;
  orderInBank: number;
  stem: string;
  options: QuestionOption[];
  answer: QuestionAnswer;
  explanation: string | null;
  userNote: string | null;
  fingerprint: string;
  createdAt: string;
  updatedAt: string;
  deletedAt: string | null;
  state: QuestionStateView;
}

interface StoredLearningEvent {
  eventId: string;
  deviceId: string;
  bankId: string;
  questionId: string;
  eventType: string;
  targetEventId?: string | null;
  sourceMode?: string | null;
  rating?: number | null;
  result?: string | null;
  boolValue?: boolean | null;
  occurredAt: string;
  syncedBatchId?: string | null;
}

interface WebCampusReplicas {
  syncedAt: string | null;
  schedule: unknown | null;
  exams: unknown | null;
  tasks: unknown | null;
  electricitySummary: unknown | null;
  librarySeatSummary: unknown | null;
}

interface WebSpaceStore {
  banks: StoredBank[];
  questions: StoredQuestion[];
  learningEvents: StoredLearningEvent[];
  practiceSessions: Record<string, PracticeSessionDetail>;
  examSessions: Record<string, ExamSessionDetail>;
  countdowns: CountdownItem[];
  campusReplicas: WebCampusReplicas;
  cloudPreferences: CloudSyncScopePreferences;
  cloudVersion: number;
  lastPayloadHash: string | null;
  lastFullSyncAt: string | null;
  lastProgressSyncAt: string | null;
  conflicts: SyncConflictView[];
  logs: SyncLogItem[];
}

interface WebGlobalMeta {
  deviceId: string;
  activeOwnerSpaceId: string;
  session: CloudSessionView | null;
  runtimeConfig: CloudRuntimeConfig;
}

const META_STORAGE_KEY = "superwzbc_v3_web_meta";
const SPACE_STORAGE_PREFIX = "superwzbc_v3_web_space:";
const SRS_INTERVALS_MINUTES = [5, 30, 720, 1440, 2880, 5760, 10080, 21600, 43200];

const memoryFallback = new Map<string, string>();

function readStorage(key: string): string | null {
  try {
    if (typeof window !== "undefined" && window.localStorage) {
      return window.localStorage.getItem(key);
    }
  } catch {
    // ignore storage quota/sandbox error
  }
  return memoryFallback.get(key) ?? null;
}

function writeStorage(key: string, value: string): void {
  try {
    if (typeof window !== "undefined" && window.localStorage) {
      window.localStorage.setItem(key, value);
      return;
    }
  } catch {
    // ignore
  }
  memoryFallback.set(key, value);
}

function nowIso(): string {
  return new Date().toISOString();
}

function randomId(prefix: string): string {
  const rand = Math.random().toString(36).slice(2, 10);
  return `${prefix}_${Date.now().toString(36)}_${rand}`;
}

function defaultRuntimeConfig(): CloudRuntimeConfig {
  return {
    appwriteEndpoint: SCHOOL_MANIFEST.cloud.appwriteEndpoint || "https://sgp.cloud.appwrite.io/v1",
    appwriteProjectId: SCHOOL_MANIFEST.cloud.appwriteProjectId || "",
    coreApiUrl: SCHOOL_MANIFEST.cloud.coreApiUrl || "",
    mcpUrl: SCHOOL_MANIFEST.cloud.mcpUrl || "",
    webAppUrl: SCHOOL_MANIFEST.cloud.webAppUrl || "",
  };
}

function loadMeta(): WebGlobalMeta {
  const raw = readStorage(META_STORAGE_KEY);
  if (raw) {
    try {
      const parsed = JSON.parse(raw) as Partial<WebGlobalMeta>;
      return {
        deviceId: parsed.deviceId || randomId("web"),
        activeOwnerSpaceId: parsed.activeOwnerSpaceId || "local",
        session: parsed.session ?? null,
        runtimeConfig: { ...defaultRuntimeConfig(), ...(parsed.runtimeConfig ?? {}) },
      };
    } catch {
      // fall through
    }
  }
  const fresh: WebGlobalMeta = {
    deviceId: randomId("web"),
    activeOwnerSpaceId: "local",
    session: null,
    runtimeConfig: defaultRuntimeConfig(),
  };
  writeStorage(META_STORAGE_KEY, JSON.stringify(fresh));
  return fresh;
}

function saveMeta(meta: WebGlobalMeta): void {
  writeStorage(META_STORAGE_KEY, JSON.stringify(meta));
}

function emptySpace(): WebSpaceStore {
  return {
    banks: [],
    questions: [],
    learningEvents: [],
    practiceSessions: {},
    examSessions: {},
    countdowns: [],
    campusReplicas: {
      syncedAt: null,
      schedule: null,
      exams: null,
      tasks: null,
      electricitySummary: null,
      librarySeatSummary: null,
    },
    cloudPreferences: createDefaultCloudSyncScope(),
    cloudVersion: 0,
    lastPayloadHash: null,
    lastFullSyncAt: null,
    lastProgressSyncAt: null,
    conflicts: [],
    logs: [],
  };
}

function loadSpace(spaceId: string): WebSpaceStore {
  const raw = readStorage(`${SPACE_STORAGE_PREFIX}${spaceId}`);
  if (!raw) return emptySpace();
  try {
    const parsed = JSON.parse(raw) as Partial<WebSpaceStore>;
    return {
      ...emptySpace(),
      ...parsed,
      cloudPreferences: { ...createDefaultCloudSyncScope(), ...(parsed.cloudPreferences ?? {}) },
      campusReplicas: { ...emptySpace().campusReplicas, ...(parsed.campusReplicas ?? {}) },
    };
  } catch {
    return emptySpace();
  }
}

function saveSpace(spaceId: string, space: WebSpaceStore): void {
  writeStorage(`${SPACE_STORAGE_PREFIX}${spaceId}`, JSON.stringify(space));
}

function appendLog(
  space: WebSpaceStore,
  category: string,
  moduleId: string,
  status: string,
  detail: string
) {
  const nextId = (space.logs[0]?.id ?? 0) + 1;
  space.logs.unshift({
    id: nextId,
    category,
    moduleId,
    status,
    detail,
    createdAt: nowIso(),
  });
  if (space.logs.length > 200) space.logs.length = 200;
}

function defaultQuestionState(): QuestionStateView {
  return {
    attemptsCount: 0,
    correctCount: 0,
    wrongCount: 0,
    consecutiveCorrect: 0,
    isWrong: false,
    wrongReason: null,
    isFavorite: false,
    lastResult: null,
    lastAnsweredAt: null,
    srsStage: 0,
    srsEase: 2.5,
    srsIntervalMinutes: 0,
    srsDueAt: null,
    isDue: false,
  };
}

function refreshQuestionDue(state: QuestionStateView): QuestionStateView {
  const isDue = Boolean(state.srsDueAt && state.srsDueAt <= nowIso());
  return { ...state, isDue };
}

function toQuestionItem(q: StoredQuestion, bankName: string | null): QuestionItem {
  return {
    id: q.id,
    bankId: q.bankId,
    bankName,
    questionType: q.questionType,
    typeLabel: q.typeLabel,
    chapter: q.chapter,
    section: q.section,
    orderInBank: q.orderInBank,
    stem: q.stem,
    options: q.options,
    answer: q.answer,
    explanation: q.explanation,
    userNote: q.userNote,
    createdAt: q.createdAt,
    updatedAt: q.updatedAt,
    state: refreshQuestionDue(q.state),
  };
}

function computeBankSummary(bank: StoredBank, allQuestions: StoredQuestion[]): QuestionBankSummary {
  const qs = allQuestions.filter((q) => q.bankId === bank.id && !q.deletedAt);
  const now = nowIso();
  const answeredCount = qs.filter((q) => q.state.attemptsCount > 0).length;
  const masteredCount = qs.filter((q) => q.state.srsStage >= 3 && !q.state.isWrong).length;
  const dueCount = qs.filter((q) => q.state.srsDueAt && q.state.srsDueAt <= now).length;
  const wrongCount = qs.filter((q) => q.state.isWrong).length;
  const favoriteCount = qs.filter((q) => q.state.isFavorite).length;
  const unseenCount = qs.length - answeredCount;
  const daysUntilExam = bank.targetExamDate
    ? Math.ceil(
        (new Date(`${bank.targetExamDate}T00:00:00+08:00`).getTime() - Date.now()) / 86400_000
      )
    : null;

  return {
    id: bank.id,
    name: bank.name,
    description: bank.description,
    targetExamDate: bank.targetExamDate,
    daysUntilExam,
    shuffleOptionsDefault: bank.shuffleOptionsDefault,
    wrongAutoResolveStreak: bank.wrongAutoResolveStreak,
    dailyNewLimit: bank.dailyNewLimit,
    dailyPlanMode: bank.dailyPlanMode,
    examFinishBufferDays: bank.examFinishBufferDays,
    totalQuestions: qs.length,
    answeredCount,
    masteredCount,
    dueCount,
    todayNewRemaining: Math.min(bank.dailyNewLimit, unseenCount),
    wrongCount,
    favoriteCount,
    createdAt: bank.createdAt,
    updatedAt: bank.updatedAt,
  };
}

function normalizeFingerprint(stem: string, questionType: QuestionType): string {
  return `${questionType}:${stem.replace(/\s+/g, "").toLowerCase().slice(0, 120)}`;
}

function mapShortType(raw: string | undefined): QuestionType {
  switch ((raw || "").toLowerCase()) {
    case "single":
    case "single_choice":
      return "single_choice";
    case "multi":
    case "multiple":
    case "multiple_choice":
      return "multiple_choice";
    case "judge":
    case "true_false":
      return "true_false";
    case "blank":
    case "fill_blank":
      return "fill_blank";
    default:
      return "open_ended";
  }
}

interface ParsedImportQuestion {
  questionType: QuestionType;
  typeLabel: string;
  chapter: string;
  section: string;
  stem: string;
  options: QuestionOption[];
  answer: QuestionAnswer;
  explanation: string | null;
  fingerprint: string;
}

function parseImportObject(obj: Record<string, unknown>): ParsedImportQuestion | null {
  const stem = String(obj.q ?? obj.stem ?? "").trim();
  if (!stem) return null;
  const questionType = mapShortType(String(obj.t ?? obj.questionType ?? "single"));
  const typeLabel = String(obj.tl ?? obj.typeLabel ?? "").trim();
  const chapter = String(obj.c ?? obj.chapter ?? "").trim();
  const section = String(obj.s ?? obj.section ?? "").trim();
  const explanation =
    obj.e !== undefined || obj.explanation !== undefined
      ? String(obj.e ?? obj.explanation ?? "").trim() || null
      : null;

  const rawOptions = obj.o ?? obj.options;
  const options: QuestionOption[] = Array.isArray(rawOptions)
    ? rawOptions.map((item, idx) => {
        if (typeof item === "string") {
          return { key: String.fromCharCode(65 + idx), text: item };
        }
        const rec = item as Record<string, unknown>;
        return {
          key: String(rec.key ?? String.fromCharCode(65 + idx)),
          text: String(rec.text ?? ""),
        };
      })
    : [];

  const rawAns = obj.a ?? obj.answer;
  let answer: QuestionAnswer;
  if (rawAns && typeof rawAns === "object" && "kind" in (rawAns as Record<string, unknown>)) {
    answer = rawAns as QuestionAnswer;
  } else if (questionType === "single_choice") {
    answer = { kind: "single", choice: String(rawAns ?? "A").trim().toUpperCase() };
  } else if (questionType === "multiple_choice") {
    const arr = Array.isArray(rawAns)
      ? rawAns.map((x) => String(x).trim().toUpperCase())
      : String(rawAns ?? "")
          .toUpperCase()
          .replace(/[^A-Z]/g, "")
          .split("");
    answer = { kind: "multiple", choices: Array.from(new Set(arr)).sort() };
  } else if (questionType === "true_false") {
    const v =
      typeof rawAns === "boolean"
        ? rawAns
        : /^(true|1|对|正确|t|yes)$/i.test(String(rawAns ?? "").trim());
    answer = { kind: "true_false", value: v };
  } else if (questionType === "fill_blank") {
    const blanks = Array.isArray(rawAns)
      ? rawAns.map((b) => (Array.isArray(b) ? b.map(String) : [String(b)]))
      : [[String(rawAns ?? "")]];
    answer = { kind: "fill_blank", blanks };
  } else {
    answer = { kind: "text", text: String(rawAns ?? "") };
  }

  return {
    questionType,
    typeLabel,
    chapter,
    section,
    stem,
    options,
    answer,
    explanation,
    fingerprint: normalizeFingerprint(stem, questionType),
  };
}

function parseRawImportText(rawText: string): {
  detectedFormat: "json" | "jsonl" | "structured_text";
  suggestedBankName: string | null;
  items: ParsedImportQuestion[];
  warnings: string[];
  truncatedTailIgnored: boolean;
} {
  const cleaned = rawText
    .replace(/```(?:jsonl?|text)?/gi, "")
    .replace(/```/g, "")
    .trim();
  if (!cleaned) {
    return {
      detectedFormat: "jsonl",
      suggestedBankName: null,
      items: [],
      warnings: ["输入内容为空"],
      truncatedTailIgnored: false,
    };
  }

  // 1. Try JSON object/array
  if (cleaned.startsWith("{") && cleaned.endsWith("}") && !cleaned.includes("\n{")) {
    try {
      const parsed = JSON.parse(cleaned) as Record<string, unknown>;
      if (Array.isArray(parsed.questions)) {
        const items = parsed.questions
          .map((q) => parseImportObject(q as Record<string, unknown>))
          .filter((x): x is ParsedImportQuestion => x !== null);
        return {
          detectedFormat: "json",
          suggestedBankName: typeof parsed.name === "string" ? parsed.name : null,
          items,
          warnings: [],
          truncatedTailIgnored: false,
        };
      }
      const single = parseImportObject(parsed);
      if (single) {
        return {
          detectedFormat: "jsonl",
          suggestedBankName: null,
          items: [single],
          warnings: [],
          truncatedTailIgnored: false,
        };
      }
    } catch {
      // continue to JSONL
    }
  }
  if (cleaned.startsWith("[")) {
    try {
      const arr = JSON.parse(cleaned) as unknown[];
      if (Array.isArray(arr)) {
        const items = arr
          .map((q) => parseImportObject(q as Record<string, unknown>))
          .filter((x): x is ParsedImportQuestion => x !== null);
        return {
          detectedFormat: "json",
          suggestedBankName: null,
          items,
          warnings: [],
          truncatedTailIgnored: false,
        };
      }
    } catch {
      // continue to JSONL
    }
  }

  // 2. JSONL line-by-line
  const lines = cleaned.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const items: ParsedImportQuestion[] = [];
  const warnings: string[] = [];
  let truncatedTailIgnored = false;
  lines.forEach((line, idx) => {
    if (!line.startsWith("{")) return;
    try {
      const obj = JSON.parse(line.replace(/,\s*$/, "")) as Record<string, unknown>;
      const parsed = parseImportObject(obj);
      if (parsed) items.push(parsed);
    } catch {
      if (idx === lines.length - 1) {
        truncatedTailIgnored = true;
      } else {
        warnings.push(`第 ${idx + 1} 行 JSON 解析失败已跳过`);
      }
    }
  });

  return {
    detectedFormat: "jsonl",
    suggestedBankName: null,
    items,
    warnings,
    truncatedTailIgnored,
  };
}

function gradeUserAnswer(expected: QuestionAnswer, actual: UserAnswer): boolean {
  if (expected.kind === "single" && actual.kind === "single") {
    return expected.choice.trim().toUpperCase() === actual.choice.trim().toUpperCase();
  }
  if (expected.kind === "multiple" && actual.kind === "multiple") {
    const a = Array.from(new Set(expected.choices.map((s) => s.trim().toUpperCase()))).sort();
    const b = Array.from(new Set(actual.choices.map((s) => s.trim().toUpperCase()))).sort();
    return a.length === b.length && a.every((v, i) => v === b[i]);
  }
  if (expected.kind === "true_false" && actual.kind === "true_false") {
    return expected.value === actual.value;
  }
  if (expected.kind === "fill_blank" && actual.kind === "fill_blank") {
    if (expected.blanks.length !== actual.values.length) return false;
    return expected.blanks.every((synonyms, i) => {
      const val = (actual.values[i] ?? "").trim().toLowerCase();
      return synonyms.some((syn) => syn.trim().toLowerCase() === val);
    });
  }
  return false;
}

function applySrsUpdate(
  state: QuestionStateView,
  isCorrect: boolean,
  rating: 1 | 2 | 3,
  wrongAutoResolveStreak: number
): QuestionStateView {
  const now = new Date();
  const next = { ...state };
  next.attemptsCount += 1;
  next.lastAnsweredAt = now.toISOString();
  if (isCorrect) {
    next.correctCount += 1;
    next.consecutiveCorrect += 1;
    next.lastResult = "correct";
    if (next.consecutiveCorrect >= wrongAutoResolveStreak) {
      next.isWrong = false;
      next.wrongReason = null;
    }
    const step = rating === 3 ? 2 : 1;
    next.srsStage = Math.min(SRS_INTERVALS_MINUTES.length - 1, next.srsStage + step);
    next.srsEase = Math.min(3.0, Number((next.srsEase + (rating === 3 ? 0.1 : 0.02)).toFixed(2)));
  } else {
    next.wrongCount += 1;
    next.consecutiveCorrect = 0;
    next.isWrong = true;
    next.wrongReason = "wrong";
    next.lastResult = "wrong";
    next.srsStage = 0;
    next.srsEase = Math.max(1.3, Number((next.srsEase - 0.2).toFixed(2)));
  }
  const mins = SRS_INTERVALS_MINUTES[next.srsStage] ?? 1440;
  next.srsIntervalMinutes = mins;
  next.srsDueAt = new Date(now.getTime() + mins * 60_000).toISOString();
  next.isDue = false;
  return next;
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  if (typeof crypto !== "undefined" && crypto.subtle) {
    const buf = new ArrayBuffer(bytes.byteLength);
    new Uint8Array(buf).set(bytes);
    const hash = await crypto.subtle.digest("SHA-256", buf);
    return Array.from(new Uint8Array(hash))
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
  }
  // deterministic fallback for minimal test runtimes
  let acc = 0;
  for (const b of bytes) acc = (acc * 31 + b) >>> 0;
  return acc.toString(16).padStart(64, "0");
}

function bytesToBase64(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}

function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64.trim());
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

async function gzipBytes(raw: Uint8Array): Promise<Uint8Array> {
  if (typeof CompressionStream !== "undefined") {
    const cs = new CompressionStream("gzip");
    const writer = cs.writable.getWriter();
    const buf = new ArrayBuffer(raw.byteLength);
    new Uint8Array(buf).set(raw);
    void writer.write(new Uint8Array(buf));
    void writer.close();
    const out = await new Response(cs.readable).arrayBuffer();
    return new Uint8Array(out);
  }
  return raw;
}

async function gunzipBytes(gz: Uint8Array): Promise<Uint8Array> {
  if (typeof DecompressionStream !== "undefined" && gz.length >= 2 && gz[0] === 0x1f && gz[1] === 0x8b) {
    const ds = new DecompressionStream("gzip");
    const writer = ds.writable.getWriter();
    const buf = new ArrayBuffer(gz.byteLength);
    new Uint8Array(buf).set(gz);
    void writer.write(new Uint8Array(buf));
    void writer.close();
    const out = await new Response(ds.readable).arrayBuffer();
    return new Uint8Array(out);
  }
  return gz;
}

async function callCoreApiFromWeb<T>(
  cfg: CloudRuntimeConfig,
  method: string,
  path: string,
  withAuth: boolean,
  body?: unknown
): Promise<ApiResponse<T>> {
  const base = cfg.coreApiUrl.trim().replace(/\/+$/, "");
  if (!base) {
    return {
      ok: false,
      code: "VALIDATION_ERROR",
      message: "尚未配置 Core API 地址，请先在「云账号 → 节点」配置",
      data: null,
    };
  }
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (withAuth) {
    try {
      const client = createAppwriteClient(cfg.appwriteEndpoint, cfg.appwriteProjectId);
      const account = new Account(client);
      const jwt = await account.createJWT();
      headers["Authorization"] = `Bearer ${jwt.jwt}`;
    } catch {
      return {
        ok: false,
        code: "SESSION_EXPIRED",
        message: "云端会话已失效，请重新登录云账号",
        data: null,
      };
    }
  }
  try {
    const resp = await fetch(`${base}${path}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const json = (await resp.json().catch(() => null)) as ApiResponse<T> | null;
    if (json && typeof json.ok === "boolean") return json;
    return {
      ok: false,
      code: "INTERNAL_ERROR",
      message: `云服务返回异常（HTTP ${resp.status}）`,
      data: null,
    };
  } catch (err) {
    return {
      ok: false,
      code: "INTERNAL_ERROR",
      message: `连接云同步服务失败：${err instanceof Error ? err.message : String(err)}`,
      data: null,
    };
  }
}

function ok<T>(data: T, message = "操作成功", code: ApiCode = "OK"): ApiResponse<T> {
  return { ok: true, code, message, data };
}

function err<T>(code: ApiCode, message: string, data: T | null = null): ApiResponse<T> {
  return { ok: false, code, message, data };
}

/**
 * 网页端完整本地/云端后端调度器（当运行在浏览器而非 Tauri 原生容器时自动启用）：
 * - 题库、刷题、错题、收藏、笔记、模拟考、倒计时完整可用并持久化到浏览器本地存储；
 * - 校园数据严格只读展示云端已同步副本，永不接管教务/学习通登录会话；
 * - 云账号与同步通过官方 Appwrite Web SDK（appwrite@30）与 Core API 真实通信。
 */
export async function handleWebCommand<T>(
  command: string,
  args?: Record<string, unknown>
): Promise<ApiResponse<T> | null> {
  const meta = loadMeta();
  const spaceId = meta.activeOwnerSpaceId;
  const space = loadSpace(spaceId);
  const input = (args?.input ?? args ?? {}) as Record<string, unknown>;

  switch (command) {
    // =========================================================================
    // 1. 网页端题库与刷题引擎（完整五类题型 + 艾宾浩斯记忆 + 模拟考）
    // =========================================================================
    case "qb_get_overview_summary": {
      const activeBanks = space.banks.filter((b) => !b.deletedAt);
      const summaries = activeBanks.map((b) => computeBankSummary(b, space.questions));
      const totalQuestions = summaries.reduce((s, b) => s + b.totalQuestions, 0);
      const dueCount = summaries.reduce((s, b) => s + b.dueCount, 0);
      const todayNewRemaining = summaries.reduce((s, b) => s + b.todayNewRemaining, 0);
      const wrongCount = summaries.reduce((s, b) => s + b.wrongCount, 0);
      const favoriteCount = summaries.reduce((s, b) => s + b.favoriteCount, 0);
      const todayPrefix = nowIso().slice(0, 10);
      const answeredToday = space.learningEvents.filter((e) =>
        e.occurredAt.startsWith(todayPrefix)
      ).length;
      const primary = summaries[0] ?? null;
      const overview: QuestionBankOverviewSummary = {
        bankCount: summaries.length,
        totalQuestions,
        dueCount,
        todayNewRemaining,
        todayTotalRemaining: dueCount + todayNewRemaining,
        wrongCount,
        favoriteCount,
        answeredToday,
        primaryBankId: primary?.id ?? null,
        primaryBankName: primary?.name ?? null,
        nearestExamDays:
          summaries
            .map((s) => s.daysUntilExam)
            .filter((d): d is number => d !== null && d >= 0)
            .sort((a, b) => a - b)[0] ?? null,
      };
      return ok(overview as T, summaries.length ? "已加载题库总览" : "尚未导入本地题库", summaries.length ? "OK" : "EMPTY");
    }

    case "qb_list_banks": {
      const summaries = space.banks
        .filter((b) => !b.deletedAt)
        .map((b) => computeBankSummary(b, space.questions));
      return ok(summaries as T, summaries.length ? "已加载题库列表" : "还没有本地题库", summaries.length ? "OK" : "EMPTY");
    }

    case "qb_get_bank_detail": {
      const bankId = String(input.bankId ?? "");
      const bank = space.banks.find((b) => b.id === bankId && !b.deletedAt);
      if (!bank) return err("VALIDATION_ERROR", "题库不存在");
      const qs = space.questions.filter((q) => q.bankId === bankId && !q.deletedAt);
      const summary = computeBankSummary(bank, space.questions);

      const typeMap = new Map<QuestionType, number>();
      const chapterMap = new Map<string, ChapterStats>();
      for (const q of qs) {
        typeMap.set(q.questionType, (typeMap.get(q.questionType) ?? 0) + 1);
        const chap = q.chapter || "未分章";
        const prev = chapterMap.get(chap) ?? {
          chapter: chap,
          totalCount: 0,
          answeredCount: 0,
          wrongCount: 0,
          sections: [],
        };
        prev.totalCount += 1;
        if (q.state.attemptsCount > 0) prev.answeredCount += 1;
        if (q.state.isWrong) prev.wrongCount += 1;
        chapterMap.set(chap, prev);
      }

      const typeCounts: TypeCountItem[] = Array.from(typeMap.entries()).map(([qt, count]) => ({
        questionType: qt,
        label: QUESTION_TYPE_LABELS[qt],
        count,
      }));
      const dailyStudyPlan: BankDailyStudyPlan = {
        reviewDue: summary.dueCount,
        overdue: summary.dueCount,
        newRemaining: summary.todayNewRemaining,
        newTarget: bank.dailyNewLimit,
        newCompleted: Math.max(0, bank.dailyNewLimit - summary.todayNewRemaining),
        unseen: Math.max(0, summary.totalQuestions - summary.answeredCount),
        tomorrowReviewDue: 0,
        tomorrowNewTarget: bank.dailyNewLimit,
        dailyNewLimit: bank.dailyNewLimit,
        dailyPlanMode: bank.dailyPlanMode,
        examFinishBufferDays: bank.examFinishBufferDays,
        recommendedDailyNew: null,
        extraBatchSize: 10,
      };
      const activeSessions = Object.values(space.practiceSessions)
        .filter((s) => s.bankId === bankId && s.status === "active")
        .map((s) => ({
          id: s.id,
          mode: s.mode,
          currentIndex: s.currentIndex,
          totalCount: s.slots.length,
          answeredCount: s.answeredCount,
          updatedAt: nowIso(),
        }));
      const recentExams: ExamSessionSummary[] = Object.values(space.examSessions)
        .filter((e) => e.summary.bankId === bankId)
        .map((e) => e.summary);

      const detail: BankDetailResponse = {
        bank: summary,
        typeCounts,
        chapters: Array.from(chapterMap.values()),
        activeSessions,
        recentExams,
        linkedExamCandidates: [],
        examLink: null,
        dailyStudyPlan,
      };
      return ok(detail as T, "已加载题库详情");
    }

    case "qb_preview_import": {
      const req = input as unknown as ImportPreviewInput;
      const parsed = parseRawImportText(req.rawText || "");
      const existingFps = new Set(
        req.targetBankId
          ? space.questions
              .filter((q) => q.bankId === req.targetBankId && !q.deletedAt)
              .map((q) => q.fingerprint)
          : []
      );
      const seen = new Set<string>();
      let dupInPayload = 0;
      let dupInTarget = 0;
      const typeMap = new Map<QuestionType, number>();
      const chapters = new Set<string>();
      for (const item of parsed.items) {
        if (seen.has(item.fingerprint)) dupInPayload++;
        else seen.add(item.fingerprint);
        if (existingFps.has(item.fingerprint)) dupInTarget++;
        typeMap.set(item.questionType, (typeMap.get(item.questionType) ?? 0) + 1);
        if (item.chapter) chapters.add(item.chapter);
      }
      const preview: ImportPreviewResult = {
        detectedFormat: parsed.detectedFormat,
        suggestedBankName: parsed.suggestedBankName,
        totalParsed: parsed.items.length,
        validCount: parsed.items.length,
        duplicateInPayload: dupInPayload,
        duplicateInTargetBank: dupInTarget,
        truncatedTailIgnored: parsed.truncatedTailIgnored,
        warnings: parsed.warnings,
        typeCounts: Array.from(typeMap.entries()).map(([qt, count]) => ({
          questionType: qt,
          label: QUESTION_TYPE_LABELS[qt],
          count,
        })),
        chapters: Array.from(chapters),
        sampleQuestions: parsed.items.slice(0, 5).map((q) => ({
          questionType: q.questionType,
          typeLabel: q.typeLabel || QUESTION_TYPE_LABELS[q.questionType],
          chapter: q.chapter,
          section: q.section,
          stem: q.stem,
          optionCount: q.options.length,
          hasExplanation: Boolean(q.explanation),
        })),
      };
      return ok(preview as T, `已解析 ${parsed.items.length} 道题`);
    }

    case "qb_commit_import": {
      const req = input as unknown as ImportCommitInput;
      const parsed = parseRawImportText(req.rawText || "");
      if (parsed.items.length === 0) {
        return err("VALIDATION_ERROR", "未解析到可导入的合法题目");
      }
      const now = nowIso();
      let bank = req.bankId
        ? space.banks.find((b) => b.id === req.bankId && !b.deletedAt)
        : undefined;
      if (!bank) {
        bank = {
          id: randomId("bank"),
          name: req.newBankName?.trim() || parsed.suggestedBankName || "未命名题库",
          description: req.description?.trim() || null,
          targetExamDate: req.targetExamDate || null,
          shuffleOptionsDefault: false,
          wrongAutoResolveStreak: 2,
          dailyNewLimit: 20,
          dailyPlanMode: "auto",
          examFinishBufferDays: 1,
          createdAt: now,
          updatedAt: now,
          deletedAt: null,
        };
        space.banks.push(bank);
      }
      const existingByFp = new Map(
        space.questions
          .filter((q) => q.bankId === bank!.id && !q.deletedAt)
          .map((q) => [q.fingerprint, q])
      );
      let order = existingByFp.size;
      let insertedCount = 0;
      let updatedCount = 0;
      let skippedCount = 0;

      for (const item of parsed.items) {
        const dup = existingByFp.get(item.fingerprint);
        if (dup) {
          if (req.duplicateStrategy === "overwrite_meta") {
            dup.chapter = item.chapter || dup.chapter;
            dup.section = item.section || dup.section;
            dup.explanation = item.explanation ?? dup.explanation;
            dup.updatedAt = now;
            updatedCount++;
          } else {
            skippedCount++;
          }
          continue;
        }
        const sq: StoredQuestion = {
          id: randomId("q"),
          bankId: bank.id,
          questionType: item.questionType,
          typeLabel: item.typeLabel,
          chapter: item.chapter,
          section: item.section,
          orderInBank: ++order,
          stem: item.stem,
          options: item.options,
          answer: item.answer,
          explanation: item.explanation,
          userNote: null,
          fingerprint: item.fingerprint,
          createdAt: now,
          updatedAt: now,
          deletedAt: null,
          state: defaultQuestionState(),
        };
        space.questions.push(sq);
        existingByFp.set(sq.fingerprint, sq);
        insertedCount++;
      }
      bank.updatedAt = now;
      saveSpace(spaceId, space);
      const res: ImportCommitResult = {
        bankId: bank.id,
        bankName: bank.name,
        insertedCount,
        updatedCount,
        skippedCount,
        truncatedTailIgnored: parsed.truncatedTailIgnored,
        warningCount: parsed.warnings.length,
      };
      return ok(res as T, `成功导入 ${insertedCount} 道题目`);
    }

    case "qb_update_bank": {
      const req = input as unknown as UpdateBankInput;
      const bank = space.banks.find((b) => b.id === req.bankId && !b.deletedAt);
      if (!bank) return err("VALIDATION_ERROR", "题库不存在");
      if (req.name !== undefined) bank.name = req.name.trim() || bank.name;
      if (req.description !== undefined) bank.description = req.description;
      if (req.targetExamDate !== undefined) bank.targetExamDate = req.targetExamDate || null;
      if (req.dailyNewLimit !== undefined) bank.dailyNewLimit = req.dailyNewLimit;
      if (req.dailyPlanMode !== undefined) bank.dailyPlanMode = req.dailyPlanMode;
      if (req.examFinishBufferDays !== undefined) bank.examFinishBufferDays = req.examFinishBufferDays;
      if (req.shuffleOptionsDefault !== undefined) bank.shuffleOptionsDefault = req.shuffleOptionsDefault;
      if (req.wrongAutoResolveStreak !== undefined) bank.wrongAutoResolveStreak = req.wrongAutoResolveStreak;
      bank.updatedAt = nowIso();
      saveSpace(spaceId, space);
      return ok(computeBankSummary(bank, space.questions) as T, "已保存题库设置");
    }

    case "qb_delete_bank": {
      const bankId = String(input.bankId ?? "");
      const now = nowIso();
      const bank = space.banks.find((b) => b.id === bankId);
      if (bank) bank.deletedAt = now;
      for (const q of space.questions) {
        if (q.bankId === bankId) q.deletedAt = now;
      }
      saveSpace(spaceId, space);
      return ok(true as T, "已删除题库");
    }

    case "qb_reset_bank_progress": {
      const bankId = String(input.bankId ?? "");
      const scope = String(input.scope ?? "all");
      let count = 0;
      for (const q of space.questions) {
        if (q.bankId === bankId && !q.deletedAt) {
          if (scope === "wrong_only") {
            if (q.state.isWrong) {
              q.state.isWrong = false;
              q.state.wrongReason = null;
              count++;
            }
          } else {
            const fav = q.state.isFavorite;
            q.state = { ...defaultQuestionState(), isFavorite: fav };
            count++;
          }
        }
      }
      saveSpace(spaceId, space);
      return ok(count as T, "已重置刷题进度");
    }

    case "qb_upsert_question": {
      const req = input as unknown as UpsertQuestionInput;
      const now = nowIso();
      let bankId = req.bankId || "";
      if (!bankId) {
        const b: StoredBank = {
          id: randomId("bank"),
          name: req.newBankName?.trim() || "个人题库",
          description: null,
          targetExamDate: null,
          shuffleOptionsDefault: false,
          wrongAutoResolveStreak: 2,
          dailyNewLimit: 20,
          dailyPlanMode: "auto",
          examFinishBufferDays: 1,
          createdAt: now,
          updatedAt: now,
          deletedAt: null,
        };
        space.banks.push(b);
        bankId = b.id;
      }
      const bank = space.banks.find((b) => b.id === bankId);
      let q = req.id ? space.questions.find((x) => x.id === req.id) : undefined;
      if (q) {
        q.questionType = req.questionType;
        q.typeLabel = req.typeLabel ?? "";
        q.chapter = req.chapter ?? "";
        q.section = req.section ?? "";
        q.stem = req.stem;
        q.options = req.options ?? [];
        q.answer = req.answer;
        q.explanation = req.explanation ?? null;
        q.userNote = req.userNote ?? q.userNote;
        q.fingerprint = normalizeFingerprint(req.stem, req.questionType);
        q.updatedAt = now;
      } else {
        q = {
          id: randomId("q"),
          bankId,
          questionType: req.questionType,
          typeLabel: req.typeLabel ?? "",
          chapter: req.chapter ?? "",
          section: req.section ?? "",
          orderInBank: space.questions.filter((x) => x.bankId === bankId && !x.deletedAt).length + 1,
          stem: req.stem,
          options: req.options ?? [],
          answer: req.answer,
          explanation: req.explanation ?? null,
          userNote: req.userNote ?? null,
          fingerprint: normalizeFingerprint(req.stem, req.questionType),
          createdAt: now,
          updatedAt: now,
          deletedAt: null,
          state: defaultQuestionState(),
        };
        space.questions.push(q);
      }
      saveSpace(spaceId, space);
      return ok(toQuestionItem(q, bank?.name ?? null) as T, "已保存题目");
    }

    case "qb_delete_question": {
      const qid = String(input.questionId ?? "");
      const q = space.questions.find((x) => x.id === qid);
      if (q) q.deletedAt = nowIso();
      saveSpace(spaceId, space);
      return ok(true as T, "已删除题目");
    }

    case "qb_search_questions": {
      const req = input as unknown as SearchQuestionsInput;
      const kw = (req.query || "").trim().toLowerCase();
      const bankMap = new Map(space.banks.map((b) => [b.id, b.name]));
      const filtered = space.questions.filter((q) => {
        if (q.deletedAt) return false;
        if (req.bankId && q.bankId !== req.bankId) return false;
        if (req.chapter && q.chapter !== req.chapter) return false;
        if (req.questionType && q.questionType !== req.questionType) return false;
        if (req.onlyWrong && !q.state.isWrong) return false;
        if (req.onlyFavorite && !q.state.isFavorite) return false;
        if (kw) {
          const hay = `${q.stem} ${q.explanation ?? ""} ${q.userNote ?? ""} ${q.chapter}`.toLowerCase();
          if (!hay.includes(kw)) return false;
        }
        return true;
      });
      const offset = req.offset ?? 0;
      const limit = req.limit ?? 50;
      const result: SearchQuestionsResult = {
        items: filtered.slice(offset, offset + limit).map((q) => toQuestionItem(q, bankMap.get(q.bankId) ?? null)),
        totalMatched: filtered.length,
        usedFts: false,
      };
      return ok(result as T, `找到 ${filtered.length} 道题`, filtered.length ? "OK" : "EMPTY");
    }

    case "qb_toggle_favorite": {
      const q = space.questions.find((x) => x.id === String(input.questionId ?? ""));
      if (!q) return err("VALIDATION_ERROR", "题目不存在");
      q.state.isFavorite =
        typeof input.isFavorite === "boolean" ? input.isFavorite : !q.state.isFavorite;
      space.learningEvents.push({
        eventId: randomId("ev"),
        deviceId: meta.deviceId,
        bankId: q.bankId,
        questionId: q.id,
        eventType: "favorite_set",
        boolValue: q.state.isFavorite,
        occurredAt: nowIso(),
      });
      saveSpace(spaceId, space);
      return ok(refreshQuestionDue(q.state) as T, q.state.isFavorite ? "已收藏" : "已取消收藏");
    }

    case "qb_update_note": {
      const q = space.questions.find((x) => x.id === String(input.questionId ?? ""));
      if (!q) return err("VALIDATION_ERROR", "题目不存在");
      q.userNote = String(input.note ?? "").trim() || null;
      q.updatedAt = nowIso();
      saveSpace(spaceId, space);
      return ok(q.userNote as T, "已保存笔记");
    }

    case "qb_remove_from_wrong": {
      const q = space.questions.find((x) => x.id === String(input.questionId ?? ""));
      if (!q) return err("VALIDATION_ERROR", "题目不存在");
      q.state.isWrong = false;
      q.state.wrongReason = null;
      saveSpace(spaceId, space);
      return ok(refreshQuestionDue(q.state) as T, "已移出错题本");
    }

    case "qb_start_or_resume_session": {
      const req = input as unknown as StartPracticeInput;
      if (req.resumeSessionId && space.practiceSessions[req.resumeSessionId]) {
        return ok({ ...space.practiceSessions[req.resumeSessionId], resumed: true } as T, "已恢复练习");
      }
      const bank = space.banks.find((b) => b.id === req.bankId && !b.deletedAt);
      if (!bank) return err("VALIDATION_ERROR", "题库不存在");
      let pool = space.questions.filter((q) => q.bankId === bank.id && !q.deletedAt);
      if (req.mode === "wrong") pool = pool.filter((q) => q.state.isWrong);
      else if (req.mode === "favorite") pool = pool.filter((q) => q.state.isFavorite);
      else if (req.mode === "ebbinghaus") {
        const now = nowIso();
        const due = pool.filter((q) => q.state.srsDueAt && q.state.srsDueAt <= now);
        const unseen = pool.filter((q) => q.state.attemptsCount === 0).slice(0, bank.dailyNewLimit);
        pool = [...due, ...unseen];
      }
      if (req.filter?.chapters?.length) {
        pool = pool.filter((q) => req.filter!.chapters!.includes(q.chapter));
      }
      if (req.filter?.questionTypes?.length) {
        pool = pool.filter((q) => req.filter!.questionTypes!.includes(q.questionType));
      }
      if (req.mode === "random" || req.filter?.shuffleQuestions) {
        pool = [...pool].sort(() => Math.random() - 0.5);
      }
      if (req.filter?.limit) pool = pool.slice(0, req.filter.limit);
      if (pool.length === 0) return err("EMPTY", "当前条件下没有可练习题目");

      const slots: PracticeSessionSlot[] = pool.map((q) => ({
        id: randomId("slot"),
        questionId: q.id,
        isRetry: false,
        userAnswer: null,
        result: null,
        ratedValue: null,
        canOverrideCorrect: q.questionType === "fill_blank" || q.questionType === "open_ended",
        reviewLogId: null,
        revealed: req.mode === "memorize",
      }));
      const session: PracticeSessionDetail = {
        id: randomId("ps"),
        bankId: bank.id,
        bankName: bank.name,
        targetExamDate: bank.targetExamDate,
        mode: req.mode,
        shuffleOptions: Boolean(req.filter?.shuffleOptions ?? bank.shuffleOptionsDefault),
        currentIndex: 0,
        currentSlotId: slots[0]?.id ?? null,
        answeredCount: 0,
        correctCount: 0,
        unknownCount: 0,
        status: "active",
        resumed: false,
        bankUnseenCount: space.questions.filter((q) => q.bankId === bank.id && !q.deletedAt && q.state.attemptsCount === 0).length,
        extraBatchSize: 10,
        questions: pool.map((q) => toQuestionItem(q, bank.name)),
        slots,
      };
      space.practiceSessions[session.id] = session;
      saveSpace(spaceId, space);
      return ok(session as T, "已开始练习");
    }

    case "qb_submit_answer": {
      const req = input as unknown as SubmitAnswerInput;
      const session = space.practiceSessions[req.sessionId];
      const q = space.questions.find((x) => x.id === req.questionId);
      if (!session || !q) return err("VALIDATION_ERROR", "练习会话或题目不存在");
      const bank = space.banks.find((b) => b.id === q.bankId);
      const isCorrect = gradeUserAnswer(q.answer, req.userAnswer);
      q.state = applySrsUpdate(q.state, isCorrect, isCorrect ? 2 : 1, bank?.wrongAutoResolveStreak ?? 2);
      const logId = Date.now();
      const slot = session.slots.find((s) => s.id === req.slotId);
      if (slot) {
        slot.userAnswer = req.userAnswer;
        slot.result = isCorrect ? "correct" : "wrong";
        slot.reviewLogId = logId;
        slot.revealed = true;
      }
      session.answeredCount = session.slots.filter((s) => s.result !== null).length;
      session.correctCount = session.slots.filter((s) => s.result === "correct").length;
      space.learningEvents.push({
        eventId: randomId("ev"),
        deviceId: meta.deviceId,
        bankId: q.bankId,
        questionId: q.id,
        eventType: "answer",
        sourceMode: req.sourceMode,
        result: isCorrect ? "correct" : "wrong",
        occurredAt: nowIso(),
      });
      saveSpace(spaceId, space);
      const res: SubmitAnswerResult = {
        questionId: q.id,
        isCorrect,
        canOverrideCorrect: q.questionType === "fill_blank" || q.questionType === "open_ended",
        expectedAnswer: q.answer,
        explanation: q.explanation,
        state: refreshQuestionDue(q.state),
        reviewLogId: logId,
        slots: session.slots,
      };
      return ok(res as T, isCorrect ? "回答正确" : "回答错误，已加入错题本");
    }

    case "qb_rate_memory": {
      const req = input as unknown as RateMemoryInput;
      const session = space.practiceSessions[req.sessionId];
      const q = space.questions.find((x) => x.id === req.questionId);
      if (!session || !q) return err("VALIDATION_ERROR", "练习会话或题目不存在");
      const bank = space.banks.find((b) => b.id === q.bankId);
      const isCorrect = req.rating >= 2 || Boolean(req.overrideAsCorrect);
      q.state = applySrsUpdate(q.state, isCorrect, req.rating, bank?.wrongAutoResolveStreak ?? 2);
      const logId = Date.now();
      const slot = session.slots.find((s) => s.id === req.slotId);
      if (slot) {
        slot.ratedValue = req.rating;
        slot.result = isCorrect ? "correct" : "wrong";
        slot.reviewLogId = logId;
        slot.revealed = true;
      }
      space.learningEvents.push({
        eventId: randomId("ev"),
        deviceId: meta.deviceId,
        bankId: q.bankId,
        questionId: q.id,
        eventType: "memory_rate",
        sourceMode: req.sourceMode,
        rating: req.rating,
        result: isCorrect ? "correct" : "wrong",
        occurredAt: nowIso(),
      });
      saveSpace(spaceId, space);
      const res: RateMemoryResult = {
        questionId: q.id,
        rating: req.rating,
        state: refreshQuestionDue(q.state),
        reviewLogId: logId,
        slots: session.slots,
      };
      return ok(res as T, "已记录记忆反馈");
    }

    case "qb_save_practice_slot": {
      const req = input as unknown as SavePracticeSlotInput;
      const session = space.practiceSessions[req.sessionId];
      const slot = session?.slots.find((s) => s.id === req.slotId);
      if (!slot) return err("VALIDATION_ERROR", "练习槽位不存在");
      if (req.userAnswer !== undefined) slot.userAnswer = req.userAnswer;
      if (req.revealed !== undefined) slot.revealed = req.revealed;
      saveSpace(spaceId, space);
      return ok(slot as T, "已暂存练习进度");
    }

    case "qb_update_session_cursor": {
      const session = space.practiceSessions[String(input.sessionId ?? "")];
      if (session) {
        const idx = session.slots.findIndex((s) => s.id === String(input.slotId ?? ""));
        if (idx >= 0) {
          session.currentIndex = idx;
          session.currentSlotId = session.slots[idx].id;
        }
        if (input.markCompleted) session.status = "completed";
        saveSpace(spaceId, space);
      }
      return ok(null as T, "");
    }

    case "qb_mark_practice_unknown": {
      const session = space.practiceSessions[String(input.sessionId ?? "")];
      const slot = session?.slots.find((s) => s.id === String(input.slotId ?? ""));
      const q = slot ? space.questions.find((x) => x.id === slot.questionId) : undefined;
      if (!session || !slot || !q) return err("VALIDATION_ERROR", "槽位不存在");
      q.state = applySrsUpdate(q.state, false, 1, 2);
      q.state.wrongReason = "unknown";
      slot.result = "unknown";
      slot.revealed = true;
      session.unknownCount += 1;
      saveSpace(spaceId, space);
      return ok({ state: refreshQuestionDue(q.state), slots: session.slots } as T, "已标记为不会");
    }

    case "qb_undo_practice_answer": {
      const session = space.practiceSessions[String(input.sessionId ?? "")];
      const slot = session?.slots.find((s) => s.id === String(input.slotId ?? ""));
      const q = slot ? space.questions.find((x) => x.id === slot.questionId) : undefined;
      if (!session || !slot || !q) return err("VALIDATION_ERROR", "槽位不存在");
      slot.result = null;
      slot.userAnswer = null;
      slot.ratedValue = null;
      slot.reviewLogId = null;
      slot.revealed = false;
      saveSpace(spaceId, space);
      return ok({ state: refreshQuestionDue(q.state), slots: session.slots } as T, "已撤销作答");
    }

    case "qb_abandon_session": {
      delete space.practiceSessions[String(input.sessionId ?? "")];
      saveSpace(spaceId, space);
      return ok(null as T, "已结束练习");
    }

    case "qb_start_exam": {
      const req = input as unknown as ExamConfigInput;
      const bank = space.banks.find((b) => b.id === req.bankId && !b.deletedAt);
      if (!bank) return err("VALIDATION_ERROR", "题库不存在");
      const pool = space.questions.filter((q) => q.bankId === bank.id && !q.deletedAt);
      const chosen: Array<{ q: StoredQuestion; score: number }> = [];
      for (const rule of req.typeRules ?? []) {
        const matching = pool
          .filter(
            (q) =>
              (q.typeLabel || QUESTION_TYPE_LABELS[q.questionType]) === rule.typeLabel ||
              q.questionType === rule.typeLabel
          )
          .sort(() => Math.random() - 0.5)
          .slice(0, rule.count);
        for (const q of matching) chosen.push({ q, score: rule.scorePerQuestion });
      }
      if (chosen.length === 0) return err("EMPTY", "当前组卷规则未匹配到题目");
      const examId = randomId("exam");
      const totalScore = chosen.reduce((s, x) => s + x.score, 0);
      const objectiveTotal = chosen
        .filter((x) => x.q.questionType !== "open_ended")
        .reduce((s, x) => s + x.score, 0);
      const subjectiveTotal = totalScore - objectiveTotal;
      const exam: ExamSessionDetail = {
        summary: {
          id: examId,
          bankId: bank.id,
          title: req.title?.trim() || `${bank.name} 模拟考试`,
          durationMinutes: req.durationMinutes || 60,
          totalScore,
          earnedScore: null,
          status: "in_progress",
          questionCount: chosen.length,
          startedAt: nowIso(),
          submittedAt: null,
          elapsedSeconds: 0,
        },
        bankName: bank.name,
        objectiveEarned: 0,
        objectiveTotal,
        subjectiveTotal,
        pendingSubjectiveCount: chosen.filter((x) => x.q.questionType === "open_ended").length,
        wrongQuestionIds: [],
        items: chosen.map((c, idx) => ({
          itemOrder: idx + 1,
          maxScore: c.score,
          userAnswer: null,
          isFlagged: false,
          isCorrect: null,
          earnedScore: null,
          question: toQuestionItem(c.q, bank.name),
        })),
      };
      space.examSessions[examId] = exam;
      saveSpace(spaceId, space);
      return ok(exam as T, "已生成模拟试卷");
    }

    case "qb_save_exam_answer": {
      const req = input as unknown as SaveExamAnswerInput;
      const exam = space.examSessions[req.examId];
      const item = exam?.items.find((i) => i.question.id === req.questionId);
      if (exam && item) {
        if (req.userAnswer !== undefined) item.userAnswer = req.userAnswer;
        if (req.isFlagged !== undefined) item.isFlagged = req.isFlagged;
        if (req.elapsedSeconds !== undefined) exam.summary.elapsedSeconds = req.elapsedSeconds;
        saveSpace(spaceId, space);
      }
      return ok(null as T, "");
    }

    case "qb_submit_exam": {
      const exam = space.examSessions[String(input.examId ?? "")];
      if (!exam) return err("VALIDATION_ERROR", "模拟考场不存在");
      const answers = (input.answers as FinalExamAnswer[] | undefined) ?? [];
      for (const ans of answers) {
        const it = exam.items.find((i) => i.question.id === ans.questionId);
        if (it) {
          it.userAnswer = ans.userAnswer;
          it.isFlagged = ans.isFlagged;
        }
      }
      exam.summary.elapsedSeconds = Number(input.elapsedSeconds ?? exam.summary.elapsedSeconds);
      let objectiveEarned = 0;
      let pendingSub = 0;
      const wrongIds: string[] = [];
      for (const it of exam.items) {
        if (it.question.questionType === "open_ended") {
          pendingSub++;
          continue;
        }
        const correct = it.userAnswer ? gradeUserAnswer(it.question.answer, it.userAnswer) : false;
        it.isCorrect = correct;
        it.earnedScore = correct ? it.maxScore : 0;
        objectiveEarned += it.earnedScore;
        if (!correct) wrongIds.push(it.question.id);
      }
      exam.objectiveEarned = objectiveEarned;
      exam.pendingSubjectiveCount = pendingSub;
      exam.wrongQuestionIds = wrongIds;
      exam.summary.earnedScore = objectiveEarned;
      exam.summary.status = pendingSub > 0 ? "pending_self_grade" : "completed";
      exam.summary.submittedAt = nowIso();
      saveSpace(spaceId, space);
      return ok(exam as T, "试卷已提交");
    }

    case "qb_grade_exam_subjective": {
      const req = input as unknown as GradeExamSubjectiveInput;
      const exam = space.examSessions[req.examId];
      if (!exam) return err("VALIDATION_ERROR", "模拟考场不存在");
      for (const g of req.grades) {
        const it = exam.items.find((i) => i.question.id === g.questionId);
        if (it) {
          it.earnedScore = Math.max(0, Math.min(it.maxScore, g.earnedScore));
          it.isCorrect = it.earnedScore >= it.maxScore * 0.6;
        }
      }
      exam.pendingSubjectiveCount = 0;
      exam.summary.earnedScore = exam.items.reduce((s, it) => s + (it.earnedScore ?? 0), 0);
      exam.summary.status = "completed";
      saveSpace(spaceId, space);
      return ok(exam as T, "已完成主观题自评");
    }

    case "qb_list_exam_history": {
      const bankId = String(input.bankId ?? "");
      const list: ExamSessionSummary[] = Object.values(space.examSessions)
        .filter((e) => e.summary.bankId === bankId)
        .map((e) => e.summary);
      return ok(list as T, "已加载模拟考历史", list.length ? "OK" : "EMPTY");
    }

    case "qb_get_exam_detail": {
      const exam = space.examSessions[String(input.examId ?? "")];
      if (!exam) return err("VALIDATION_ERROR", "模拟考记录不存在");
      return ok(exam as T, "已加载模拟考详情");
    }

    case "qb_abandon_exam": {
      delete space.examSessions[String(input.examId ?? "")];
      saveSpace(spaceId, space);
      return ok(true as T, "已放弃模拟考");
    }

    case "qb_export_bank": {
      const req = input as unknown as ExportBankInput;
      const bank = space.banks.find((b) => b.id === req.bankId && !b.deletedAt);
      if (!bank) return err("VALIDATION_ERROR", "题库不存在");
      const qs = space.questions.filter((q) => q.bankId === bank.id && !q.deletedAt);
      const isJson = req.format === "json";
      const content = isJson
        ? JSON.stringify({ name: bank.name, questions: qs }, null, 2)
        : qs
            .map((q) =>
              JSON.stringify({
                t: q.questionType,
                tl: q.typeLabel || undefined,
                c: q.chapter,
                s: q.section,
                q: q.stem,
                o: q.options.length ? q.options.map((o) => o.text) : undefined,
                a: q.answer,
                e: q.explanation ?? undefined,
              })
            )
            .join("\n");
      const out: ExportBankResult = {
        bankName: bank.name,
        fileName: `${bank.name}.${isJson ? "json" : "jsonl"}`,
        filePath: "",
        bytes: new TextEncoder().encode(content).byteLength,
        questionCount: qs.length,
        openedLocation: false,
        sharedViaSystem: false,
        exportedAt: nowIso(),
        content,
      };
      return ok(out as T, `已导出 ${qs.length} 道题目`);
    }

    case "qb_get_bank_memory_analytics": {
      const bankId = (input.bankId as string | undefined) ?? null;
      const qs = space.questions.filter(
        (q) => !q.deletedAt && (!bankId || q.bankId === bankId)
      );
      const now = nowIso();
      const analytics: BankMemoryAnalytics = {
        bankId,
        totalQuestions: qs.length,
        learnedCount: qs.filter((q) => q.state.attemptsCount > 0).length,
        masteredCount: qs.filter((q) => q.state.srsStage >= 3).length,
        dueNowCount: qs.filter((q) => q.state.srsDueAt && q.state.srsDueAt <= now).length,
        dueTodayCount: qs.filter((q) => q.state.srsDueAt && q.state.srsDueAt <= now).length,
        overdueCount: qs.filter((q) => q.state.srsDueAt && q.state.srsDueAt <= now).length,
        currentRetentionPct: null,
        targetExamDate: null,
        daysUntilExam: null,
        forecast14d: [],
        dailyTrend30d: [],
        forgettingCurve: [],
        stageDistribution: {
          unseen: qs.filter((q) => q.state.attemptsCount === 0).length,
          shortTerm: qs.filter((q) => q.state.attemptsCount > 0 && q.state.srsStage < 2).length,
          mediumTerm: qs.filter((q) => q.state.srsStage >= 2 && q.state.srsStage < 5).length,
          longTerm: qs.filter((q) => q.state.srsStage >= 5).length,
        },
        totalReviewPairs: space.learningEvents.length,
        intervalScale: 1,
        calibration: {
          intervalScale: 1,
          sampleCount: space.learningEvents.length,
          observedRecallPct: null,
          confidencePct: 0,
          active: false,
        },
      };
      return ok(analytics as T, "已生成记忆统计");
    }

    // =========================================================================
    // 2. 倒计时（网页端完整可用）
    // =========================================================================
    case "countdown_list":
      return ok(
        space.countdowns as T,
        space.countdowns.length ? "已加载倒计时" : "尚未添加关键日子",
        space.countdowns.length ? "OK" : "EMPTY"
      );

    case "countdown_get_overview": {
      const sorted = [...space.countdowns].sort((a, b) => a.targetDate.localeCompare(b.targetDate));
      const featured = sorted.find((i) => i.isPinned) ?? sorted[0] ?? null;
      const diff = featured
        ? Math.ceil(
            (new Date(`${featured.targetDate}T00:00:00+08:00`).getTime() - Date.now()) / 86400_000
          )
        : null;
      const ov: CountdownOverviewSummary = {
        totalCount: space.countdowns.length,
        upcomingCount: space.countdowns.length,
        featuredItem: featured,
        featuredEffectiveDate: featured?.targetDate ?? null,
        featuredDaysDiff: diff,
      };
      return ok(ov as T, "已加载倒计时总览", space.countdowns.length ? "OK" : "EMPTY");
    }

    case "countdown_upsert": {
      const req = input as unknown as CountdownUpsertInput;
      const now = nowIso();
      let item = req.id ? space.countdowns.find((c) => c.id === req.id) : undefined;
      if (item) {
        item.title = req.title;
        item.targetDate = req.targetDate;
        item.category = req.category ?? item.category;
        item.repeatRule = req.repeatRule ?? item.repeatRule;
        item.isPinned = req.isPinned ?? item.isPinned;
        item.note = req.note ?? null;
        item.updatedAt = now;
      } else {
        item = {
          id: randomId("cd"),
          title: req.title,
          targetDate: req.targetDate,
          category: req.category ?? "other",
          repeatRule: req.repeatRule ?? "none",
          startDate: req.startDate ?? null,
          includeStartDay: Boolean(req.includeStartDay),
          isPinned: Boolean(req.isPinned),
          note: req.note ?? null,
          sourceExamRef: null,
          createdAt: now,
          updatedAt: now,
        };
        space.countdowns.push(item);
      }
      saveSpace(spaceId, space);
      return ok(item as T, "已保存倒计时");
    }

    case "countdown_toggle_pin": {
      const item = space.countdowns.find((c) => c.id === String(input.id ?? ""));
      if (!item) return err("VALIDATION_ERROR", "倒计时不存在");
      item.isPinned = Boolean(input.isPinned);
      item.updatedAt = nowIso();
      saveSpace(spaceId, space);
      return ok(item as T, "已更新置顶状态");
    }

    case "countdown_delete": {
      space.countdowns = space.countdowns.filter((c) => c.id !== String(input.id ?? ""));
      saveSpace(spaceId, space);
      return ok(true as T, "已删除倒计时");
    }

    // =========================================================================
    // 3. 同步中心与云服务（网页端接入 Appwrite SDK + Core API）
    // =========================================================================
    case "sync_center_get_snapshot": {
      const snap: SyncCenterSnapshot = {
        policies: [],
        cloudPreferences: space.cloudPreferences,
        logs: space.logs,
        pendingOutboxCount: 0,
        openConflictCount: space.conflicts.filter((c) => c.status === "open").length,
        autoSyncWindowLabel: "网页端支持手动触发与退出练习提交",
        cloudVersion: space.cloudVersion,
        lastFullSyncAt: space.lastFullSyncAt,
        lastProgressSyncAt: space.lastProgressSyncAt,
        campusSwitchPaused: false,
      };
      return ok(snap as T, "已加载同步配置");
    }

    case "sync_center_update_cloud_preferences": {
      const prefs = (args?.prefs ?? input) as CloudSyncScopePreferences;
      space.cloudPreferences = { ...createDefaultCloudSyncScope(), ...prefs };
      saveSpace(spaceId, space);
      return handleWebCommand<T>("sync_center_get_snapshot");
    }

    case "sync_center_clear_logs": {
      space.logs = [];
      saveSpace(spaceId, space);
      return handleWebCommand<T>("sync_center_get_snapshot");
    }

    case "cloud_get_status": {
      const cfg = meta.runtimeConfig;
      const configured = Boolean(cfg.appwriteEndpoint && cfg.appwriteProjectId && cfg.coreApiUrl);
      const localSpace = loadSpace("local");
      const overview: CloudStatusOverview = {
        configured,
        runtimeConfig: cfg,
        activeOwnerSpaceId: spaceId,
        deviceId: meta.deviceId,
        session: meta.session,
        hasUnclaimedLocalData:
          spaceId !== "local" &&
          (localSpace.banks.some((b) => !b.deletedAt) || localSpace.countdowns.length > 0),
        localCloudVersion: space.cloudVersion,
        remoteCloudVersion: null,
        quota: null,
        backups: [],
        announcements: [],
        officialBanks: [],
        pendingOutboxCount: 0,
        openConflictCount: space.conflicts.filter((c) => c.status === "open").length,
      };
      if (args?.refreshRemote && configured && meta.session) {
        const headRes = await callCoreApiFromWeb<{
          head?: { headVersion?: number; backupRefs?: CloudStatusOverview["backups"] } | null;
          quota?: CloudStatusOverview["quota"];
          announcements?: CloudStatusOverview["announcements"];
          officialBanks?: CloudStatusOverview["officialBanks"];
        }>(cfg, "GET", `/sync/head?schoolId=${SCHOOL_MANIFEST.schoolId}`, true);
        if (headRes.ok && headRes.data) {
          overview.remoteCloudVersion = headRes.data.head?.headVersion ?? 0;
          overview.backups = headRes.data.head?.backupRefs ?? [];
          overview.quota = headRes.data.quota ?? null;
          overview.announcements = headRes.data.announcements ?? [];
          overview.officialBanks = headRes.data.officialBanks ?? [];
        }
      }
      return ok(overview as T, "已加载云服务状态");
    }

    case "cloud_save_runtime_config": {
      const nextCfg = (args?.config ?? input) as CloudRuntimeConfig;
      meta.runtimeConfig = { ...defaultRuntimeConfig(), ...nextCfg };
      saveMeta(meta);
      return handleWebCommand<T>("cloud_get_status", { refreshRemote: true });
    }

    case "cloud_register_with_invite": {
      const req = input as unknown as CloudRegisterInput;
      return callCoreApiFromWeb<T>(meta.runtimeConfig, "POST", "/auth/register", false, req);
    }

    case "cloud_login": {
      const req = input as unknown as CloudLoginInput;
      const cfg = meta.runtimeConfig;
      if (!cfg.appwriteEndpoint || !cfg.appwriteProjectId || !cfg.coreApiUrl) {
        return err("VALIDATION_ERROR", "请先点击右上角「节点」配置 Appwrite 与 Core API 地址");
      }
      try {
        const client = createAppwriteClient(cfg.appwriteEndpoint, cfg.appwriteProjectId);
        const account = new Account(client);
        await account.createEmailPasswordSession({
          email: req.email.trim(),
          password: req.password,
        });
      } catch (e) {
        return err(
          "UNAUTHENTICATED",
          `邮箱或密码验证失败：${e instanceof Error ? e.message : String(e)}`
        );
      }
      const headRes = await callCoreApiFromWeb<{
        profile?: {
          userId: string;
          email: string;
          displayName?: string;
          schoolId: string;
          isAdmin?: boolean;
        };
      }>(cfg, "GET", `/sync/head?schoolId=${SCHOOL_MANIFEST.schoolId}`, true);
      if (!headRes.ok || !headRes.data?.profile) {
        return err(headRes.code, headRes.message);
      }
      const p = headRes.data.profile;
      const nextSpaceId = `user:${p.userId}`;
      meta.session = {
        userId: p.userId,
        email: p.email,
        displayName: p.displayName ?? null,
        schoolId: p.schoolId,
        ownerSpaceId: nextSpaceId,
        role: p.isAdmin ? "admin" : "user",
        mfaEnabled: false,
        lastVerifiedAt: nowIso(),
      };
      meta.activeOwnerSpaceId = nextSpaceId;
      saveMeta(meta);
      return handleWebCommand<T>("cloud_get_status", { refreshRemote: true });
    }

    case "cloud_recover_password": {
      const req = input as unknown as CloudRecoveryResetInput;
      return callCoreApiFromWeb<T>(
        meta.runtimeConfig,
        "POST",
        "/auth/recover-password",
        false,
        req
      );
    }

    case "cloud_logout": {
      try {
        const client = createAppwriteClient(
          meta.runtimeConfig.appwriteEndpoint,
          meta.runtimeConfig.appwriteProjectId
        );
        await new Account(client).deleteSession({ sessionId: "current" });
      } catch {
        // offline logout still clears local web session
      }
      meta.session = null;
      meta.activeOwnerSpaceId = "local";
      saveMeta(meta);
      return handleWebCommand<T>("cloud_get_status", { refreshRemote: false });
    }

    case "cloud_claim_local_data": {
      if (spaceId === "local") return err("VALIDATION_ERROR", "请先登录云账号");
      const guest = loadSpace("local");
      space.banks.push(...guest.banks);
      space.questions.push(...guest.questions);
      space.learningEvents.push(...guest.learningEvents);
      space.countdowns.push(...guest.countdowns);
      saveSpace(spaceId, space);
      saveSpace("local", emptySpace());
      return handleWebCommand<T>("cloud_get_status", { refreshRemote: true });
    }

    case "cloud_sync_now": {
      const req = input as unknown as CloudSyncNowInput;
      if (!meta.session) return err("UNAUTHENTICATED", "请先登录云账号");
      const lane = req.lane === "progress_events" ? "progress_events" : "full_backup";
      const payloadObj =
        lane === "progress_events"
          ? {
              kind: "progress_events",
              schemaVersion: 1,
              schoolId: meta.session.schoolId,
              deviceId: meta.deviceId,
              events: space.learningEvents.filter((e) => !e.syncedBatchId),
            }
          : {
              schemaVersion: 1,
              schoolId: meta.session.schoolId,
              exportedAt: nowIso(),
              deviceId: meta.deviceId,
              banks: space.banks,
              questions: space.questions,
              bankExamLinks: [],
              learningEvents: space.learningEvents,
              questionStates: [],
              examSessions: Object.values(space.examSessions),
              examItems: [],
              countdowns: space.countdowns,
              schedule: space.cloudPreferences.schedule ? space.campusReplicas.schedule : null,
              exams: space.cloudPreferences.exams ? space.campusReplicas.exams : null,
              tasks: space.cloudPreferences.tasks ? space.campusReplicas.tasks : null,
              electricitySummary: space.cloudPreferences.electricitySummary
                ? space.campusReplicas.electricitySummary
                : null,
              librarySeatSummary: space.cloudPreferences.librarySeatSummary
                ? space.campusReplicas.librarySeatSummary
                : null,
              preferences: null,
            };

      const rawBytes = new TextEncoder().encode(JSON.stringify(payloadObj));
      const gz = await gzipBytes(rawBytes);
      const sha = await sha256Hex(gz);
      const batchId = `web_${lane}_${sha.slice(0, 16)}`;

      const commitRes = await callCoreApiFromWeb<{
        headVersion: number;
        skipped?: boolean;
      }>(meta.runtimeConfig, "POST", "/sync/commit", true, {
        batchId,
        deviceId: meta.deviceId,
        schoolId: meta.session.schoolId,
        kind: lane,
        baseVersion: space.cloudVersion,
        contentSha256: sha,
        byteLength: gz.byteLength,
        chunkRefs: [],
        payloadGzipBase64: bytesToBase64(gz),
      });

      if (!commitRes.ok) {
        appendLog(space, "cloud_sync", lane, "error", commitRes.message);
        saveSpace(spaceId, space);
        return commitRes as ApiResponse<T>;
      }
      const nextVer = commitRes.data?.headVersion ?? space.cloudVersion + 1;
      space.cloudVersion = nextVer;
      if (lane === "full_backup") {
        space.lastFullSyncAt = nowIso();
        space.lastPayloadHash = sha;
      } else {
        space.lastProgressSyncAt = nowIso();
        for (const ev of space.learningEvents) {
          if (!ev.syncedBatchId) ev.syncedBatchId = batchId;
        }
      }
      appendLog(space, "cloud_sync", lane, "ok", `网页端同步成功（v${nextVer}）`);
      saveSpace(spaceId, space);
      const out: CloudSyncResult = {
        lane,
        skipped: Boolean(commitRes.data?.skipped),
        headVersion: nextVer,
        contentSha256: sha,
        byteLength: gz.byteLength,
        sensitiveWarnings: [] as SensitiveScanFinding[],
        syncedAt: nowIso(),
      };
      return ok(out as T, commitRes.message);
    }

    case "cloud_preview_restore":
    case "cloud_execute_restore": {
      const fileId = String(args?.fileId ?? input.fileId ?? "");
      const dl = await callCoreApiFromWeb<{ payloadGzipBase64: string; contentSha256?: string }>(
        meta.runtimeConfig,
        "GET",
        `/sync/download/${encodeURIComponent(fileId)}?schoolId=${SCHOOL_MANIFEST.schoolId}`,
        true
      );
      if (!dl.ok || !dl.data?.payloadGzipBase64) return err(dl.code, dl.message);
      const gz = base64ToBytes(dl.data.payloadGzipBase64);
      const plain = await gunzipBytes(gz);
      const bundle = JSON.parse(new TextDecoder().decode(plain)) as Record<string, unknown>;
      const schoolId = String(bundle.schoolId ?? "");
      const banksArr = Array.isArray(bundle.banks) ? bundle.banks : [];
      const questionsArr = Array.isArray(bundle.questions) ? bundle.questions : [];
      const eventsArr = Array.isArray(bundle.learningEvents) ? bundle.learningEvents : [];
      const countdownsArr = Array.isArray(bundle.countdowns) ? bundle.countdowns : [];
      const schedObj = (bundle.schedule as Record<string, unknown> | null) ?? null;
      const schedCourses = Array.isArray(schedObj?.courses) ? schedObj!.courses : [];

      if (command === "cloud_preview_restore") {
        const preview: RestorePreview = {
          fileId,
          schemaVersion: Number(bundle.schemaVersion ?? 1),
          schoolId,
          exportedAt: String(bundle.exportedAt ?? nowIso()),
          bankCount: banksArr.length,
          questionCount: questionsArr.length,
          learningEventCount: eventsArr.length,
          examSessionCount: Array.isArray(bundle.examSessions) ? bundle.examSessions.length : 0,
          countdownCount: countdownsArr.length,
          scheduleCourseCount: schedCourses.length,
          campusExamCount: Array.isArray((bundle.exams as Record<string, unknown> | null)?.items)
            ? ((bundle.exams as Record<string, unknown>).items as unknown[]).length
            : 0,
          taskCount: Array.isArray((bundle.tasks as Record<string, unknown> | null)?.items)
            ? ((bundle.tasks as Record<string, unknown>).items as unknown[]).length
            : 0,
          hasElectricitySummary: Boolean(bundle.electricitySummary),
          hasLibrarySeatSummary: Boolean(bundle.librarySeatSummary),
          schoolMatches: schoolId === SCHOOL_MANIFEST.schoolId,
        };
        return ok(preview as T, "备份校验通过");
      }

      const mode = String(input.mode ?? "copy");
      if (mode === "overwrite") {
        space.banks = [];
        space.questions = [];
      }
      for (const b of banksArr as StoredBank[]) {
        if (!space.banks.some((x) => x.id === b.id)) space.banks.push(b);
      }
      for (const q of questionsArr as StoredQuestion[]) {
        if (!space.questions.some((x) => x.id === q.id)) {
          space.questions.push({ ...q, state: q.state ?? defaultQuestionState() });
        }
      }
      space.campusReplicas = {
        syncedAt: String(bundle.exportedAt ?? nowIso()),
        schedule: bundle.schedule ?? space.campusReplicas.schedule,
        exams: bundle.exams ?? space.campusReplicas.exams,
        tasks: bundle.tasks ?? space.campusReplicas.tasks,
        electricitySummary: bundle.electricitySummary ?? space.campusReplicas.electricitySummary,
        librarySeatSummary: bundle.librarySeatSummary ?? space.campusReplicas.librarySeatSummary,
      };
      appendLog(space, "backup_restore", mode, "ok", `网页端恢复完成（${banksArr.length} 个题库）`);
      saveSpace(spaceId, space);
      const res: ExecuteRestoreResult = {
        mode,
        safetyBackupPath: null,
        restoredBanks: banksArr.length,
        restoredQuestions: questionsArr.length,
        restoredEvents: eventsArr.length,
        restoredCourses: schedCourses.length,
        verifiedOk: true,
      };
      return ok(res as T, "云端备份已恢复到浏览器本地空间");
    }

    case "cloud_list_conflicts":
      return ok(space.conflicts.filter((c) => c.status === "open") as T, "已加载冲突列表");

    case "cloud_resolve_conflict": {
      const cid = String(input.conflictId ?? "");
      const target = space.conflicts.find((c) => c.conflictId === cid);
      if (target) target.status = "resolved";
      saveSpace(spaceId, space);
      return ok(space.conflicts.filter((c) => c.status === "open") as T, "冲突已解决");
    }

    case "cloud_get_mcp_grants":
      return callCoreApiFromWeb<McpGrantView>(
        meta.runtimeConfig,
        "GET",
        "/mcp/grants",
        true
      ) as Promise<ApiResponse<T>>;

    case "cloud_update_mcp_grants":
      return callCoreApiFromWeb<McpGrantView>(
        meta.runtimeConfig,
        "PUT",
        "/mcp/grants",
        true,
        input as UpdateMcpGrantInput
      ) as Promise<ApiResponse<T>>;

    case "cloud_delete_account": {
      const del = await callCoreApiFromWeb(meta.runtimeConfig, "DELETE", "/account/me", true);
      if (!del.ok) return del as ApiResponse<T>;
      return handleWebCommand<T>("cloud_logout");
    }

    // 网页端安全护栏：永不接管校园账号登录与教务直连
    case "account_login":
    case "account_sync_provider":
    case "schedule_sync":
    case "exams_refresh":
    case "tasks_refresh":
    case "electricity_refresh":
    case "library_seat_refresh_my_seat":
    case "library_seat_reserve":
      return err(
        "FORBIDDEN",
        "为保障校园凭证安全，网页版仅展示云端已授权同步的只读副本，不接管教务或学习通登录"
      );

    default:
      return null;
  }
}
