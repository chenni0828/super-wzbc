import { canonical, diffRecords, hasChanges, keys, type Bundle, type RecordIndex } from "../../packages/sync-core/records";
import { validateSafeExternalBankUrl } from "../../cloud/shared/officialBank";
import { browserAccount, signIn } from "../features/cloud/webAuth";
import { Account } from "appwrite";
import { createAppwriteClient } from "../lib/appwrite";
import type { ApiCode, ApiResponse } from "./contracts";
import { SCHOOL_MANIFEST } from "./schoolConfig";
import {
  formatNavigationPinnedSummary,
  isPlainObject,
  isValidNavigationPreferencePayload,
  MOBILE_PINNED_LIMIT,
  NAV_DESKTOP_PREF_KEY,
  NAV_MOBILE_PREF_KEY,
  parseStoredNavigationValue,
  type NavigationPreferencesSnapshot,
  type SaveNavigationLayoutInput,
} from "../features/navigation";
import { resolveEnabledToolboxFeatureMetas } from "../features/toolbox/catalog";
import type {
  BankDetailResponse,
  ChapterStats,
  DownloadOfficialBankInput,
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
  OfficialBankCatalogResponse,
  OfficialBankDownloadPayload,
  PracticeSessionDetail,
  PublicOfficialBankItem,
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
import {
  changeWebPractice, ensureWebStudy, migrateWebStudy, recordWebExam, replayWebStudy, studyDay,
  webAnalytics, webPlans, type StoredLearningEvent, type WebBankPlan,
} from "../features/question-bank/webStudy";
import type {
  CloudLoginReviewApplyInput,
  CloudLoginInput,
  CloudLogoutInput,
  CloudLogoutPreview,
  CloudRegisterInput,
  CloudRuntimeConfig,
  CloudSessionView,
  CloudSpaceDataSummary,
  CloudStatusOverview,
  CloudSyncNowInput,
  CloudSyncResult,
  ExecuteRestoreResult,
  LoginReviewItem,
  LoginReviewPreview,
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
import type { ClearLocalDataResult } from "../features/system/types";
import type {
  CourseItem,
  ScheduleQuery,
  ScheduleSnapshot,
  UnscheduledCourseItem,
} from "../features/schedule/types";
import type {
  ExamItem,
  ExamsListResponse,
  ExamsQuery,
} from "../features/exams/types";
import type {
  TaskItem as WebTaskItem,
  TasksListResponse as WebTasksListResponse,
  TasksQuery,
  TasksSummary as WebTasksSummary,
} from "../features/tasks/types";
import type {
  ElectricityDetail,
  ElectricitySummary,
} from "../features/electricity/types";
import type {
  LibrarySeatSnapshot,
  ZoneSummary,
} from "../features/library-seat/types";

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
  officialItemId?: string;
  officialVersion?: number;
  officialContentSha256?: string;
  createdAt: string;
  updatedAt: string;
  deletedAt: string | null;
}

interface StoredQuestion {
  id: string;
  bankId: string;
  gradingRevision?: number;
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



interface WebCampusReplicas {
  syncedAt: string | null;
  schedule: unknown | null;
  exams: unknown | null;
  tasks: unknown | null;
  electricitySummary: unknown | null;
  librarySeatSummary: unknown | null;
}

interface WebSpaceStore {
  studyScheduleVersion?: number;
  banks: StoredBank[];
  questions: StoredQuestion[];
  learningEvents: StoredLearningEvent[];
  practiceSessions: Record<string, PracticeSessionDetail>;
  examSessions: Record<string, ExamSessionDetail & { configJson?: string }>;
  countdowns: CountdownItem[];
  campusReplicas: WebCampusReplicas;
  preferences: Record<string, unknown>;
  preferenceRevisions: Record<string, number>;
  preferenceUpdatedAt: Record<string, string>;
  cloudPreferences: CloudSyncScopePreferences;
  cloudVersion: number;
  lastPayloadHash: string | null;
  recordIndex?: RecordIndex;
  pendingCommit?: {
    batchId: string;
    version: number;
    index: RecordIndex;
    fingerprint: string | null;
    includesEvents: boolean;
  };
  lastNightlyCheck?: string;
  progressLimitDay?: string;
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
const IDB_NAME = "superwzbc_v3_web";
const IDB_STORE = "spaces";


const memoryFallback = new Map<string, string>();
const memorySpaces = new Map<string, string>();
let writeChain: Promise<void> = Promise.resolve();

function readStorage(key: string): string | null {
  if (memoryFallback.has(key)) return memoryFallback.get(key) ?? null;
  try {
    if (typeof window !== "undefined" && window.localStorage) {
      return window.localStorage.getItem(key);
    }
  } catch {
    return null;
  }
  return null;
}

function writeStorage(key: string, value: string): void {
  memoryFallback.set(key, value);
  try {
    if (typeof window !== "undefined" && window.localStorage) {
      window.localStorage.setItem(key, value);
      memoryFallback.delete(key);
      return;
    }
  } catch (error) {
    throw new Error(
      `浏览器本地配置保存失败：${error instanceof Error ? error.message : String(error)}`
    );
  }
}

function openWebDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === "undefined") {
      reject(new Error("当前浏览器不支持 IndexedDB"));
      return;
    }
    const request = indexedDB.open(IDB_NAME, 1);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(IDB_STORE)) {
        db.createObjectStore(IDB_STORE);
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("打开 IndexedDB 失败"));
    request.onblocked = () => reject(new Error("IndexedDB 被其他页面占用"));
  });
}

async function idbGetSpace(spaceId: string): Promise<string | null> {
  const db = await openWebDatabase();
  try {
    return await new Promise((resolve, reject) => {
      const request = db
        .transaction(IDB_STORE, "readonly")
        .objectStore(IDB_STORE)
        .get(spaceId);
      request.onsuccess = () =>
        resolve(typeof request.result === "string" ? request.result : null);
      request.onerror = () => reject(request.error ?? new Error("读取浏览器数据库失败"));
    });
  } finally {
    db.close();
  }
}

async function idbSetSpace(spaceId: string, value: string): Promise<void> {
  const db = await openWebDatabase();
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(IDB_STORE, "readwrite");
      tx.objectStore(IDB_STORE).put(value, spaceId);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error("写入浏览器数据库失败"));
      tx.onabort = () => reject(tx.error ?? new Error("浏览器数据库写入事务已中止"));
    });
  } finally {
    db.close();
  }
}

async function idbDeleteSpaces(spaceIds: string[]): Promise<void> {
  if (typeof indexedDB === "undefined") return;
  const db = await openWebDatabase();
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(IDB_STORE, "readwrite");
      const store = tx.objectStore(IDB_STORE);
      for (const spaceId of spaceIds) store.delete(spaceId);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error("删除浏览器数据库缓存失败"));
      tx.onabort = () => reject(tx.error ?? new Error("删除浏览器数据库缓存事务已中止"));
    });
  } finally {
    db.close();
  }
}

async function idbListSpaces(): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (typeof indexedDB === "undefined") {
    for (const [key, value] of memorySpaces) out.set(key, value);
    return out;
  }
  const db = await openWebDatabase();
  try {
    const entries = await new Promise<Array<[IDBValidKey, unknown]>>((resolve, reject) => {
      const tx = db.transaction(IDB_STORE, "readonly");
      const store = tx.objectStore(IDB_STORE);
      const keysRequest = store.getAllKeys();
      const valuesRequest = store.getAll();
      tx.oncomplete = () => {
        const keys = keysRequest.result ?? [];
        const values = valuesRequest.result ?? [];
        resolve(keys.map((key, index) => [key, values[index]]));
      };
      tx.onerror = () => reject(tx.error ?? new Error("枚举浏览器数据库失败"));
      tx.onabort = () => reject(tx.error ?? new Error("枚举浏览器数据库事务已中止"));
    });
    for (const [key, value] of entries) {
      if (typeof key === "string" && typeof value === "string") {
        out.set(key, value);
      }
    }
    return out;
  } finally {
    db.close();
  }
}

async function ensureSpaceLoaded(spaceId: string): Promise<void> {
  if (memorySpaces.has(spaceId)) return;
  const key = `${SPACE_STORAGE_PREFIX}${spaceId}`;
  try {
    const stored = await idbGetSpace(spaceId);
    if (stored !== null) {
      memorySpaces.set(spaceId, stored);
      return;
    }
    const legacy = readStorage(key);
    if (legacy !== null) {
      memorySpaces.set(spaceId, legacy);
      await idbSetSpace(spaceId, legacy);
      try {
        window.localStorage.removeItem(key);
      } catch {
        // 清理旧键失败不影响 IndexedDB 中的新数据
      }
    }
  } catch {
    const legacy = readStorage(key);
    if (legacy !== null) memorySpaces.set(spaceId, legacy);
  }
}

async function flushSpaceWrites(): Promise<void> {
  await writeChain;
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
    preferences: {},
    preferenceRevisions: {},
    preferenceUpdatedAt: {},
    cloudPreferences: createDefaultCloudSyncScope(),
    cloudVersion: 0,
    lastPayloadHash: null,
    lastFullSyncAt: null,
    lastProgressSyncAt: null,
    conflicts: [],
    logs: [],
  };
}

function decodeWebSpace(raw: string): WebSpaceStore {
  try {
    const parsed = JSON.parse(raw) as Partial<WebSpaceStore>;
    return {
      ...emptySpace(),
      ...parsed,
      preferences: isPlainObject(parsed.preferences) ? { ...parsed.preferences } : {},
      preferenceRevisions: isPlainObject(parsed.preferenceRevisions)
        ? (parsed.preferenceRevisions as Record<string, number>)
        : {},
      preferenceUpdatedAt: isPlainObject(parsed.preferenceUpdatedAt)
        ? (parsed.preferenceUpdatedAt as Record<string, string>)
        : {},
      cloudPreferences: { ...createDefaultCloudSyncScope(), ...(parsed.cloudPreferences ?? {}) },
      campusReplicas: { ...emptySpace().campusReplicas, ...(parsed.campusReplicas ?? {}) },
    };
  } catch {
    return emptySpace();
  }
}

function isLocalOnlyWebPrefKey(key: string): boolean {
  return (
    key.startsWith("cloud.") ||
    key === "sync.cloud_scope_prefs" ||
    key === "theme" ||
    key === "app.theme" ||
    key === "superwzbc.theme"
  );
}

function isWebNavigationPrefKey(key: string): boolean {
  return key === NAV_MOBILE_PREF_KEY || key === NAV_DESKTOP_PREF_KEY;
}

function exportableWebPreferences(space: WebSpaceStore): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (!isPlainObject(space.preferences)) return out;
  for (const key of Object.keys(space.preferences).sort()) {
    if (isLocalOnlyWebPrefKey(key)) continue;
    const val = space.preferences[key];
    if (val !== undefined) out[key] = val;
  }
  return out;
}

function buildWebNavigationSnapshot(
  spaceId: string,
  space: WebSpaceStore
): NavigationPreferencesSnapshot {
  const buildSlot = (prefKey: string) => {
    const hasKey =
      isPlainObject(space.preferences) &&
      Object.prototype.hasOwnProperty.call(space.preferences, prefKey);
    const parsed = parseStoredNavigationValue(
      hasKey ? space.preferences[prefKey] : undefined
    );
    return {
      state: parsed.state,
      pinned: parsed.pinned,
      revision: Number(space.preferenceRevisions?.[prefKey] ?? (hasKey ? 1 : 0)),
      updatedAt: space.preferenceUpdatedAt?.[prefKey] ?? null,
      unsupportedVersion: parsed.unsupportedVersion,
    };
  };
  return {
    ownerSpaceId: spaceId,
    mobile: buildSlot(NAV_MOBILE_PREF_KEY),
    desktop: buildSlot(NAV_DESKTOP_PREF_KEY),
  };
}

function extractWebNavPreview(bundle: Bundle, key: string): string[] | null {
  if (!isPlainObject(bundle.preferences)) return null;
  if (!Object.prototype.hasOwnProperty.call(bundle.preferences, key)) return null;
  const parsed = parseStoredNavigationValue(bundle.preferences[key]);
  return parsed.state === "valid" || parsed.state === "unsupported"
    ? parsed.pinned
    : null;
}

function loadSpace(spaceId: string): WebSpaceStore {
  const raw =
    memorySpaces.get(spaceId) ??
    readStorage(`${SPACE_STORAGE_PREFIX}${spaceId}`);
  return raw ? decodeWebSpace(raw) : emptySpace();
}

function clearWebSpaceData(
  source: WebSpaceStore,
  includeQuestionBanks: boolean
): WebSpaceStore {
  if (includeQuestionBanks) return emptySpace();
  return {
    ...emptySpace(),
    banks: source.banks,
    questions: source.questions,
    learningEvents: source.learningEvents,
    practiceSessions: source.practiceSessions,
    examSessions: source.examSessions,
  };
}

const WEB_LIBRARY_ZONE_CATALOG: ReadonlyArray<{ zone: string; building: string }> = [
  { zone: "图书馆4楼", building: "图书馆" },
  { zone: "图书馆3楼", building: "图书馆" },
  { zone: "博闻楼4楼", building: "博闻楼" },
  { zone: "博闻楼3楼", building: "博闻楼" },
  { zone: "经世楼211", building: "经世楼" },
  { zone: "经世楼212", building: "经世楼" },
];

function webRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function webNullableString(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value : null;
}

function webNullableNumber(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim()) {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function parseWebWeeks(raw: unknown): number[] {
  let value = raw;
  if (typeof raw === "string") {
    try {
      value = JSON.parse(raw);
    } catch {
      return [];
    }
  }
  if (!Array.isArray(value)) return [];
  return [...new Set(value.map(Number).filter((n) => Number.isInteger(n) && n > 0))].sort(
    (a, b) => a - b
  );
}

function normalizeWebTermCode(value: unknown): "3" | "12" | "16" | null {
  return value === "3" || value === "12" || value === "16" ? value : null;
}

function computeWebCurrentWeek(
  startDate: string | null,
  override: number | null,
  totalWeeks: number
): number | null {
  if (override !== null && override >= 1) return Math.min(totalWeeks, Math.floor(override));
  if (!startDate) return null;
  const start = Date.parse(`${startDate}T00:00:00+08:00`);
  if (!Number.isFinite(start)) return null;
  const elapsedDays = Math.floor((Date.now() - start) / 86_400_000);
  if (elapsedDays < 0) return 1;
  return Math.min(totalWeeks, Math.floor(elapsedDays / 7) + 1);
}

function buildWebScheduleSnapshot(
  space: WebSpaceStore,
  query: Partial<ScheduleQuery> | undefined
): ScheduleSnapshot | null {
  const raw = webRecord(space.campusReplicas.schedule);
  if (!raw) return null;
  const settings = webRecord(raw.settings) ?? {};
  const terms = (Array.isArray(raw.terms) ? raw.terms : [])
    .map(webRecord)
    .filter((item): item is Record<string, unknown> => item !== null);
  const requestedYear = webNullableString(query?.academicYear);
  const requestedTerm = normalizeWebTermCode(query?.termCode);
  const selected =
    requestedYear || requestedTerm
      ? terms.find(
          (term) =>
            (!requestedYear || term.academicYear === requestedYear) &&
            (!requestedTerm || term.termCode === requestedTerm)
        ) ?? null
      : terms.find(
          (term) =>
            term.academicYear === settings.academicYear &&
            term.termCode === settings.termCode
        ) ??
        terms[terms.length - 1] ??
        null;

  const academicYear =
    webNullableString(selected?.academicYear) ??
    requestedYear ??
    webNullableString(settings.academicYear);
  const termCode =
    normalizeWebTermCode(selected?.termCode) ??
    requestedTerm ??
    normalizeWebTermCode(settings.termCode);
  const totalWeeks = Math.max(
    1,
    Math.floor(
      webNullableNumber(selected?.totalWeeks) ??
        webNullableNumber(settings.totalWeeks) ??
        18
    )
  );
  const morningSections = Math.floor(webNullableNumber(settings.morningSections) ?? 4);
  const afternoonSections = Math.floor(webNullableNumber(settings.afternoonSections) ?? 4);
  const eveningSections = Math.floor(webNullableNumber(settings.eveningSections) ?? 4);
  const startDate =
    webNullableString(selected?.semesterStartDate) ??
    webNullableString(settings.semesterStartDate);
  const override = webNullableNumber(selected?.currentWeekOverride ?? settings.currentWeekOverride);
  const matchesTerm = (item: Record<string, unknown>) =>
    (!academicYear || item.academicYear === academicYear) &&
    (!termCode || item.termCode === termCode);

  const hidden = new Set((Array.isArray(raw.hidden) ? raw.hidden : [])
    .map(webRecord).filter(item => item && matchesTerm(item)).map(item => item?.courseId));
  const courses: CourseItem[] = (Array.isArray(raw.courses) ? raw.courses : [])
    .map(webRecord)
    .filter(
      (item): item is Record<string, unknown> => item !== null && matchesTerm(item) && !hidden.has(item.courseId)
    )
    .map((item) => ({
      id: String(item.courseId ?? ""),
      name: String(item.name ?? ""),
      teacher: webNullableString(item.teacher),
      location: webNullableString(item.location),
      campus: webNullableString(item.campus),
      courseCode: webNullableString(item.courseCode),
      courseMark: webNullableString(item.courseMark),
      courseMarkLabel: webNullableString(item.courseMarkLabel),
      credits: webNullableString(item.credits),
      courseNature: webNullableString(item.courseNature),
      teachingClass: webNullableString(item.teachingClass),
      weekday: Math.max(1, Math.floor(webNullableNumber(item.weekday) ?? 1)),
      startSection: Math.max(1, Math.floor(webNullableNumber(item.startSection) ?? 1)),
      endSection: Math.max(1, Math.floor(webNullableNumber(item.endSection) ?? 1)),
      weeks: parseWebWeeks(item.weeksJson),
      weeksText: webNullableString(item.weeksText),
      note: webNullableString(item.note),
    }));

  const unscheduledCourses: UnscheduledCourseItem[] = (
    Array.isArray(raw.unscheduledCourses) ? raw.unscheduledCourses : []
  )
    .map(webRecord)
    .filter(
      (item): item is Record<string, unknown> => item !== null && matchesTerm(item)
    )
    .map((item) => ({
      id: String(item.courseId ?? ""),
      name: String(item.name ?? ""),
      teacher: webNullableString(item.teacher),
      weeksText: webNullableString(item.weeksText),
      credits: webNullableString(item.credits),
      campus: webNullableString(item.campus),
      category: webNullableString(item.category),
      description: webNullableString(item.description),
    }));

  const periodTimes = (Array.isArray(settings.periodTimes) ? settings.periodTimes : [])
    .map(webRecord)
    .filter((item): item is Record<string, unknown> => item !== null)
    .map((item) => ({
      section: Math.floor(webNullableNumber(item.section) ?? 0),
      startTime: String(item.startTime ?? ""),
      endTime: String(item.endTime ?? ""),
    }))
    .filter((item) => item.section > 0 && item.startTime && item.endTime);

  return {
    status: "cloud_replica",
    academicYear,
    termCode,
    semesterLabel:
      webNullableString(selected?.semesterLabel) ??
      webNullableString(settings.semesterLabel),
    semesterStartDate: startDate,
    currentWeek: computeWebCurrentWeek(startDate, override, totalWeeks),
    totalWeeks,
    maxSections: morningSections + afternoonSections + eveningSections,
    showWeekend: settings.showWeekend !== false,
    showNonCurrentWeek: settings.showNonCurrentWeek === true,
    morningSections,
    afternoonSections,
    eveningSections,
    weekStartDay: settings.weekStartDay === 7 ? 7 : 1,
    courses,
    unscheduledCourses,
    periodTimes,
    lastSyncedAt: space.campusReplicas.syncedAt,
  };
}

function buildWebExamsResponse(
  space: WebSpaceStore,
  query?: ExamsQuery
): ExamsListResponse | null {
  const raw = webRecord(space.campusReplicas.exams);
  if (!raw) return null;
  const terms = (Array.isArray(raw.terms) ? raw.terms : [])
    .map(webRecord)
    .filter((item): item is Record<string, unknown> => item !== null);
  const requestedYear = webNullableString(query?.academicYear);
  const requestedTerm = normalizeWebTermCode(query?.termCode);
  const requestedType = webNullableString(query?.examTypeId);
  const selected =
    requestedYear || requestedTerm || requestedType
      ? terms.find(
          (term) =>
            (!requestedYear || term.academicYear === requestedYear) &&
            (!requestedTerm || term.termCode === requestedTerm) &&
            (!requestedType || term.examTypeId === requestedType)
        ) ?? null
      : terms[terms.length - 1] ?? null;
  const year = webNullableString(selected?.academicYear) ?? requestedYear;
  const term = normalizeWebTermCode(selected?.termCode) ?? requestedTerm;
  const examTypeId =
    webNullableString(selected?.examTypeId) ?? requestedType ?? (selected ? "" : null);

  const items: ExamItem[] = (Array.isArray(raw.items) ? raw.items : [])
    .map(webRecord)
    .filter(
      (item): item is Record<string, unknown> =>
        item !== null &&
        (!year || item.academicYear === year) &&
        (!term || item.termCode === term) &&
        (examTypeId === null ||
          (examTypeId === "" && !selected) ||
          item.examTypeId === examTypeId)
    )
    .map((item) => ({
      id: String(item.examId ?? ""),
      courseName: String(item.courseName ?? ""),
      examName: String(item.examName ?? ""),
      startsAt: webNullableString(item.startsAt),
      endsAt: webNullableString(item.endsAt),
      location: webNullableString(item.location),
      campus: webNullableString(item.campus),
      examMethod: webNullableString(item.examMethod),
      retakeFlag: webNullableString(item.retakeFlag),
      courseCode: webNullableString(item.courseCode),
      teachingClass: webNullableString(item.teachingClass),
      college: webNullableString(item.college),
      note: webNullableString(item.note),
    }));
  return {
    semesterLabel: webNullableString(selected?.semesterLabel),
    items,
    lastSyncedAt: space.campusReplicas.syncedAt,
  };
}

function buildWebTaskItems(space: WebSpaceStore): WebTaskItem[] | null {
  const raw = webRecord(space.campusReplicas.tasks);
  if (!raw || !Array.isArray(raw.items)) return null;
  const tasks = new Set((Array.isArray(raw.ignoredTasks) ? raw.ignoredTasks : []).map(t => t.taskId));
  const courses = Array.isArray(raw.ignoredCourses) ? raw.ignoredCourses : [];
  return raw.items
    .map(webRecord)
    .filter((item): item is Record<string, unknown> => item !== null)
    .filter(item => !tasks.has(item.taskId) && !courses.some(course =>
      course.courseId ? course.courseId === item.courseId : course.courseName && course.courseName === item.courseName))
    .map((item) => {
      const rawType = String(item.eventType ?? "other");
      const eventType =
        rawType === "work" || rawType === "exam" ? rawType : "other";
      const rawStatus = String(item.status ?? "pending");
      const status =
        rawStatus === "completed" || rawStatus === "overdue"
          ? rawStatus
          : "pending";
      return {
        id: String(item.taskId ?? ""),
        eventType,
        title: String(item.title ?? ""),
        courseName: webNullableString(item.courseName),
        courseId: webNullableString(item.courseId),
        sourceProvider: String(item.sourceProvider ?? "chaoxing"),
        dueAt: webNullableString(item.dueAt),
        timeRange: webNullableString(item.timeRange),
        remainHint: webNullableString(item.remainHint),
        questionNum: webNullableNumber(item.questionNum),
        actionUrl: null,
        status,
        ignored: false,
        ignoredByCourse: false,
      } satisfies WebTaskItem;
    });
}

function buildWebTasksListResponse(
  space: WebSpaceStore,
  query?: TasksQuery
): WebTasksListResponse | null {
  const allItems = buildWebTaskItems(space);
  if (!allItems) return null;
  const pendingCount = allItems.filter((item) => item.status === "pending").length;
  const overdueCount = allItems.filter((item) => item.status === "overdue").length;
  const completedCount = allItems.filter((item) => item.status === "completed").length;
  const filter = query?.filter ?? "pending";
  const items = allItems.filter((item) => {
    if (filter === "all_including_ignored") return true;
    if (filter === "all") return !item.ignored;
    return !item.ignored && item.status === filter;
  });
  return {
    items,
    pendingCount,
    overdueCount,
    completedCount,
    ignoredCount: 0,
    ignoredCourses: [],
    ignoredTasks: [],
    lastSyncedAt: space.campusReplicas.syncedAt,
    failedCourses: null,
    syncWarning: null,
  };
}

function buildWebTasksSummary(space: WebSpaceStore): WebTasksSummary | null {
  const items = buildWebTaskItems(space);
  if (!items) return null;
  const byDue = (a: WebTaskItem, b: WebTaskItem) =>
    (a.dueAt ? Date.parse(a.dueAt) : Number.POSITIVE_INFINITY) -
    (b.dueAt ? Date.parse(b.dueAt) : Number.POSITIVE_INFINITY);
  const pending = items.filter((item) => item.status === "pending").sort(byDue);
  const overdue = items.filter((item) => item.status === "overdue").sort(byDue);
  return {
    pendingCount: pending.length,
    overdueCount: overdue.length,
    nearestPendingTitle: pending[0]?.title ?? null,
    nearestPendingDueAt: pending[0]?.dueAt ?? null,
    nearestOverdueTitle: overdue[0]?.title ?? null,
    nearestOverdueDueAt: overdue[0]?.dueAt ?? null,
    lastSyncedAt: space.campusReplicas.syncedAt,
    failedCourses: null,
    syncWarning: null,
  };
}

function buildWebElectricitySummary(space: WebSpaceStore): ElectricitySummary | null {
  const raw = webRecord(space.campusReplicas.electricitySummary);
  if (!raw) return null;
  return {
    roomLabel: null,
    customRoomAlias: null,
    remainingKwh: webNullableNumber(raw.remainingKwh),
    avgDailyKwh: webNullableNumber(raw.avgDailyKwh),
    estimatedDaysLeft: webNullableNumber(raw.estimatedDaysLeft),
    predictedDepletionAt: webNullableString(raw.predictedDepletionAt),
    totalUsedKwh: webNullableNumber(raw.totalUsedKwh),
    totalRechargedKwh: null,
    latestReadingDate: webNullableString(raw.latestReadingDate),
    tariffCnyPerKwh: null,
    lastSyncedAt: webNullableString(raw.lastSyncedAt) ?? space.campusReplicas.syncedAt,
  };
}

function buildWebLibrarySeatSnapshot(space: WebSpaceStore): LibrarySeatSnapshot | null {
  const raw = webRecord(space.campusReplicas.librarySeatSummary);
  if (!raw) return null;
  const shifted = new Date(Date.now() + 8 * 3600 * 1000);
  const minutes = shifted.getUTCHours() * 60 + shifted.getUTCMinutes();
  const isOpen = minutes >= 7 * 60 && minutes <= 21 * 60;
  const currentTimeShanghai = `${String(shifted.getUTCHours()).padStart(2, "0")}:${String(
    shifted.getUTCMinutes()
  ).padStart(2, "0")}`;
  const zones: ZoneSummary[] = WEB_LIBRARY_ZONE_CATALOG.map((zone) => ({
    zone: zone.zone,
    building: zone.building,
    availableCount: null,
    totalCount: null,
    fetchedAt: null,
  }));
  return {
    mySeat: {
      hasSeat: Boolean(raw.hasSeat),
      zone: webNullableString(raw.zone),
      subarea: webNullableString(raw.subarea),
      seatNumber: null,
      seatLabel: null,
      seatId: null,
      startTime: null,
      daysSinceStart: webNullableNumber(raw.daysSinceStart),
      totalAttendanceDays: webNullableNumber(raw.totalAttendanceDays),
      absenceDays: webNullableNumber(raw.absenceDays),
      remainingAbsenceQuota: webNullableNumber(raw.remainingAbsenceQuota),
      attendanceTargetDays: Number(raw.attendanceTargetDays ?? 22),
      cycleTotalDays: Number(raw.cycleTotalDays ?? 30),
      checkInTime: null,
      checkedInToday: Boolean(raw.checkedInToday),
      lastSyncedAt: webNullableString(raw.lastSyncedAt) ?? space.campusReplicas.syncedAt,
    },
    zones,
    activeZone: null,
    openWindow: {
      isOpen,
      windowLabel: "07:00 ~ 21:00",
      currentTimeShanghai,
      hint: "每日 07:00 ~ 21:00 开放预约与现场扫码考勤",
    },
    lastSyncedAt: webNullableString(raw.lastSyncedAt) ?? space.campusReplicas.syncedAt,
  };
}

function saveSpace(spaceId: string, space: WebSpaceStore): void {
  const serialized = JSON.stringify(space);
  memorySpaces.set(spaceId, serialized);
  writeChain = writeChain
    .catch(() => undefined)
    .then(() => idbSetSpace(spaceId, serialized))
    .catch(async (error) => {
      const key = `${SPACE_STORAGE_PREFIX}${spaceId}`;
      try {
        writeStorage(key, serialized);
        memoryFallback.delete(key);
      } catch (fallbackError) {
        throw fallbackError instanceof Error ? fallbackError : error;
      }
    });
}

async function clearWebAccountSpaceCache(spaceId: string): Promise<void> {
  const keys = [spaceId, `${spaceId}:pre_restore`];
  await flushSpaceWrites();
  let indexedDbError: unknown = null;
  try {
    await idbDeleteSpaces(keys);
  } catch (error) {
    indexedDbError = error;
  }
  for (const key of keys) {
    memorySpaces.delete(key);
    const storageKey = `${SPACE_STORAGE_PREFIX}${key}`;
    memoryFallback.delete(storageKey);
    try {
      if (typeof window !== "undefined" && window.localStorage) {
        if (typeof window.localStorage.removeItem === "function") {
          window.localStorage.removeItem(storageKey);
        }
      }
    } catch (error) {
      throw new Error(
        `清除浏览器本地缓存失败：${error instanceof Error ? error.message : String(error)}`
      );
    }
  }
  await flushSpaceWrites();
  if (indexedDbError) {
    throw indexedDbError instanceof Error
      ? indexedDbError
      : new Error("清除浏览器数据库缓存失败");
  }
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

function scanWebSensitiveText(space: Pick<WebSpaceStore, "questions" | "countdowns">): SensitiveScanFinding[] {
  const findings: SensitiveScanFinding[] = [];
  const inspect = (
    entityType: string,
    entityId: string,
    field: string,
    value: unknown
  ) => {
    if (typeof value !== "string" || !value.trim()) return;
    let reason: string | null = null;
    if (/(?<!\d)1[3-9]\d{9}(?!\d)/.test(value)) {
      reason = "包含疑似中国大陆手机号";
    } else if (/(?<!\d)\d{17}[\dXx](?!\d)/.test(value)) {
      reason = "包含疑似 18 位身份证号";
    } else if (/密码[:：]|password\s*=/i.test(value)) {
      reason = "包含疑似明文密码备注";
    }
    if (reason) {
      findings.push({
        entityType,
        entityId,
        field,
        reason,
        preview: value.slice(0, 48),
      });
    }
  };
  for (const question of space.questions) {
    inspect("question", question.id, "stem", question.stem);
    inspect("question", question.id, "userNote", question.userNote);
    inspect("question", question.id, "explanation", question.explanation);
  }
  for (const countdown of space.countdowns) {
    inspect("countdown", countdown.id, "note", countdown.note);
  }
  return findings.slice(0, 20);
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
  const date = state.srsDueAt && studyDay(state.srsDueAt);
  const isDue = Boolean(date && date <= studyDay(nowIso()));
  return { ...state, isDue };
}

function parseBackupJson<T>(value: unknown): T | undefined {
  if (value === null || value === undefined) return undefined;
  if (typeof value === "string") {
    try {
      return JSON.parse(value) as T;
    } catch {
      return undefined;
    }
  }
  if (typeof value === "object") return value as T;
  return undefined;
}

function normalizeBackupQuestion(
  raw: Record<string, unknown>,
  state: QuestionStateView | undefined,
  idOverride?: string,
  bankIdOverride?: string
): StoredQuestion {
  const options =
    Array.isArray(raw.options)
      ? (raw.options as QuestionOption[])
      : (parseBackupJson<QuestionOption[]>(raw.optionsJson) ?? []);
  let answer =
    raw.answer && typeof raw.answer === "object"
      ? (raw.answer as QuestionAnswer)
      : parseBackupJson<QuestionAnswer>(raw.answerJson);
  if (!answer && typeof raw.answerJson === "string") {
    try {
      const direct = JSON.parse(raw.answerJson) as unknown;
      if (typeof direct === "string") {
        answer =
          raw.questionType === "single_choice"
            ? { kind: "single", choice: direct }
            : { kind: "text", text: direct };
      }
    } catch {
      // 由下方统一校验
    }
  }
  if (!answer || typeof answer.kind !== "string") {
    throw new Error(`云端题目 ${String(raw.id ?? "")} 的答案格式无法识别`);
  }
  const questionType = String(raw.questionType ?? "single_choice") as QuestionType;
  return {
    id: idOverride ?? String(raw.id ?? ""),
    bankId: bankIdOverride ?? String(raw.bankId ?? ""),
    questionType,
    typeLabel: String(raw.typeLabel ?? QUESTION_TYPE_LABELS[questionType] ?? ""),
    chapter: String(raw.chapter ?? ""),
    section: String(raw.section ?? ""),
    orderInBank: Number(raw.orderInBank ?? 0),
    stem: String(raw.stem ?? ""),
    options,
    answer,
    explanation: typeof raw.explanation === "string" ? raw.explanation : null,
    userNote: typeof raw.userNote === "string" ? raw.userNote : null,
    fingerprint: String(raw.fingerprint ?? randomId("fp")),
    createdAt: String(raw.createdAt ?? nowIso()),
    updatedAt: String(raw.updatedAt ?? nowIso()),
    deletedAt: typeof raw.deletedAt === "string" ? raw.deletedAt : null,
    state: state ?? (raw.state as QuestionStateView | undefined) ?? defaultQuestionState(),
  };
}

function restoreWebBundle(
  space: WebSpaceStore,
  bundle: Record<string, unknown>,
  mode: string,
  applyPreferences = true
): { banks: number; questions: number; events: number; courses: number } {
  const overwrite = mode === "overwrite";
  const banksRaw = Array.isArray(bundle.banks) ? bundle.banks : [];
  const questionsRaw = Array.isArray(bundle.questions) ? bundle.questions : [];
  const statesRaw = Array.isArray(bundle.questionStates) ? bundle.questionStates : [];
  const eventsRaw = Array.isArray(bundle.learningEvents) ? bundle.learningEvents : [];
  const examSessionsRaw = Array.isArray(bundle.examSessions) ? bundle.examSessions : [];
  const examItemsRaw = Array.isArray(bundle.examItems) ? bundle.examItems : [];
  const bankExamLinksRaw = Array.isArray(bundle.bankExamLinks) ? bundle.bankExamLinks : [];
  const countdownsRaw = Array.isArray(bundle.countdowns) ? bundle.countdowns : [];
  const hasStudy =
    banksRaw.length > 0 ||
    questionsRaw.length > 0 ||
    statesRaw.length > 0 ||
    eventsRaw.length > 0 ||
    examSessionsRaw.length > 0 ||
    examItemsRaw.length > 0 ||
    bankExamLinksRaw.length > 0;
  if (bundle.questionBankIncluded === false && hasStudy) {
    throw new Error("备份的题库范围和实际内容不一致");
  }
  const bankIncluded =
    bundle.questionBankIncluded !== false &&
    (hasStudy || bundle.questionBankIncluded === true);

  if (overwrite) {
    space.countdowns = [];
    space.conflicts = [];
    if (bankIncluded) {
      space.banks = [];
      space.questions = [];
      space.learningEvents = [];
      space.practiceSessions = {};
      space.examSessions = {};
    }
  }

  const bankMap = new Map<string, string>();
  if (bankIncluded) {
    for (const rawValue of banksRaw) {
      const raw = rawValue as Record<string, unknown>;
      const originalId = String(raw.id ?? "");
      if (!originalId) throw new Error("备份题库缺少编号");
      let targetId = originalId;
      if (space.banks.some((bank) => bank.id === targetId)) {
        if (!overwrite) targetId = randomId("bank");
        else throw new Error(`备份题库 ID 与其他数据空间冲突：${targetId}`);
      }
      bankMap.set(originalId, targetId);
      const restoredBank: StoredBank = {
        id: targetId,
        name:
          targetId === originalId
            ? String(raw.name ?? "云端题库")
            : `${String(raw.name ?? "云端题库")}（云端副本）`,
        description: typeof raw.description === "string" ? raw.description : null,
        targetExamDate: typeof raw.targetExamDate === "string" ? raw.targetExamDate : null,
        shuffleOptionsDefault: Boolean(raw.shuffleOptionsDefault),
        wrongAutoResolveStreak: Number(raw.wrongAutoResolveStreak ?? 2),
        dailyNewLimit: Number(raw.dailyNewLimit ?? 20),
        dailyPlanMode: raw.dailyPlanMode === "custom" ? "custom" : "auto",
        examFinishBufferDays: Number(raw.examFinishBufferDays ?? 1),
        createdAt: String(raw.createdAt ?? nowIso()),
        updatedAt: String(raw.updatedAt ?? nowIso()),
        deletedAt: typeof raw.deletedAt === "string" ? raw.deletedAt : null,
      };
      if (typeof raw.officialItemId === "string" && raw.officialItemId.trim()) {
        restoredBank.officialItemId = raw.officialItemId.trim();
      }
      if (typeof raw.officialVersion === "number" && Number.isFinite(raw.officialVersion) && raw.officialVersion > 0) {
        restoredBank.officialVersion = Math.trunc(raw.officialVersion);
      }
      if (typeof raw.officialContentSha256 === "string" && raw.officialContentSha256.trim()) {
        restoredBank.officialContentSha256 = raw.officialContentSha256.trim();
      }
      space.banks.push(restoredBank);
    }
  }

  const stateMap = new Map<string, QuestionStateView>();
  for (const rawValue of statesRaw) {
    const raw = rawValue as Record<string, unknown>;
    const questionId = String(raw.questionId ?? "");
    if (!questionId) continue;
    stateMap.set(questionId, {
      attemptsCount: Number(raw.attemptsCount ?? 0),
      correctCount: Number(raw.correctCount ?? 0),
      wrongCount: Number(raw.wrongCount ?? 0),
      consecutiveCorrect: Number(raw.consecutiveCorrect ?? 0),
      isWrong: Boolean(raw.isWrong),
      wrongReason:
        raw.wrongReason === "unknown"
          ? "unknown"
          : raw.wrongReason === "wrong"
            ? "wrong"
            : null,
      isFavorite: Boolean(raw.isFavorite),
      lastResult: typeof raw.lastResult === "string" ? raw.lastResult : null,
      lastAnsweredAt: typeof raw.lastAnsweredAt === "string" ? raw.lastAnsweredAt : null,
      srsStage: Number(raw.srsStage ?? 0),
      srsEase: Number(raw.srsEase ?? 2.5),
      srsIntervalMinutes: Number(raw.srsIntervalMinutes ?? 0),
      srsDueAt: typeof raw.srsDueAt === "string" ? raw.srsDueAt : null,
      isDue: false,
    });
  }

  const questionMap = new Map<string, string>();
  let restoredQuestions = 0;
  if (bankIncluded) {
    for (const rawValue of questionsRaw) {
      const raw = rawValue as Record<string, unknown>;
      const originalId = String(raw.id ?? "");
      const mappedBankId = bankMap.get(String(raw.bankId ?? ""));
      if (!originalId || !mappedBankId) throw new Error("备份题目缺少编号或对应题库");
      let targetId = originalId;
      if (space.questions.some((question) => question.id === targetId)) {
        if (!overwrite) targetId = randomId("q");
        else throw new Error(`备份题目 ID 与其他数据空间冲突：${targetId}`);
      }
      questionMap.set(originalId, targetId);
      space.questions.push(
        normalizeBackupQuestion(raw, stateMap.get(originalId), targetId, mappedBankId)
      );
      restoredQuestions += 1;
    }
  }

  let restoredEvents = 0;
  if (bankIncluded) {
    const eventIdMap = new Map<string, string>();
    for (const rawValue of eventsRaw) {
      const raw = rawValue as Record<string, unknown>;
      const originalEventId = String(raw.eventId ?? "");
      if (!originalEventId || eventIdMap.has(originalEventId)) throw new Error("学习记录缺少编号或编号重复");
      let targetEventId = originalEventId;
      if (space.learningEvents.some((event) => event.eventId === targetEventId)) {
        if (!overwrite) targetEventId = randomId("ev");
        else continue;
      }
      eventIdMap.set(originalEventId, targetEventId);
    }
    for (const rawValue of eventsRaw) {
      const raw = rawValue as Record<string, unknown>;
      const originalEventId = String(raw.eventId ?? "");
      const mappedEventId = eventIdMap.get(originalEventId);
      if (!mappedEventId) continue;
      const originalBankId = String(raw.bankId ?? "");
      const originalQuestionId = String(raw.questionId ?? "");
      const rawTargetId = typeof raw.targetEventId === "string" ? raw.targetEventId : null;
      space.learningEvents.push({
        eventId: mappedEventId,
        deviceId: String(raw.deviceId ?? "cloud"),
        bankId: bankMap.get(originalBankId) ?? originalBankId,
        questionId: questionMap.get(originalQuestionId) ?? originalQuestionId,
        eventType: raw.eventType === "memory_rate" ? "answer" : String(raw.eventType ?? "answer"),
        targetEventId: rawTargetId ? (eventIdMap.get(rawTargetId) ?? rawTargetId) : null,
        sourceMode: typeof raw.sourceMode === "string" ? raw.sourceMode : null,
        rating: typeof raw.rating === "number" ? raw.rating : null,
        result: typeof raw.result === "string" ? raw.result : null,
        boolValue: typeof raw.boolValue === "boolean" ? raw.boolValue : null,
        occurredAt: String(raw.occurredAt ?? nowIso()),
        syncedBatchId: mode === "guest" ? null : "restored",
      });
      restoredEvents += 1;
    }
  }

  let hasPinnedCountdown = space.countdowns.some((item) => item.isPinned);
  for (const rawValue of countdownsRaw) {
    const raw = rawValue as Record<string, unknown>;
    const originalId = String(raw.id ?? "");
    if (raw.deletedAt) continue;
    if (!originalId) throw new Error("备份倒计时缺少编号");
    let targetId = originalId;
    if (space.countdowns.some((item) => item.id === targetId)) {
      if (!overwrite) targetId = randomId("cd");
      else throw new Error(`备份倒计时 ID 与其他数据空间冲突：${targetId}`);
    }
    const shouldPin = Boolean(raw.isPinned) && !hasPinnedCountdown;
    if (shouldPin) hasPinnedCountdown = true;
    space.countdowns.push({
      ...(raw as unknown as CountdownItem),
      id: targetId,
      title: String(raw.title ?? ""),
      targetDate: String(raw.targetDate ?? ""),
      category:
        raw.category === "study" ||
        raw.category === "holiday" ||
        raw.category === "anniversary"
          ? raw.category
          : "life",
      repeatRule:
        raw.repeatRule === "weekly" ||
        raw.repeatRule === "monthly" ||
        raw.repeatRule === "yearly"
          ? raw.repeatRule
          : "none",
      startDate: typeof raw.startDate === "string" ? raw.startDate : null,
      includeStartDay: Boolean(raw.includeStartDay),
      isPinned: shouldPin,
      note: typeof raw.note === "string" ? raw.note : null,
      sourceExamRef: typeof raw.sourceExamRef === "string" ? raw.sourceExamRef : null,
      createdAt: String(raw.createdAt ?? nowIso()),
      updatedAt: String(raw.updatedAt ?? nowIso()),
    });
  }

  if (bankIncluded) {
    const sessionsRaw = Array.isArray(bundle.examSessions) ? bundle.examSessions : [];
    const itemsRaw = Array.isArray(bundle.examItems) ? [...bundle.examItems] : [];
    for (const rawValue of sessionsRaw) {
      const raw = webRecord(rawValue.summary) ?? rawValue as Record<string, unknown>;
      if (rawValue.summary && Array.isArray(rawValue.items)) {
        for (const item of rawValue.items) itemsRaw.push({
          ...item.question, ...item, examId: raw.id, questionId: item.question?.id,
          userAnswerJson: JSON.stringify(item.userAnswer ?? null),
        });
      }
      const originalId = String(raw.id ?? "");
      const mappedBankId = bankMap.get(String(raw.bankId ?? ""));
      if (!originalId || !mappedBankId) throw new Error("模拟考缺少编号或对应题库");
      let targetId = originalId;
      if (space.examSessions[targetId]) {
        if (!overwrite) targetId = randomId("exam");
        else delete space.examSessions[targetId];
      }
      const bankName = space.banks.find((bank) => bank.id === mappedBankId)?.name ?? "";
      const items = itemsRaw
        .filter(
          (item) =>
            String((item as Record<string, unknown>).examId ?? "") === originalId
        )
        .map((itemValue) => {
          const item = itemValue as Record<string, unknown>;
          const originalQuestionId = String(item.questionId ?? "");
          const targetQuestionId = questionMap.get(originalQuestionId) ?? originalQuestionId;
          const question = normalizeBackupQuestion(
              { ...item, id: targetQuestionId, bankId: mappedBankId },
              stateMap.get(originalQuestionId),
              targetQuestionId,
              mappedBankId
            );
          return {
            itemOrder: Number(item.itemOrder ?? 0),
            maxScore: Number(item.maxScore ?? 1),
            userAnswer: parseBackupJson<UserAnswer>(item.userAnswerJson) ?? null,
            isFlagged: Boolean(item.isFlagged),
            isCorrect: typeof item.isCorrect === "boolean" ? item.isCorrect : null,
            earnedScore: typeof item.earnedScore === "number" ? item.earnedScore : null,
            question: toQuestionItem(question, bankName),
          };
        })
        .sort((a, b) => a.itemOrder - b.itemOrder);
      const summary: ExamSessionSummary = {
        id: targetId,
        bankId: mappedBankId,
        title: String(raw.title ?? "云端模拟考"),
        durationMinutes: Number(raw.durationMinutes ?? 0),
        totalScore: Number(raw.totalScore ?? 0),
        earnedScore: typeof raw.earnedScore === "number" ? raw.earnedScore : null,
        status: String(raw.status ?? "completed"),
        questionCount: items.length,
        startedAt: String(raw.startedAt ?? nowIso()),
        submittedAt: typeof raw.submittedAt === "string" ? raw.submittedAt : null,
        elapsedSeconds: Number(raw.elapsedSeconds ?? 0),
      };
      space.examSessions[targetId] = {
        configJson: typeof raw.configJson === "string" ? raw.configJson : rawValue.configJson ?? "{}",
        summary,
        bankName,
        objectiveEarned: items
          .filter((item) => item.isCorrect !== null)
          .reduce((sum, item) => sum + (item.earnedScore ?? 0), 0),
        objectiveTotal: items
          .filter((item) => item.isCorrect !== null)
          .reduce((sum, item) => sum + item.maxScore, 0),
        subjectiveTotal: items
          .filter((item) => item.isCorrect === null)
          .reduce((sum, item) => sum + item.maxScore, 0),
        pendingSubjectiveCount: items.filter((item) => item.isCorrect === null).length,
        wrongQuestionIds: items
          .filter((item) => item.isCorrect === false)
          .map((item) => item.question.id),
        items,
      };
    }
  }

  if (applyPreferences && isPlainObject(bundle.preferences)) {
    for (const [prefKey, prefVal] of Object.entries(bundle.preferences)) {
      if (prefVal === undefined || isLocalOnlyWebPrefKey(prefKey)) continue;
      if (isWebNavigationPrefKey(prefKey) && !isValidNavigationPreferencePayload(prefVal)) {
        continue;
      }
      const hasExisting = Object.prototype.hasOwnProperty.call(space.preferences, prefKey);
      if (overwrite || !hasExisting) {
        space.preferences[prefKey] = structuredClone(prefVal);
        space.preferenceRevisions[prefKey] =
          Number(space.preferenceRevisions[prefKey] ?? 0) + 1;
        space.preferenceUpdatedAt[prefKey] = String(bundle.exportedAt ?? nowIso());
      }
    }
  }

  space.campusReplicas = {
    syncedAt: String(bundle.exportedAt ?? nowIso()),
    schedule:
      bundle.schedule !== null && bundle.schedule !== undefined
        ? bundle.schedule
        : space.campusReplicas.schedule,
    exams:
      bundle.exams !== null && bundle.exams !== undefined
        ? bundle.exams
        : space.campusReplicas.exams,
    tasks:
      bundle.tasks !== null && bundle.tasks !== undefined
        ? bundle.tasks
        : space.campusReplicas.tasks,
    electricitySummary:
      bundle.electricitySummary !== null && bundle.electricitySummary !== undefined
        ? bundle.electricitySummary
        : space.campusReplicas.electricitySummary,
    librarySeatSummary:
      bundle.librarySeatSummary !== null && bundle.librarySeatSummary !== undefined
        ? bundle.librarySeatSummary
        : space.campusReplicas.librarySeatSummary,
  };
  const schedule = bundle.schedule as Record<string, unknown> | null | undefined;
  const courses = schedule && Array.isArray(schedule.courses) ? schedule.courses.length : 0;
  if (bankIncluded && statesRaw.length) migrateWebStudy(space, true);
  return {
    banks: bankIncluded ? banksRaw.length : 0,
    questions: restoredQuestions,
    events: restoredEvents,
    courses,
  };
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

function computeBankSummary(bank: StoredBank, allQuestions: StoredQuestion[], study: WebBankPlan): QuestionBankSummary {
  const qs = allQuestions.filter((q) => q.bankId === bank.id && !q.deletedAt);
  const answeredCount = qs.filter((q) => q.state.attemptsCount > 0).length;
  const masteredCount = qs.filter((q) => q.state.srsStage >= 2 && !q.state.isWrong).length;
  const wrongCount = qs.filter((q) => q.state.isWrong).length;
  const favoriteCount = qs.filter((q) => q.state.isFavorite).length;
  const { plan, daysUntilExam } = study;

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
    dueCount: plan.reviewDue,
    todayNewRemaining: plan.newRemaining,
    wrongCount,
    favoriteCount,
    ...(bank.officialItemId
      ? {
          officialItemId: bank.officialItemId,
          officialVersion: bank.officialVersion ?? null,
          officialContentSha256: bank.officialContentSha256 ?? null,
        }
      : {}),
    createdAt: bank.createdAt,
    updatedAt: bank.updatedAt,
  };
}

function legacyOfficialFingerprintAliases(fp: string): string[] {
  if (!fp.startsWith("official:")) return [];
  const rest = fp.slice("official:".length);
  let prefix = "official:";
  let body = rest;
  if (rest.startsWith("repeat:")) {
    const afterRepeat = rest.slice("repeat:".length);
    const sep = afterRepeat.indexOf(":");
    if (sep <= 0) return [];
    prefix = `official:repeat:${afterRepeat.slice(0, sep)}:`;
    body = afterRepeat.slice(sep + 1);
  }
  const typeSep = body.indexOf(":");
  if (typeSep <= 0) return [];
  const rawType = body.slice(0, typeSep);
  const suffix = body.slice(typeSep + 1);
  const groups: Record<string, readonly string[]> = {
    single: ["single", "single_choice"],
    single_choice: ["single", "single_choice"],
    multi: ["multi", "multiple", "multiple_choice"],
    multiple: ["multi", "multiple", "multiple_choice"],
    multiple_choice: ["multi", "multiple", "multiple_choice"],
    judge: ["judge", "true_false"],
    true_false: ["judge", "true_false"],
    blank: ["blank", "fill_blank"],
    fill_blank: ["blank", "fill_blank"],
    open: ["open", "open_ended", "short_answer"],
    open_ended: ["open", "open_ended", "short_answer"],
    short_answer: ["open", "open_ended", "short_answer"],
  };
  const group = groups[rawType];
  if (!group) return [];
  return group.filter((alias) => alias !== rawType).map((alias) => `${prefix}${alias}:${suffix}`);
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
    fingerprint: typeof obj.officialKey === "string" ? "official:" + obj.officialKey : normalizeFingerprint(stem, questionType),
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



async function sha256Hex(bytes: Uint8Array): Promise<string> {
  if (typeof crypto !== "undefined" && crypto.subtle) {
    const buf = new ArrayBuffer(bytes.byteLength);
    new Uint8Array(buf).set(bytes);
    const hash = await crypto.subtle.digest("SHA-256", buf);
    return Array.from(new Uint8Array(hash))
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
  }
  throw new Error("当前浏览器无法校验同步数据，请使用安全连接");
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

async function gunzipBytes(gz: Uint8Array, maxOutputBytes?: number): Promise<Uint8Array> {
  if (typeof DecompressionStream !== "undefined" && gz.length >= 2 && gz[0] === 0x1f && gz[1] === 0x8b) {
    const ds = new DecompressionStream("gzip");
    const writer = ds.writable.getWriter();
    const buf = new ArrayBuffer(gz.byteLength);
    new Uint8Array(buf).set(gz);
    void writer.write(new Uint8Array(buf));
    void writer.close();
    if (!maxOutputBytes) {
      const out = await new Response(ds.readable).arrayBuffer();
      return new Uint8Array(out);
    }
    const reader = ds.readable.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          total += value.byteLength;
          if (total > maxOutputBytes) {
            await reader.cancel().catch(() => undefined);
            throw new Error("OFFICIAL_BANK_TOO_LARGE");
          }
          chunks.push(value);
        }
      }
    } finally {
      reader.releaseLock();
    }
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return merged;
  }
  if (maxOutputBytes && gz.byteLength > maxOutputBytes) {
    throw new Error("OFFICIAL_BANK_TOO_LARGE");
  }
  return gz;
}

async function readCappedResponseBytes(resp: Response, maxBytes: number): Promise<Uint8Array> {
  const contentLengthHeader = resp.headers.get("content-length");
  if (contentLengthHeader) {
    const declared = Number(contentLengthHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      throw new Error("OFFICIAL_BANK_TOO_LARGE");
    }
  }
  if (resp.body && typeof resp.body.getReader === "function") {
    const reader = resp.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          total += value.byteLength;
          if (total > maxBytes) {
            await reader.cancel().catch(() => undefined);
            throw new Error("OFFICIAL_BANK_TOO_LARGE");
          }
          chunks.push(value);
        }
      }
    } finally {
      reader.releaseLock();
    }
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return merged;
  }
  const arr = new Uint8Array(await resp.arrayBuffer());
  if (arr.byteLength > maxBytes) {
    throw new Error("OFFICIAL_BANK_TOO_LARGE");
  }
  return arr;
}

const WEB_OFFICIAL_CATALOG_CACHE_KEY = "superwzbc_v3_official_catalog_cache";
const WEB_OFFICIAL_CATALOG_TTL_MS = 15 * 60 * 1000;
const WEB_MAX_OFFICIAL_BANK_BYTES = 4 * 1024 * 1024;

interface CachedWebOfficialCatalog {
  schoolId: string;
  coreApiUrl: string;
  etag: string | null;
  revision: number;
  updatedAt: string;
  fetchedAt: string;
  fetchedAtMs: number;
  items: PublicOfficialBankItem[];
}

function readWebOfficialCatalogCache(): CachedWebOfficialCatalog | null {
  try {
    const raw = readStorage(WEB_OFFICIAL_CATALOG_CACHE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<CachedWebOfficialCatalog>;
    if (
      !parsed ||
      typeof parsed.schoolId !== "string" ||
      typeof parsed.coreApiUrl !== "string" ||
      !Array.isArray(parsed.items)
    ) {
      return null;
    }
    return {
      schoolId: parsed.schoolId,
      coreApiUrl: parsed.coreApiUrl,
      etag: typeof parsed.etag === "string" ? parsed.etag : null,
      revision: Number(parsed.revision ?? 0),
      updatedAt: String(parsed.updatedAt ?? ""),
      fetchedAt: String(parsed.fetchedAt ?? ""),
      fetchedAtMs: Number(parsed.fetchedAtMs ?? 0),
      items: parsed.items as PublicOfficialBankItem[],
    };
  } catch {
    return null;
  }
}

function writeWebOfficialCatalogCache(doc: CachedWebOfficialCatalog): void {
  try {
    writeStorage(WEB_OFFICIAL_CATALOG_CACHE_KEY, JSON.stringify(doc));
  } catch {
    // 浏览器配额不足时跳过缓存写入，不影响当次展示
  }
}

async function fetchPublicOfficialBanksFromWeb(
  cfg: CloudRuntimeConfig,
  forceRefresh = false
): Promise<ApiResponse<OfficialBankCatalogResponse>> {
  const base = cfg.coreApiUrl.trim().replace(/\/+$/, "");
  if (!base) {
    return err("VALIDATION_ERROR", "尚未配置云服务节点地址，暂无法获取官方题库");
  }
  const schoolId = SCHOOL_MANIFEST.schoolId;
  const nowMs = Date.now();
  const cached = readWebOfficialCatalogCache();
  const matchedCache =
    cached && cached.schoolId === schoolId && cached.coreApiUrl === base ? cached : null;

  if (!forceRefresh && matchedCache && nowMs - matchedCache.fetchedAtMs < WEB_OFFICIAL_CATALOG_TTL_MS) {
    return ok(
      {
        schoolId: matchedCache.schoolId,
        revision: matchedCache.revision,
        updatedAt: matchedCache.updatedAt,
        fetchedAt: matchedCache.fetchedAt,
        fromCache: true,
        items: matchedCache.items,
      },
      "已加载官方题库列表"
    );
  }

  try {
    const headers: Record<string, string> = { Accept: "application/json" };
    if (matchedCache?.etag) {
      headers["If-None-Match"] = matchedCache.etag;
    }
    const resp = await fetch(
      `${base}/official-banks?schoolId=${encodeURIComponent(schoolId)}`,
      {
        method: "GET",
        headers,
        credentials: "omit",
        cache: "no-store",
      }
    );
    const respEtag = resp.headers.get("etag")?.trim() || null;
    if (resp.status === 304 && matchedCache) {
      const refreshed: CachedWebOfficialCatalog = {
        ...matchedCache,
        etag: respEtag ?? matchedCache.etag,
        fetchedAt: nowIso(),
        fetchedAtMs: nowMs,
      };
      writeWebOfficialCatalogCache(refreshed);
      return ok(
        {
          schoolId: refreshed.schoolId,
          revision: refreshed.revision,
          updatedAt: refreshed.updatedAt,
          fetchedAt: refreshed.fetchedAt,
          fromCache: true,
          items: refreshed.items,
        },
        "官方题库已是最新列表"
      );
    }

    const json = (await resp.json().catch(() => null)) as ApiResponse<{
      schoolId?: unknown;
      revision?: unknown;
      updatedAt?: unknown;
      items?: unknown;
    }> | null;
    if (!json || typeof json.ok !== "boolean") {
      return err("INTERNAL_ERROR", `官方题库服务返回异常（HTTP ${resp.status}）`);
    }
    if (!json.ok || resp.status < 200 || resp.status >= 300) {
      const safeCode: ApiCode =
        json.code === "UPLOAD_PAUSED" || resp.status === 503 || resp.status === 429
          ? "UPLOAD_PAUSED"
          : json.code === "VALIDATION_ERROR" || resp.status === 400
            ? "VALIDATION_ERROR"
            : "INTERNAL_ERROR";
      return err(safeCode, json.message || "获取官方题库列表失败");
    }
    const data = json.data;
    if (!data || data.schoolId !== schoolId || !Array.isArray(data.items)) {
      return err("INTERNAL_ERROR", "官方题库目录格式异常");
    }
    const items: PublicOfficialBankItem[] = data.items
      .filter((entry): entry is Record<string, unknown> => Boolean(entry && typeof entry === "object"))
      .map((entry) => {
        if (typeof entry.itemId !== "string" || typeof entry.title !== "string") return null;
        return {
          itemId: entry.itemId,
          schoolId: typeof entry.schoolId === "string" ? entry.schoolId : schoolId,
          version: Math.max(1, Number(entry.version ?? 1)),
          title: entry.title,
          summary: typeof entry.summary === "string" ? entry.summary : "",
          fileId: typeof entry.fileId === "string" ? entry.fileId : null,
          contentSha256: typeof entry.contentSha256 === "string" ? entry.contentSha256 : null,
          questionCount:
            typeof entry.questionCount === "number" && Number.isFinite(entry.questionCount)
              ? entry.questionCount
              : null,
          byteLength:
            typeof entry.byteLength === "number" && Number.isFinite(entry.byteLength)
              ? entry.byteLength
              : null,
          externalUrl:
            typeof entry.externalUrl === "string" && entry.externalUrl.trim()
              ? entry.externalUrl.trim()
              : null,
          updatedAt: typeof entry.updatedAt === "string" ? entry.updatedAt : "",
        };
      })
      .filter((item): item is PublicOfficialBankItem => item !== null);

    const fetchedAt = nowIso();
    const doc: CachedWebOfficialCatalog = {
      schoolId,
      coreApiUrl: base,
      etag: respEtag,
      revision: Number(data.revision ?? 0),
      updatedAt: typeof data.updatedAt === "string" ? data.updatedAt : "",
      fetchedAt,
      fetchedAtMs: nowMs,
      items,
    };
    writeWebOfficialCatalogCache(doc);
    return ok(
      {
        schoolId,
        revision: doc.revision,
        updatedAt: doc.updatedAt,
        fetchedAt,
        fromCache: false,
        items,
      },
      items.length ? "已刷新官方题库列表" : "本校暂未发布官方题库"
    );
  } catch {
    return err("INTERNAL_ERROR", "连接官方题库服务失败，请检查网络后重试");
  }
}

async function decodeAndVerifyWebOfficialBytes(
  raw: Uint8Array,
  expectedSha256?: string | null,
  headerSha256?: string | null
): Promise<{ contentSha256: string; content: string }> {
  if (raw.byteLength === 0) throw new Error("官方题库文件内容为空");
  const actualSha = await sha256Hex(raw);
  if (expectedSha256 && expectedSha256.toLowerCase() !== actualSha.toLowerCase()) {
    throw new Error("官方题库内容校验失败（SHA-256 与目录不一致），已取消导入");
  }
  if (headerSha256 && headerSha256.toLowerCase() !== actualSha.toLowerCase()) {
    throw new Error("官方题库内容校验失败（响应摘要不一致），请重试");
  }
  let plain: Uint8Array;
  try {
    plain = await gunzipBytes(raw, WEB_MAX_OFFICIAL_BANK_BYTES);
  } catch (error) {
    if (error instanceof Error && error.message === "OFFICIAL_BANK_TOO_LARGE") {
      throw new Error("官方题库解压后超过 4 MB 安全上限");
    }
    throw new Error("官方题库解压失败");
  }
  return {
    contentSha256: actualSha,
    content: new TextDecoder("utf-8", { fatal: true }).decode(plain),
  };
}

async function downloadPublicOfficialBankFromWeb(
  cfg: CloudRuntimeConfig,
  input: DownloadOfficialBankInput
): Promise<ApiResponse<OfficialBankDownloadPayload>> {
  const schoolId = SCHOOL_MANIFEST.schoolId;
  const itemId = String(input.itemId ?? "").trim();
  const fileId = String(input.fileId ?? "").trim();
  const expectedSha = input.expectedSha256?.trim().toLowerCase() || null;
  if (!itemId || !fileId) {
    return err("VALIDATION_ERROR", "官方题库参数无效");
  }
  const schoolHash = await sha256Hex(new TextEncoder().encode(schoolId));
  if (!fileId.startsWith(`official_${schoolHash.slice(0, 8)}_`) || fileId.length > 36) {
    return err("SCHOOL_MISMATCH", "官方题库文件归属与当前学校不匹配");
  }
  if (expectedSha && !/^[a-f0-9]{64}$/.test(expectedSha)) {
    return err("VALIDATION_ERROR", "官方题库校验摘要格式无效");
  }

  // 1. 若配置了合法 HTTPS 外部静态直链，优先零 Appwrite 带宽下载并强校验 SHA-256，失败自动回退 Core API。
  const extUrl = input.externalUrl?.trim() || null;
  if (extUrl && expectedSha && validateSafeExternalBankUrl(extUrl) === null) {
    try {
      const extResp = await fetch(extUrl, { method: "GET", credentials: "omit" });
      if (extResp.ok) {
        const raw = await readCappedResponseBytes(extResp, WEB_MAX_OFFICIAL_BANK_BYTES);
        const verified = await decodeAndVerifyWebOfficialBytes(raw, expectedSha, null);
        return ok({ itemId, ...verified }, "官方题库已下载");
      }
    } catch {
      // 外部镜像失败时回退到 Core API 公开通道
    }
  }

  const base = cfg.coreApiUrl.trim().replace(/\/+$/, "");
  if (!base) {
    return err("VALIDATION_ERROR", "尚未配置云服务节点地址，暂无法下载官方题库");
  }

  try {
    const resp = await fetch(
      `${base}/official-banks/${encodeURIComponent(itemId)}/download?schoolId=${encodeURIComponent(
        schoolId
      )}&fileId=${encodeURIComponent(fileId)}`,
      {
        method: "GET",
        headers: { Accept: "application/gzip, application/json" },
        credentials: "omit",
        cache: "no-store",
      }
    );
    if (!resp.ok) {
      const errJson = (await resp.json().catch(() => null)) as ApiResponse<null> | null;
      const safeCode: ApiCode =
        errJson?.code === "UPLOAD_PAUSED" || resp.status === 503 || resp.status === 429
          ? "UPLOAD_PAUSED"
          : errJson?.code === "BACKUP_INVALID" || resp.status === 404
            ? "BACKUP_INVALID"
            : errJson?.code === "SCHOOL_MISMATCH"
              ? "SCHOOL_MISMATCH"
              : "INTERNAL_ERROR";
      return err(safeCode, errJson?.message || `下载官方题库失败（HTTP ${resp.status}）`);
    }
    const headerSha = resp.headers.get("x-content-sha256")?.trim() || null;
    let raw: Uint8Array;
    try {
      raw = await readCappedResponseBytes(resp, WEB_MAX_OFFICIAL_BANK_BYTES);
    } catch (error) {
      return err(
        "BACKUP_INVALID",
        error instanceof Error && error.message === "OFFICIAL_BANK_TOO_LARGE"
          ? "官方题库压缩包超过 4 MB 安全上限"
          : "下载官方题库失败"
      );
    }
    const verified = await decodeAndVerifyWebOfficialBytes(raw, expectedSha, headerSha);
    return ok({ itemId, ...verified }, "官方题库已下载");
  } catch (error) {
    return err(
      "BACKUP_INVALID",
      error instanceof Error ? error.message : "下载官方题库失败，请检查网络后重试"
    );
  }
}

interface WebHead {
  profile?: { userId: string; schoolId: string; email: string; isAdmin?: boolean; displayName?: string };
  head?: { headVersion: number; backupRefs: CloudStatusOverview["backups"] } | null;
  recordDeltaVersion?: number;
  preferencesMergeVersion?: number;
  quota?: CloudStatusOverview["quota"];
  officialBanks?: CloudStatusOverview["officialBanks"];
}

let loginHead: WebHead | null = null;
let previewFile: { space: string; fileId: string; sha: string; bundle: Bundle; expires: number } | null = null;
let temporaryJwt: { key: string; expires: number; request: Promise<{ jwt: string }> } | null = null;

async function fetchPublicAnnouncementsFromWeb(
  cfg: CloudRuntimeConfig,
  requestedSchoolId?: string
): Promise<ApiResponse<{ schoolId: string; items: Array<{ id: string; title: string; body: string; important: boolean; publishedAt: string; endsAt: string | null }> }>> {
  const base = cfg.coreApiUrl.trim().replace(/\/+$/, "");
  if (!base) {
    return err("VALIDATION_ERROR", "尚未配置公告服务地址");
  }
  const schoolId = (requestedSchoolId?.trim() || SCHOOL_MANIFEST.schoolId || "").trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{1,31}$/.test(schoolId)) {
    return err("VALIDATION_ERROR", "学校标识无效");
  }
  try {
    // 公开只读接口：绝不附带 JWT、Cookie 或 Authorization，且绝不触发 lockWeb / SESSION_EXPIRED
    const resp = await fetch(`${base}/announcements?schoolId=${encodeURIComponent(schoolId)}`, {
      method: "GET",
      headers: { Accept: "application/json" },
      credentials: "omit",
      cache: "no-store",
    });
    const json = (await resp.json().catch(() => null)) as ApiResponse<{
      schoolId?: unknown;
      items?: unknown;
    }> | null;
    if (!json || typeof json.ok !== "boolean") {
      return err("INTERNAL_ERROR", `公告服务返回异常（HTTP ${resp.status}）`);
    }
    if (!json.ok || resp.status < 200 || resp.status >= 300) {
      const safeCode: ApiCode =
        resp.status === 400 || json.code === "VALIDATION_ERROR"
          ? "VALIDATION_ERROR"
          : "INTERNAL_ERROR";
      return err(safeCode, json.message || "获取公告失败，请稍后重试");
    }
    const data = json.data;
    if (!data || data.schoolId !== schoolId || !Array.isArray(data.items)) {
      return err("INTERNAL_ERROR", "公告数据格式异常");
    }
    const items = data.items
      .filter((entry): entry is Record<string, unknown> => Boolean(entry && typeof entry === "object"))
      .map((entry) => {
        if (
          typeof entry.id !== "string" ||
          typeof entry.title !== "string" ||
          typeof entry.body !== "string" ||
          typeof entry.important !== "boolean" ||
          typeof entry.publishedAt !== "string" ||
          (entry.endsAt !== null && typeof entry.endsAt !== "string")
        ) {
          return null;
        }
        return {
          id: entry.id,
          title: entry.title,
          body: entry.body,
          important: entry.important,
          publishedAt: entry.publishedAt,
          endsAt: entry.endsAt,
        };
      })
      .filter((item): item is NonNullable<typeof item> => item !== null);
    return ok({ schoolId, items }, "获取公告成功");
  } catch {
    return err("INTERNAL_ERROR", "连接公告服务失败，请稍后重试");
  }
}

function webAuthorized(meta: WebGlobalMeta) {
  const current = loadMeta();
  return !!meta.session && meta.activeOwnerSpaceId === verifiedSpace &&
    current.session?.ownerSpaceId === verifiedSpace && current.session?.userId === meta.session.userId &&
    current.session?.lastVerifiedAt === meta.session.lastVerifiedAt;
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
  const headers: Record<string, string> = body === undefined ? {} : { "Content-Type": "application/json" };
  const started = loadMeta();
  const sameSession = () => loadMeta().session?.userId === started.session?.userId &&
    loadMeta().session?.lastVerifiedAt === started.session?.lastVerifiedAt;
  if (withAuth) {
    try {
      const key = JSON.stringify([cfg, started.session?.userId, started.session?.lastVerifiedAt]);
      if (temporaryJwt?.key !== key || temporaryJwt.expires <= Date.now()) {
        const account = new Account(createAppwriteClient(cfg.appwriteEndpoint, cfg.appwriteProjectId));
        temporaryJwt = { key, expires: Date.now() + 60_000, request: account.createJWT() };
      }
      const jwt = await temporaryJwt.request;
      if (!sameSession()) return err("SESSION_EXPIRED", "云账号已切换");
      headers["Authorization"] = `Bearer ${jwt.jwt}`;
    } catch (error) {
      temporaryJwt = null;
      if (!sameSession()) return err("SESSION_EXPIRED", "云账号已切换");
      if ((error as {code?: number}).code !== 401) return err("INTERNAL_ERROR", "无法验证登录，请检查网络后重试");
      lockWeb();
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
    if (withAuth && !sameSession()) return err("SESSION_EXPIRED", "云账号已切换");
    if (withAuth && (resp.status === 401 || ["SESSION_EXPIRED", "INVITE_REQUIRED", "SCHOOL_MISMATCH"].includes(json?.code ?? ""))) {
      lockWeb();
      return err("SESSION_EXPIRED", "账号已失效，请重新登录");
    }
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

async function readWebHead(meta: WebGlobalMeta): Promise<ApiResponse<WebHead>> {
  const res = await callCoreApiFromWeb<WebHead>(meta.runtimeConfig, "GET",
    `/sync/head?view=sync&schoolId=${SCHOOL_MANIFEST.schoolId}`, true);
  if (!res.ok) return res;
  const data = res.data;
  if (!webAuthorized(meta) || !data?.profile || data.profile.userId !== meta.session?.userId ||
      data.profile.schoolId !== SCHOOL_MANIFEST.schoolId) {
    return err("SESSION_EXPIRED", "无法核对当前账号与学校，请重新登录");
  }
  if (data.head !== null && (!Number.isSafeInteger(data.head?.headVersion) ||
      !Array.isArray(data.head?.backupRefs))) {
    return err("BACKUP_INVALID", "无法确认云端版本，已保留本机数据");
  }
  return res;
}

async function downloadWebFile(meta: WebGlobalMeta, fileId: string, expectedSha?: string) {
  const download = await callCoreApiFromWeb<{ payloadGzipBase64: string; contentSha256: string }>(
    meta.runtimeConfig, "GET",
    `/sync/download/${encodeURIComponent(fileId)}?schoolId=${SCHOOL_MANIFEST.schoolId}`, true
  );
  if (!download.ok || !download.data?.payloadGzipBase64) throw new Error(download.message || "云端文件为空");
  const gz = base64ToBytes(download.data.payloadGzipBase64);
  const sha = await sha256Hex(gz);
  if (sha !== download.data.contentSha256 || (expectedSha != null && sha !== expectedSha)) {
    throw new Error("云端文件完整性校验失败");
  }
  const bundle = JSON.parse(new TextDecoder().decode(await gunzipBytes(gz))) as Bundle;
  if (bundle.schoolId !== SCHOOL_MANIFEST.schoolId || bundle.schemaVersion !== 1) {
    throw new Error("备份版本不支持或所属学校不符");
  }
  return { bundle, sha };
}

async function readWebEvents(meta: WebGlobalMeta, base: number, expected: number) {
  if (expected === base) return [];
  const listing = await callCoreApiFromWeb<{
    headVersion: number; fullRestoreRequired: boolean;
    entries: Array<{ version: number; batchId: string; fileId: string; contentSha256: string }>;
  }>(meta.runtimeConfig, "GET", `/sync/progress?schoolId=${SCHOOL_MANIFEST.schoolId}&afterVersion=${base}`, true);
  if (!listing.ok || !listing.data) throw new Error(listing.message);
  if (listing.data.fullRestoreRequired || listing.data.headVersion !== expected ||
      listing.data.entries?.length !== expected - base) {
    throw new Error("云端版本已变化或学习进度不完整，请刷新后重试");
  }
  const incoming: StoredLearningEvent[] = [];
  let version = base;
  for (const entry of listing.data.entries) {
    if (!entry.fileId || !entry.contentSha256 || entry.version !== ++version) {
      throw new Error("云端学习进度批次不连续");
    }
    const { bundle } = await downloadWebFile(meta, entry.fileId, entry.contentSha256);
    if (bundle.kind !== "progress_events" || !Array.isArray(bundle.events)) throw new Error("学习进度文件无效");
    for (const ev of bundle.events) {
      if (!ev?.eventId || !ev.bankId || !ev.questionId || !Number.isFinite(Date.parse(ev.occurredAt))) {
        throw new Error("学习进度记录无效");
      }
      incoming.push({ ...ev, syncedBatchId: "remote:" + entry.batchId });
    }
  }
  return incoming;
}



async function readWebBackup(meta: WebGlobalMeta, ref: CloudStatusOverview["backups"][number], version: number) {
  if (!ref.fileId || !ref.version || !ref.contentSha256 || ref.version > version) {
    throw new Error("云端恢复点信息不完整");
  }
  const cached = previewFile;
  previewFile = null;
  const source = cached && cached.space === meta.activeOwnerSpaceId && cached.fileId === ref.fileId &&
    cached.sha === ref.contentSha256 && cached.expires > Date.now()
    ? cached.bundle : (await downloadWebFile(meta, ref.fileId, ref.contentSha256)).bundle;
  if (!Array.isArray(source.questions) || !Array.isArray(source.banks) || !Array.isArray(source.countdowns)) {
    throw new Error("恢复点结构无效");
  }
  const events = new Map<string, StoredLearningEvent>();
  for (const ev of Array.isArray(source.learningEvents) ? source.learningEvents : []) {
    if (!ev?.eventId) throw new Error("备份中存在无效的学习记录");
    events.set(ev.eventId, ev);
  }
  for (const ev of await readWebEvents(meta, ref.version, version)) events.set(ev.eventId, ev);
  return { ...source, learningEvents: Array.from(events.values()) };
}

let verifiedSpace = "";
function lockWeb() {
  temporaryJwt = null;
  previewFile = null;
  loginHead = null;
  webReviewPreviews.clear();
  verifiedSpace = "";
  const meta = loadMeta();
  if (meta.session) saveMeta({ ...meta, session: null, activeOwnerSpaceId: "local" });
  window.dispatchEvent(new Event("web-lock"));
}

let verifying: Promise<boolean> | null = null;
export function verifyWebSession() {
  if (!verifying) verifying = checkWebSession().finally(() => { verifying = null; });
  return verifying;
}

async function checkWebSession() {
  const meta = loadMeta();
  if (!meta.session) {
    verifiedSpace = "";
    return false;
  }
  const response = await callCoreApiFromWeb<WebHead>(
    meta.runtimeConfig, "GET", `/sync/head?view=session&schoolId=${SCHOOL_MANIFEST.schoolId}`, true
  );
  if (!response.ok) {
    verifiedSpace = "";
    if (response.code === "SESSION_EXPIRED") return false;
    throw new Error(response.message);
  }
  const profile = response.data?.profile;
  if (!profile || profile.userId !== meta.session.userId || profile.schoolId !== SCHOOL_MANIFEST.schoolId ||
      meta.activeOwnerSpaceId !== "user:" + profile.userId || loadMeta().session?.userId !== profile.userId) {
    lockWeb();
    return false;
  }
  verifiedSpace = meta.activeOwnerSpaceId;
  return true;
}

interface PreparedWebReview {
  token: string;
  mode: "unified" | "guest_only" | "account_only";
  remote?: WebSpaceStore;
  fileId?: string;
  userId: string;
  ownerSpaceId: string;
  items: LoginReviewItem[];
  identicalGuestRemote: Array<{ category: string; entityId: string }>;
  fingerprint: string;
  expiresAt: number;
}

const webReviewPreviews = new Map<string, PreparedWebReview>();

function webSpaceSummary(space: WebSpaceStore): CloudSpaceDataSummary {
  const schedule = space.campusReplicas.schedule as { courses?: unknown[] } | null;
  const exams = space.campusReplicas.exams as { items?: unknown[] } | null;
  const tasks = space.campusReplicas.tasks as { items?: Array<{ status?: string }> } | null;
  const taskItems = Array.isArray(tasks?.items) ? tasks.items : [];
  return {
    banks: space.banks.filter((bank) => !bank.deletedAt).length,
    questions: space.questions.length,
    countdowns: space.countdowns.length,
    scheduleCourses: Array.isArray(schedule?.courses) ? schedule.courses.length : schedule ? 1 : 0,
    scheduleUnscheduledCourses: 0,
    campusExams: Array.isArray(exams?.items) ? exams.items.length : exams ? 1 : 0,
    tasks: taskItems.length,
    tasksPending: taskItems.filter((item) => item?.status === "pending").length,
    tasksOverdue: taskItems.filter((item) => item?.status === "overdue").length,
    tasksCompleted: taskItems.filter((item) => item?.status === "completed").length,
  };
}

const webSkip = new Set(Object.keys(keys).filter(path =>
  path.includes(".") || ["bankExamLinks", "electricitySummary", "librarySeatSummary"].includes(path)
));

function eventRecord(event: StoredLearningEvent) {
  const { syncedBatchId: _local, ...record } = event;
  return { ...record, eventType: ["memory_rate", "attempt"].includes(record.eventType) ? "answer" : record.eventType };
}

function questionRecord(question: StoredQuestion | QuestionItem) {
  const { state: _state, answer, options, ...row } = question;
  return { ...row, answerJson: JSON.stringify(answer), optionsJson: JSON.stringify(options) };
}

function webFullBackupPayload(meta: WebGlobalMeta, space: WebSpaceStore): Bundle {
  const prefs = space.cloudPreferences;
  const questions = prefs.questionBank ? space.questions : [];
  const exams = prefs.questionBank ? Object.values(space.examSessions) : [];
  return {
    schemaVersion: 1,
    schoolId: meta.session?.schoolId ?? "",
    exportedAt: nowIso(),
    deviceId: meta.deviceId,
    questionBankIncluded: prefs.questionBank,
    banks: prefs.questionBank ? space.banks : [],
    questions: questions.map(questionRecord),
    bankExamLinks: [],
    learningEvents: prefs.questionBank ? space.learningEvents.map(eventRecord) : [],
    questionStates: questions.map(({ id, bankId, state }) => {
      const { isDue: _derived, ...stored } = state;
      return { ...stored, questionId: id, bankId };
    }),
    examSessions: exams.map(({ summary, configJson }) => ({ ...summary, configJson: configJson ?? "{}" })),
    examItems: exams.flatMap(({ items, summary }) => items.map(({ question, userAnswer, ...item }) => ({
      ...questionRecord(question), ...item, examId: summary.id, questionId: question.id,
      userAnswerJson: userAnswer == null ? null : JSON.stringify(userAnswer),
    }))),
    countdowns: space.countdowns.map(item => {
      const copy = { ...item };
      if (!prefs.exams) delete (copy as Partial<CountdownItem>).sourceExamRef;
      return copy;
    }),
    schedule: prefs.schedule ? space.campusReplicas.schedule : null,
    exams: prefs.exams ? space.campusReplicas.exams : null,
    tasks: prefs.tasks ? space.campusReplicas.tasks : null,
    electricitySummary: prefs.electricitySummary ? space.campusReplicas.electricitySummary : null,
    librarySeatSummary: prefs.librarySeatSummary ? space.campusReplicas.librarySeatSummary : null,
    preferences: prefs.preferences ? exportableWebPreferences(space) : null,
  };
}

async function webIndex(meta: WebGlobalMeta, space: WebSpaceStore, all = false) {
  const snapshot = all
    ? {
        ...space,
        cloudPreferences: {
          ...space.cloudPreferences,
          questionBank: true,
          preferences: true,
        },
      }
    : space;
  return (await diffRecords(webFullBackupPayload(meta, snapshot), {}, webHash, [], webSkip)).index;
}

function retainWebKeys(index: RecordIndex, local: RecordIndex) {
  for (const [path, rows] of Object.entries(index)) {
    for (const key of Object.keys(rows)) if (!local[path]?.[key]) delete rows[key];
  }
  return index;
}

async function webFullBackupFingerprint(
  meta: WebGlobalMeta,
  space: WebSpaceStore
): Promise<string> {
  const payload = { ...webFullBackupPayload(meta, space) };
  delete payload.exportedAt;
  return webHash(payload);
}

function webHasAnyData(space: WebSpaceStore): boolean {
  return (
    space.banks.length > 0 ||
    space.questions.length > 0 ||
    space.learningEvents.length > 0 ||
    Object.keys(space.practiceSessions).length > 0 ||
    Object.keys(space.examSessions).length > 0 ||
    space.countdowns.length > 0 ||
    space.campusReplicas.schedule !== null ||
    space.campusReplicas.exams !== null ||
    space.campusReplicas.tasks !== null ||
    space.campusReplicas.electricitySummary !== null ||
    space.campusReplicas.librarySeatSummary !== null ||
    Object.keys(exportableWebPreferences(space)).length > 0
  );
}

async function webUnsyncedCount(meta: WebGlobalMeta, space: WebSpaceStore, all = true): Promise<number> {
  const scope = all
    ? {
        ...space,
        cloudPreferences: {
          ...space.cloudPreferences,
          questionBank: true,
          preferences: true,
        },
      }
    : space;
  const { changes } = await diffRecords(webFullBackupPayload(meta, scope), space.recordIndex ?? {}, webHash, [], webSkip);
  let valueCount = 0;
  for (const [key, val] of Object.entries(changes.values)) {
    if (key === "preferences" && isPlainObject(val)) {
      valueCount += Object.keys(val).length;
    } else {
      valueCount += 1;
    }
  }
  return [...Object.values(changes.upsert), ...Object.values(changes.remove)]
    .reduce((count, rows) => count + rows.length, 0) + valueCount;
}

async function webHash(value: unknown): Promise<string> {
  return sha256Hex(new TextEncoder().encode(canonical(value)));
}

function webConflict(space: WebSpaceStore, lane: string, version: number, fileId?: string | null) {
  const existing = space.conflicts.find(c => c.status === "open" && c.fieldName === "head_version");
  const remoteJson = JSON.stringify({ serverVersion: version, manifestFileId: fileId });
  if (existing) {
    existing.remoteJson = remoteJson;
    return;
  }
  space.conflicts.unshift({
    conflictId: randomId("web_conf"), entityType: "cloud_snapshot", entityId: lane,
    fieldName: "head_version", baseJson: JSON.stringify({ baseVersion: space.cloudVersion }),
    localJson: JSON.stringify({ localVersion: space.cloudVersion }), remoteJson,
    status: "open", createdAt: nowIso(),
  });
}

// 请求已经落库但回执丢失时，用恢复点上的批次号确认当时打包的记录。
// 只写同步元数据。上传过程中在本机做的新修改仍会与提交时的摘要比较。
function recoverWebCommit(meta: WebGlobalMeta, space: WebSpaceStore, head: WebHead["head"]) {
  const pending = space.pendingCommit;
  const ref = head?.backupRefs[0];
  if (!pending || !ref || ref.batchId !== pending.batchId || ref.deviceId !== meta.deviceId ||
      ref.version !== space.cloudVersion + 1 || ref.version !== pending.version || ref.version > head.headVersion) return false;
  space.cloudVersion = ref.version;
  space.lastFullSyncAt = ref.createdAt;
  space.lastPayloadHash = pending.fingerprint;
  space.recordIndex = pending.index;
  if (pending.includesEvents) {
    const events = pending.index.learningEvents ?? {};
    for (const event of space.learningEvents) {
      if (events[JSON.stringify([event.eventId])]) event.syncedBatchId ??= pending.batchId;
    }
  }
  delete space.pendingCommit;
  saveSpace(meta.activeOwnerSpaceId, space);
  return true;
}

function webEventHasSyncedQuestion(index: RecordIndex | undefined, ev: StoredLearningEvent): boolean {
  if (!index?.banks?.[JSON.stringify([ev.bankId])]) return false;
  if (ev.eventType === "bank_progress_reset" && ev.questionId === "*") return true;
  return Boolean(index.questions?.[JSON.stringify([ev.questionId])]);
}

let uploadingSpace: string | null = null;
async function syncWeb(
  meta: WebGlobalMeta, space: WebSpaceStore, input: CloudSyncNowInput, automatic = false, clear?: string
): Promise<ApiResponse<CloudSyncResult>> {
  if (uploadingSpace) return err("SYNC_BATCH_PENDING", "当前同步尚未完成，请稍后再试");
  uploadingSpace = meta.activeOwnerSpaceId;
  try {
    return await submitWebChanges(meta, space, input, automatic, clear);
  } finally {
    uploadingSpace = null;
  }
}

async function submitWebChanges(
  meta: WebGlobalMeta,
  space: WebSpaceStore,
  input: CloudSyncNowInput,
  automatic = false,
  clear?: string
): Promise<ApiResponse<CloudSyncResult>> {
  if (!meta.session || !webAuthorized(meta)) return err("SESSION_EXPIRED", "请先登录云账号");
  const spaceId = meta.activeOwnerSpaceId;
  const prefs = space.cloudPreferences;
  const lane = input.lane;
  const progress = lane === "progress_events";
  if (!progress && lane !== "full_backup") return err("VALIDATION_ERROR", "未知的同步类型");
  if (!prefs.cloudSyncEnabled && !clear) return err("VALIDATION_ERROR", "请先开启云端同步");
  if (progress && !prefs.questionBank) return err("VALIDATION_ERROR", "已关闭题库与学习进度同步");
  const skip = (message: string) => ok<CloudSyncResult>({
    lane, skipped: true, headVersion: space.cloudVersion, contentSha256: "",
    byteLength: 0, sensitiveWarnings: [], syncedAt: nowIso(),
  }, message);
  let before = JSON.stringify(space);
  const unchanged = () => webAuthorized(meta) && JSON.stringify(loadSpace(spaceId)) === before;
  if (progress && !space.pendingCommit && space.cloudVersion > 0) {
    if (!space.recordIndex) {
      return automatic
        ? skip("更新后请先手动执行一次普通同步")
        : err("VALIDATION_ERROR", "请先执行一次普通同步以确认云端题库基线");
    }
    const unsynced = space.learningEvents.filter(e => !e.syncedBatchId);
    if (unsynced.length > 0 && !unsynced.some(e => webEventHasSyncedQuestion(space.recordIndex, e))) {
      return automatic
        ? skip("新增题库或题目尚未同步，等待普通同步一并上传")
        : err("VALIDATION_ERROR", "新增的题库或题目尚未同步到云端，请先执行一次普通同步，再单独同步学习进度");
    }
  }
  if (automatic) {
    if (!space.cloudVersion || !space.recordIndex) return skip("请先手动上传、恢复或核对云端版本");
    if (!progress && !space.pendingCommit &&
        (space.lastPayloadHash === await webFullBackupFingerprint(meta, space) ||
          await webUnsyncedCount(meta, space, false) === 0)) return skip("没有新改动");
    if (progress && !space.learningEvents.some(e => !e.syncedBatchId)) return skip("没有新进度");
  }
  const result = await readWebHead(meta);
  if (!result.ok || !result.data) return err(result.code, result.message);
  const { head, quota, recordDeltaVersion, preferencesMergeVersion } = result.data;
  const supportsPrefsMerge = (preferencesMergeVersion ?? 0) >= 1;
  const version = head?.headVersion ?? 0;
  const latest = head?.backupRefs[0];
  const initial = !latest;
  if (recordDeltaVersion !== 1) return err("VALIDATION_ERROR", "云服务尚未支持增量同步，已保留本机改动");
  if (initial && (automatic || progress || clear)) return err("VALIDATION_ERROR", "请先手动完成首次全量上传");
  if (initial && version > 0 && !prefs.questionBank) {
    return err("VALIDATION_ERROR", "云端有早期学习进度，请开启题库同步后再合并");
  }
  if (!unchanged()) return err("VERSION_CONFLICT", "同步期间本机数据已变化，请重试");
  if (recoverWebCommit(meta, space, head)) {
    before = JSON.stringify(space);
  }
  if (latest && !space.cloudVersion) return err("VERSION_CONFLICT", "已有备份，请先从云端恢复或核对差异");
  if (version < space.cloudVersion) return err("VERSION_CONFLICT", "云端版本早于本机记录，已停止上传");
  if (version > space.cloudVersion) {
    if (latest && (!prefs.questionBank || latest.version > space.cloudVersion)) {
      webConflict(space, lane, version, latest.fileId);
      saveSpace(spaceId, space);
      return err("VERSION_CONFLICT", "云端有新版本，请先核对差异");
    }
    const events = await readWebEvents(meta, space.cloudVersion, version);
    const known = new Map(space.learningEvents.map(e => [e.eventId, e]));
    for (const event of events) {
      const previous = known.get(event.eventId);
      if (previous) previous.syncedBatchId = event.syncedBatchId;
      else {
        space.learningEvents.push(event);
        known.set(event.eventId, event);
      }
      if (space.recordIndex) {
        const ids = (space.recordIndex.learningEvents ??= {});
        ids[JSON.stringify([event.eventId])] = await webHash(event.eventId);
      }
    }
    replayWebStudy(space);
    if (!unchanged()) return err("VERSION_CONFLICT", "同步期间本机内容已变化，请重试");
    space.cloudVersion = version;
    saveSpace(spaceId, space);
    before = JSON.stringify(space);
  }

  const kind = progress ? "progress_events" : initial ? "full_backup" : "record_delta";
  const common = { schemaVersion: 1, schoolId: meta.session.schoolId, deviceId: meta.deviceId };
  let payload: Bundle;
  let index = space.recordIndex;
  let fingerprint = space.lastPayloadHash;
  let packaged: StoredLearningEvent[] = [];
  if (progress) {
    const unsynced = space.learningEvents.filter(e => !e.syncedBatchId);
    if (!unsynced.length) return skip("暂无待上传的学习记录，未消耗额度");
    if (!index) {
      return automatic
        ? skip("更新后请先手动执行一次普通同步")
        : err("VALIDATION_ERROR", "请先执行一次普通同步以确认云端题库基线");
    }
    packaged = unsynced.filter(e => webEventHasSyncedQuestion(index, e)).slice(0, 500);
    if (!packaged.length) {
      return automatic
        ? skip("新增题库或题目尚未同步，等待普通同步一并上传")
        : err("VALIDATION_ERROR", "新增的题库或题目尚未同步到云端，请先执行一次普通同步，再单独同步学习进度");
    }
    payload = { ...common, kind, events: packaged.map(eventRecord) };
    const ids = (index.learningEvents ??= {});
    for (const event of packaged) ids[JSON.stringify([event.eventId])] = await webHash(event.eventId);
  } else {
    if (latest && !index) {
      const remote = emptySpace();
      restoreWebBundle(remote, await readWebBackup(meta, latest, version), "overwrite");
      index = retainWebKeys(await webIndex(meta, remote, true), await webIndex(meta, space, true));
    }
    const full = webFullBackupPayload(meta, space);
    const delta = await diffRecords(full, index ?? {}, webHash, clear ? [clear] : [], webSkip);
    index = delta.index;
    fingerprint = clear ? null : await webFullBackupFingerprint(meta, space);
    if (!initial && !hasChanges(delta.changes)) {
      if (!unchanged()) return err("VERSION_CONFLICT", "同步期间本机内容已变化，请重试");
      delete space.pendingCommit;
      space.recordIndex = index;
      space.lastPayloadHash = fingerprint;
      saveSpace(spaceId, space);
      return skip("没有需要上传的改动，未消耗额度");
    }
    if (!initial && delta.changes.values.preferences !== undefined && !supportsPrefsMerge) {
      return err(
        "VALIDATION_ERROR",
        "云服务尚未支持个性化设置按键合并，已保留本机改动，请待云服务升级后再同步"
      );
    }
    payload = initial ? full : { ...common, kind, ...delta.changes };
    const changed = delta.changes.upsert;
    if (!input.ignoreSensitiveWarnings) {
      const questions = new Set(changed.questions?.map(q => q.id));
      const countdowns = new Set(changed.countdowns?.map(c => c.id));
      const warnings = scanWebSensitiveText({
        questions: prefs.questionBank ? space.questions.filter(q => initial || questions.has(q.id)) : [],
        countdowns: space.countdowns.filter(c => initial || countdowns.has(c.id)),
      });
      if (warnings.length) return err("VALIDATION_ERROR", "准备上传的内容可能包含隐私信息，请确认后继续", {
        ...skip("").data!, sensitiveWarnings: warnings,
      });
    }
    if (!clear && prefs.questionBank) packaged = space.learningEvents;
  }

  const gz = await gzipBytes(new TextEncoder().encode(JSON.stringify(payload)));
  if (gz.byteLength > (quota?.maxChunkBytes ?? 2 * 1024 * 1024)) {
    return err("VALIDATION_ERROR", "本次改动超出上传大小上限，请先整理同步内容");
  }
  const sha = await sha256Hex(gz);
  const batchId = "web_" + (await webHash([spaceId, kind, version, sha])).slice(0, 32);
  const ids = new Set(packaged.map(e => e.eventId));
  if (!unchanged()) return err("VERSION_CONFLICT", "本机数据或同步范围已变化，请重新同步");
  if (!progress && index) {
    space.pendingCommit = {
      batchId, version: version + 1, index, fingerprint, includesEvents: !clear && prefs.questionBank,
    };
    saveSpace(spaceId, space);
    before = JSON.stringify(space);
    await flushSpaceWrites();
    if (!unchanged()) return err("VERSION_CONFLICT", "本机数据或同步范围已变化，请重新同步");
  }
  const commit = await callCoreApiFromWeb<{
    headVersion: number; batchId: string; skipped?: boolean; serverVersion?: number; manifestFileId?: string;
  }>(meta.runtimeConfig, "POST", "/sync/commit", true, {
    batchId, deviceId: meta.deviceId, schoolId: meta.session.schoolId, kind, recordDeltaVersion: 1,
    baseVersion: version, contentSha256: sha, byteLength: gz.byteLength,
    chunkRefs: [], payloadGzipBase64: bytesToBase64(gz),
  });
  if (!webAuthorized(meta)) return err("SESSION_EXPIRED", "账号已切换，未写入旧账号的回执");
  const current = loadSpace(spaceId);
  if (current.cloudVersion !== version) return err("VERSION_CONFLICT", "同步版本已变化，请重新检查");
  if (!commit.ok || !commit.data) {
    if (commit.code === "VERSION_CONFLICT" && commit.data?.serverVersion) {
      webConflict(current, lane, commit.data.serverVersion, commit.data.manifestFileId);
    }
    appendLog(current, "cloud_sync", kind, "error", commit.message);
    saveSpace(spaceId, current);
    return err(commit.code, commit.message);
  }
  const { headVersion, skipped = false } = commit.data;
  if (headVersion !== version + (skipped ? 0 : 1) || (!skipped && commit.data.batchId !== batchId)) {
    return err("INTERNAL_ERROR", "同步回执与提交不符，已保留本机改动");
  }
  current.cloudVersion = headVersion;
  delete current.pendingCommit;
  current.recordIndex = index;
  current.lastPayloadHash = fingerprint;
  for (const event of current.learningEvents) {
    if (!event.syncedBatchId && ids.has(event.eventId)) event.syncedBatchId = batchId;
  }
  if (!skipped) {
    if (progress) current.lastProgressSyncAt = nowIso();
    else current.lastFullSyncAt = nowIso();
  }
  const message = skipped ? "云端已有这些改动，未消耗额度" : initial ? "首次全量上传成功，未占用今日额度"
    : progress ? "学习进度已同步" : "改动已同步到云端";
  appendLog(current, "cloud_sync", kind, skipped ? "skipped" : "ok", message);
  saveSpace(spaceId, current);
  return ok({ lane, skipped, headVersion, contentSha256: sha, byteLength: gz.byteLength,
    sensitiveWarnings: [], syncedAt: nowIso() }, message);
}

async function webReviewFingerprint(account: WebSpaceStore, guest: WebSpaceStore): Promise<string> {
  return webHash({ account, guest });
}

function webDiffFields(local: Record<string, unknown>, remote: Record<string, unknown> | null) {
  if (!remote) return [];
  const keys = new Set([...Object.keys(local), ...Object.keys(remote)]);
  return Array.from(keys)
    .filter((key) => JSON.stringify(local[key]) !== JSON.stringify(remote[key]))
    .slice(0, 24)
    .map((field) => ({ field, local: local[field] ?? null, remote: remote[field] ?? null }));
}

function bankRecords(space: WebSpaceStore, bank: StoredBank) {
  const id = bank.id;
  return {
    banks: [bank],
    questions: space.questions.filter(q => q.bankId === id),
    learningEvents: space.learningEvents.filter(e => e.bankId === id).map(eventRecord),
    examSessions: Object.values(space.examSessions).filter(s => s.summary.bankId === id),
  };
}

function removeWebBank(space: WebSpaceStore, id: string) {
  space.banks = space.banks.filter(b => b.id !== id);
  space.questions = space.questions.filter(q => q.bankId !== id);
  space.learningEvents = space.learningEvents.filter(e => e.bankId !== id);
  for (const [key, exam] of Object.entries(space.examSessions)) {
    if (exam.summary.bankId === id) delete space.examSessions[key];
  }
  for (const [key, session] of Object.entries(space.practiceSessions)) {
    if (session.bankId === id) delete space.practiceSessions[key];
  }
}

async function buildWebReviewItems(
  guest: WebSpaceStore,
  account: WebSpaceStore,
  includePreferences = true
): Promise<LoginReviewItem[]> {
  const items: LoginReviewItem[] = [];
  const accountBanks = new Map(
    account.banks.filter((bank) => !bank.deletedAt).map((bank) => [bank.id, bank])
  );
  for (const bank of guest.banks.filter((item) => !item.deletedAt)) {
    const questions = guest.questions.filter((question) => question.bankId === bank.id);
    const remoteBank = accountBanks.get(bank.id);
    const remoteQuestions = remoteBank
      ? account.questions.filter((question) => question.bankId === remoteBank.id)
      : [];
    const localHash = await webHash(bankRecords(guest, bank));
    const remoteHash = remoteBank
      ? await webHash(bankRecords(account, remoteBank))
      : null;
    if (remoteHash === localHash) continue;
    items.push({
      itemId: `local:bank:${bank.id}`,
      category: "bank",
      entityId: bank.id,
      title: bank.name,
      sourceSpace: "local",
      status: remoteBank ? "different" : "local_only",
      localUpdatedAt: bank.updatedAt,
      remoteUpdatedAt: remoteBank?.updatedAt ?? null,
      localHash,
      remoteHash,
      fields: remoteBank
        ? webDiffFields(
            {
              name: bank.name,
              description: bank.description,
              questionCount: questions.length,
            },
            {
              name: remoteBank.name,
              description: remoteBank.description,
              questionCount: remoteQuestions.length,
            }
          )
        : [],
      recommended: "skip",
    });
  }
  const accountCountdowns = new Map(account.countdowns.map((item) => [item.id, item]));
  for (const countdown of guest.countdowns) {
    const remote = accountCountdowns.get(countdown.id) ?? null;
    const localHash = await webHash(countdown);
    const remoteHash = remote ? await webHash(remote) : null;
    if (remoteHash === localHash) continue;
    items.push({
      itemId: `local:countdown:${countdown.id}`,
      category: "countdown",
      entityId: countdown.id,
      title: countdown.title,
      sourceSpace: "local",
      status: remote ? "different" : "local_only",
      localUpdatedAt: countdown.updatedAt ?? null,
      remoteUpdatedAt: remote?.updatedAt ?? null,
      localHash,
      remoteHash,
      fields: remote
        ? webDiffFields(
            countdown as unknown as Record<string, unknown>,
            remote as unknown as Record<string, unknown>
          )
        : [],
      recommended: "skip",
    });
  }
  if (includePreferences) {
    for (const prefKey of [NAV_MOBILE_PREF_KEY, NAV_DESKTOP_PREF_KEY] as const) {
      const hasLocal =
        isPlainObject(guest.preferences) &&
        Object.prototype.hasOwnProperty.call(guest.preferences, prefKey);
      if (!hasLocal) continue;
      const localVal = guest.preferences[prefKey];
      const localParsed = parseStoredNavigationValue(localVal);
      if (localParsed.state !== "valid" && localParsed.state !== "unsupported") {
        continue;
      }
      const hasRemote =
        isPlainObject(account.preferences) &&
        Object.prototype.hasOwnProperty.call(account.preferences, prefKey);
      const remoteVal = hasRemote ? account.preferences[prefKey] : undefined;
      const remoteParsed = hasRemote
        ? parseStoredNavigationValue(remoteVal)
        : null;
      const validRemote =
        remoteParsed &&
        (remoteParsed.state === "valid" || remoteParsed.state === "unsupported");
      const localHash = await webHash(localVal);
      const remoteHash = validRemote ? await webHash(remoteVal) : null;
      if (remoteHash === localHash) continue;
      items.push({
        itemId: `local:navigation_layout:${prefKey}`,
        category: "navigation_layout",
        entityId: prefKey,
        title: prefKey === NAV_MOBILE_PREF_KEY ? "窄屏导航布局" : "宽屏导航布局",
        sourceSpace: "local",
        status: validRemote ? "different" : "local_only",
        localUpdatedAt: guest.preferenceUpdatedAt?.[prefKey] ?? null,
        remoteUpdatedAt: validRemote
          ? (account.preferenceUpdatedAt?.[prefKey] ?? null)
          : null,
        localHash,
        remoteHash,
        fields: validRemote
          ? [
              {
                field: "navigationLayout",
                local: formatNavigationPinnedSummary(localParsed.pinned),
                remote: formatNavigationPinnedSummary(remoteParsed.pinned),
              },
            ]
          : [],
        recommended: "skip",
      });
    }
  }
  return items;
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
  if (command === "announcements_get_scope") {
    return ok(
      {
        coreApiUrl: meta.runtimeConfig.coreApiUrl,
        projectId: meta.runtimeConfig.appwriteProjectId,
        schoolId: SCHOOL_MANIFEST.schoolId,
      } as T,
      "已读取公告服务范围"
    );
  }
  if (command === "announcements_get_feed") {
    const requestedSchoolId =
      typeof args?.schoolId === "string" ? args.schoolId : undefined;
    return (await fetchPublicAnnouncementsFromWeb(
      meta.runtimeConfig,
      requestedSchoolId
    )) as ApiResponse<T>;
  }
  if (command === "qb_list_official_banks") {
    const input = (args?.input as Record<string, unknown> | undefined) ?? {};
    const forceRefresh = Boolean(input.forceRefresh ?? args?.forceRefresh);
    return (await fetchPublicOfficialBanksFromWeb(
      meta.runtimeConfig,
      forceRefresh
    )) as ApiResponse<T>;
  }
  if (command === "qb_download_official_bank") {
    const input = ((args?.input as Record<string, unknown> | undefined) ??
      args ??
      {}) as unknown as DownloadOfficialBankInput;
    return (await downloadPublicOfficialBankFromWeb(
      meta.runtimeConfig,
      input
    )) as ApiResponse<T>;
  }
  const publicCommand = ["cloud_get_status", "cloud_login", "cloud_logout", "cloud_register_with_invite", "cloud_save_runtime_config"].includes(command);
  const authorized = () => !!verifiedSpace && verifiedSpace === meta.activeOwnerSpaceId &&
    loadMeta().session?.ownerSpaceId === verifiedSpace;
  if (!publicCommand && !authorized()) return err("SESSION_EXPIRED", "请先登录云账号");
  if (authorized()) {
    await ensureSpaceLoaded(meta.activeOwnerSpaceId);
    await ensureSpaceLoaded("local");
  }
  try {
    if (authorized() && (command.startsWith("qb_") || [
      "cloud_prepare_login_review", "cloud_apply_login_review", "cloud_sync_now",
      "cloud_web_rollback", "cloud_execute_restore", "cloud_resolve_conflict",
      "cloud_run_due_syncs", "cloud_clear_campus_category",
    ].includes(command))) {
      await ensureWebStudy();
      if (!authorized()) return err("SESSION_EXPIRED", "请重新登录");
      const current = loadSpace(meta.activeOwnerSpaceId);
      if ((current.studyScheduleVersion ?? 0) < 2) {
        migrateWebStudy(current);
        saveSpace(meta.activeOwnerSpaceId, current);
      }
    }
    if (!publicCommand && !authorized()) return err("SESSION_EXPIRED", "请重新登录");
    return await handleWebCommandInner<T>(command, args);
  } catch (error) {
    if (!command.startsWith("cloud_")) throw error;
    return err("INTERNAL_ERROR", error instanceof Error ? error.message : "无法完成操作，已保留本机数据");
  } finally {
    await flushSpaceWrites();
  }
}

async function handleWebCommandInner<T>(
  command: string,
  args?: Record<string, unknown>
): Promise<ApiResponse<T> | null> {
  const meta = loadMeta();
  const spaceId = meta.activeOwnerSpaceId;
  const space = verifiedSpace === spaceId ? loadSpace(spaceId) : emptySpace();
  const input = (args?.input ?? args ?? {}) as Record<string, unknown>;

  switch (command) {
    // =========================================================================
    // 0. 云端只读校园副本（网页端不登录校园系统，只展示已同步脱敏摘要）
    // =========================================================================
    case "schedule_get_snapshot": {
      const query = webRecord(args?.query) as Partial<ScheduleQuery> | undefined;
      const snapshot = buildWebScheduleSnapshot(space, query);
      if (!snapshot) return null;
      return ok(snapshot as T, "已加载云端课表只读副本");
    }

    case "exams_list": {
      const query = webRecord(args?.query) as ExamsQuery | undefined;
      const response = buildWebExamsResponse(space, query);
      if (!response) return null;
      return ok(response as T, "已加载云端考试安排只读副本");
    }

    case "tasks_get_summary": {
      const summary = buildWebTasksSummary(space);
      if (!summary) return null;
      return ok(summary as T, "已加载云端学习通待办摘要");
    }

    case "tasks_list": {
      const query = webRecord(args?.query) as TasksQuery | undefined;
      const response = buildWebTasksListResponse(space, query);
      if (!response) return null;
      return ok(response as T, "已加载云端学习通待办只读副本");
    }

    case "electricity_get_summary": {
      const summary = buildWebElectricitySummary(space);
      if (!summary) return null;
      return ok(summary as T, "已加载云端电费脱敏摘要");
    }

    case "electricity_get_detail": {
      const summary = buildWebElectricitySummary(space);
      if (!summary) return null;
      const detail: ElectricityDetail = {
        summary,
        usageRecords: [],
        rechargeRecords: [],
      };
      return ok(detail as T, "云端仅保留脱敏摘要，用电和充值明细仅在原设备本地");
    }

    case "library_seat_get_snapshot": {
      const snapshot = buildWebLibrarySeatSnapshot(space);
      if (!snapshot) return null;
      return ok(snapshot as T, "已加载云端图书馆座位只读摘要");
    }

    // =========================================================================
    // 0.5 导航栏自定义布局偏好（按当前账号空间隔离，不跨账号共享）
    // =========================================================================
    case "navigation_get_preferences": {
      return ok(
        buildWebNavigationSnapshot(spaceId, space) as T,
        "已读取导航布局配置"
      );
    }

    case "navigation_save_layout": {
      const req = input as unknown as SaveNavigationLayoutInput;
      if (
        req.expectedOwnerSpaceId !== undefined &&
        req.expectedOwnerSpaceId !== spaceId
      ) {
        return err("SESSION_EXPIRED", "当前账号空间已切换，请重新确认后再保存导航布局");
      }
      const prefKey =
        req.layout === "mobile"
          ? NAV_MOBILE_PREF_KEY
          : req.layout === "desktop"
            ? NAV_DESKTOP_PREF_KEY
            : null;
      if (!prefKey) {
        return err("VALIDATION_ERROR", "未知的导航布局类型");
      }
      if (!Array.isArray(req.pinned)) {
        return err("VALIDATION_ERROR", "导航布局参数无效");
      }
      const allowedSet = new Set<string>(
        resolveEnabledToolboxFeatureMetas(SCHOOL_MANIFEST.capabilities).map(
          (item) => item.id
        )
      );
      const normalized: string[] = [];
      const seen = new Set<string>();
      for (const rawId of req.pinned) {
        if (typeof rawId !== "string" || !allowedSet.has(rawId)) {
          return err("VALIDATION_ERROR", `功能「${String(rawId)}」不可加入主导航`);
        }
        if (!seen.has(rawId)) {
          seen.add(rawId);
          normalized.push(rawId);
        }
      }
      if (req.layout === "mobile" && normalized.length > MOBILE_PINNED_LIMIT) {
        return err(
          "VALIDATION_ERROR",
          `底栏最多放 ${MOBILE_PINNED_LIMIT} 个自定义入口，请先移回一项`
        );
      }
      const hasExisting =
        isPlainObject(space.preferences) &&
        Object.prototype.hasOwnProperty.call(space.preferences, prefKey);
      const currentRev = Number(
        space.preferenceRevisions?.[prefKey] ?? (hasExisting ? 1 : 0)
      );
      if (
        req.expectedRevision !== undefined &&
        req.expectedRevision !== currentRev
      ) {
        return err(
          "VERSION_CONFLICT",
          "导航配置已被同步或其他操作更新，请核对最新布局后再保存"
        );
      }
      space.preferences[prefKey] = { pinned: normalized };
      space.preferenceRevisions[prefKey] = currentRev + 1;
      space.preferenceUpdatedAt[prefKey] = nowIso();
      saveSpace(spaceId, space);
      return ok(
        buildWebNavigationSnapshot(spaceId, space) as T,
        "导航已更新"
      );
    }

    // =========================================================================
    // 1. 网页端题库与刷题引擎（完整五类题型 + 艾宾浩斯记忆 + 模拟考）
    // =========================================================================
    case "qb_get_overview_summary": {
      const activeBanks = space.banks.filter((b) => !b.deletedAt);
      const plans = webPlans(space, nowIso());
      const summaries = activeBanks.map((b) => computeBankSummary(b, space.questions, plans[b.id]));
      const totalQuestions = summaries.reduce((s, b) => s + b.totalQuestions, 0);
      const dueCount = summaries.reduce((s, b) => s + b.dueCount, 0);
      const todayNewRemaining = summaries.reduce((s, b) => s + b.todayNewRemaining, 0);
      const wrongCount = summaries.reduce((s, b) => s + b.wrongCount, 0);
      const favoriteCount = summaries.reduce((s, b) => s + b.favoriteCount, 0);
      const answeredToday = Object.values(plans).reduce((total, p) => total + p.answeredToday, 0);
      const primary = summaries.slice().sort((a, b) =>
        (b.dueCount + b.todayNewRemaining) - (a.dueCount + a.todayNewRemaining))[0] ?? null;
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
      const plans = webPlans(space, nowIso());
      const summaries = space.banks
        .filter((b) => !b.deletedAt)
        .map((b) => computeBankSummary(b, space.questions, plans[b.id]));
      return ok(summaries as T, summaries.length ? "已加载题库列表" : "还没有本地题库", summaries.length ? "OK" : "EMPTY");
    }

    case "qb_get_bank_detail": {
      const bankId = String(input.bankId ?? "");
      const bank = space.banks.find((b) => b.id === bankId && !b.deletedAt);
      if (!bank) return err("VALIDATION_ERROR", "题库不存在");
      const qs = space.questions.filter((q) => q.bankId === bankId && !q.deletedAt);
      const study = webPlans(space, nowIso())[bank.id];
      const summary = computeBankSummary(bank, space.questions, study);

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
      const dailyStudyPlan = study.plan;
      const todayKey = studyDay(nowIso());
      let archivedExpiredDaily = false;
      for (const s of Object.values(space.practiceSessions)) {
        if (
          s.bankId === bankId &&
          s.mode === "ebbinghaus" &&
          s.status === "active" &&
          s.studyDay !== todayKey
        ) {
          s.status = "completed";
          archivedExpiredDaily = true;
        }
      }
      if (archivedExpiredDaily) {
        saveSpace(spaceId, space);
      }
      const activeSessions = Object.values(space.practiceSessions)
        .filter((s) => s.bankId === bankId && s.status === "active" &&
          (s.mode !== "ebbinghaus" || s.studyDay === todayKey))
        .map((s) => ({
          id: s.id,
          mode: s.mode,
          currentIndex: s.currentIndex,
          totalCount: s.slots.length,
          answeredCount: s.answeredCount,
          pendingRetryCount: s.slots.filter(slot => slot.isRetry && !slot.result).length,
          filter: s.filter,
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
      const isOfficialUpdate = req.duplicateStrategy === "official_update";
      if (isOfficialUpdate && (
        parsed.warnings.length || parsed.truncatedTailIgnored ||
        (req.expectedQuestionCount != null && req.expectedQuestionCount !== parsed.items.length) ||
        parsed.items.some(q => !q.fingerprint.startsWith("official:")) ||
        new Set(parsed.items.map(q => q.fingerprint)).size !== parsed.items.length
      )) {
        return err("VALIDATION_ERROR", "官方题库解析不完整，已取消导入，本地数据未更改");
      }
      const now = nowIso();
      const isExistingBank = Boolean(req.bankId);
      let bank = req.bankId
        ? space.banks.find((b) => b.id === req.bankId && !b.deletedAt)
        : undefined;
      if (req.bankId && !bank) return err("VALIDATION_ERROR", "原题库已删除，请刷新后重试");
      if (bank && req.officialItemId && (
        (bank.officialItemId && req.officialItemId !== bank.officialItemId) ||
        (req.officialVersion ?? 0) < (bank.officialVersion ?? 0)
      )) return err("VALIDATION_ERROR", "本地题库已变更，请刷新后重试");
      if (!bank && req.officialItemId && space.banks.some(b => !b.deletedAt && b.officialItemId === req.officialItemId)) {
        return err("VALIDATION_ERROR", "题库已导入，请刷新后重试");
      }
      if (req.officialBankId && !bank && space.banks.some(b => b.id === req.officialBankId)) {
        return err("VALIDATION_ERROR", "题库已存在，请刷新");
      }
      if (!bank) {
        bank = {
          id: req.officialBankId ?? randomId("bank"),
          name: req.newBankName?.trim() || parsed.suggestedBankName || "未命名题库",
          description: req.description?.trim() || null,
          targetExamDate: req.targetExamDate || null,
          shuffleOptionsDefault: false,
          wrongAutoResolveStreak: 2,
          dailyNewLimit: 20,
          dailyPlanMode: "auto",
          examFinishBufferDays: 1,
          ...(req.officialItemId?.trim()
            ? {
                officialItemId: req.officialItemId.trim(),
                ...(req.officialVersion != null ? { officialVersion: req.officialVersion } : {}),
                ...(req.officialContentSha256?.trim()
                  ? { officialContentSha256: req.officialContentSha256.trim() }
                  : {}),
              }
            : {}),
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
      let removedCount = 0;
      const seenOfficialIds = new Set<string>();

      for (const [idx, item] of parsed.items.entries()) {
        let dup = existingByFp.get(item.fingerprint);
        if (!dup && isOfficialUpdate) {
          for (const alias of legacyOfficialFingerprintAliases(item.fingerprint)) {
            const candidate = existingByFp.get(alias);
            if (candidate) {
              dup = candidate;
              existingByFp.delete(alias);
              existingByFp.set(item.fingerprint, candidate);
              break;
            }
          }
        }
        const targetOrder = idx + 1;
        if (dup) {
          if (isOfficialUpdate) {
            const gradingChanged =
              dup.questionType !== item.questionType ||
              dup.stem !== item.stem ||
              JSON.stringify(dup.options) !== JSON.stringify(item.options) ||
              JSON.stringify(dup.answer) !== JSON.stringify(item.answer);
            Object.assign(dup, {
              stem: item.stem,
              answer: item.answer,
              options: item.options,
              explanation: item.explanation,
              chapter: item.chapter,
              section: item.section,
              typeLabel: item.typeLabel || dup.typeLabel,
              orderInBank: targetOrder,
              fingerprint: item.fingerprint,
              updatedAt: now,
              ...(gradingChanged ? { gradingRevision: (dup.gradingRevision ?? 1) + 1 } : {}),
            });
            seenOfficialIds.add(dup.id);
            updatedCount++;
          } else if (req.duplicateStrategy === "overwrite_meta") {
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
          gradingRevision: 1,
          questionType: item.questionType,
          typeLabel: item.typeLabel,
          chapter: item.chapter,
          section: item.section,
          orderInBank: isOfficialUpdate ? targetOrder : ++order,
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
        if (isOfficialUpdate) seenOfficialIds.add(sq.id);
        insertedCount++;
      }

      if (isOfficialUpdate && isExistingBank) {
        // 保留的旧题和自建题接在新版题目后面，避免它们占用同一题号。
        const retained = space.questions
          .filter(q => q.bankId === bank!.id && !q.deletedAt && !seenOfficialIds.has(q.id) &&
            (!req.removeObsoleteOfficial || !q.fingerprint.startsWith("official:")))
          .sort((a, b) => a.orderInBank - b.orderInBank || a.createdAt.localeCompare(b.createdAt) ||
            a.id.localeCompare(b.id));
        for (const [offset, question] of retained.entries()) {
          question.orderInBank = parsed.items.length + offset + 1;
        }

        if (req.removeObsoleteOfficial) {
          const removedIds = new Set<string>();
          for (const q of space.questions) {
            if (
              q.bankId === bank.id &&
              !q.deletedAt &&
              q.fingerprint.startsWith("official:") &&
              !seenOfficialIds.has(q.id)
            ) {
              q.deletedAt = now;
              q.updatedAt = now;
              removedIds.add(q.id);
              removedCount++;
            }
          }
          if (removedIds.size > 0) {
            for (const session of Object.values(space.practiceSessions)) {
              if (
                session.bankId === bank.id &&
                session.status === "active" &&
                session.slots.some((slot) => removedIds.has(slot.questionId))
              ) {
                session.status = "completed";
              }
            }
          }
        }
      }

      if (isExistingBank) {
        if (req.officialItemId?.trim()) bank.officialItemId = req.officialItemId.trim();
        if (req.officialVersion != null) bank.officialVersion = req.officialVersion;
        if (req.officialContentSha256?.trim()) {
          bank.officialContentSha256 = req.officialContentSha256.trim();
        }
        if (isOfficialUpdate && req.description !== undefined) bank.description = req.description.trim() || null;
      }
      bank.updatedAt = now;
      saveSpace(spaceId, space);
      const res: ImportCommitResult = {
        bankId: bank.id,
        bankName: bank.name,
        insertedCount,
        updatedCount,
        skippedCount,
        removedCount,
        truncatedTailIgnored: parsed.truncatedTailIgnored,
        warningCount: parsed.warnings.length,
      };
      const parts = [`已导入 ${insertedCount} 道新题`];
      if (updatedCount > 0) parts.push(`更新 ${updatedCount} 道题目`);
      if (removedCount > 0) parts.push(`移除 ${removedCount} 道已下线旧题`);
      if (skippedCount > 0) parts.push(`跳过 ${skippedCount} 道重复题`);
      return ok(res as T, parts.join("，"));
    }

    case "qb_update_bank": {
      const req = input as unknown as UpdateBankInput;
      const bank = space.banks.find((b) => b.id === req.bankId && !b.deletedAt);
      if (!bank) return err("VALIDATION_ERROR", "题库不存在");
      if (req.officialItemId && (
        (bank.officialItemId && req.officialItemId !== bank.officialItemId) ||
        (req.officialVersion ?? 0) < (bank.officialVersion ?? 0)
      )) return err("VALIDATION_ERROR", "本地题库已变更，请刷新后重试");
      if (req.name !== undefined) bank.name = req.name.trim() || bank.name;
      if (req.description !== undefined) bank.description = req.description;
      if (req.targetExamDate !== undefined) bank.targetExamDate = req.targetExamDate || null;
      if (req.dailyNewLimit !== undefined) {
        if (!Number.isInteger(req.dailyNewLimit) || req.dailyNewLimit < 0) return err("VALIDATION_ERROR", "每日新题量无效");
        bank.dailyNewLimit = Math.min(req.dailyNewLimit, 500);
      }
      if (req.dailyPlanMode === "custom" || req.dailyPlanMode === "auto") bank.dailyPlanMode = req.dailyPlanMode;
      if (req.examFinishBufferDays !== undefined) {
        if (!Number.isInteger(req.examFinishBufferDays)) return err("VALIDATION_ERROR", "考前预留天数无效");
        bank.examFinishBufferDays = Math.min(30, Math.max(1, req.examFinishBufferDays));
      }
      if (req.shuffleOptionsDefault !== undefined) bank.shuffleOptionsDefault = req.shuffleOptionsDefault;
      if (req.wrongAutoResolveStreak !== undefined) bank.wrongAutoResolveStreak = req.wrongAutoResolveStreak;
      if (req.officialItemId?.trim()) bank.officialItemId = req.officialItemId.trim();
      if (req.officialVersion != null) bank.officialVersion = req.officialVersion;
      if (req.officialContentSha256?.trim()) bank.officialContentSha256 = req.officialContentSha256.trim();
      bank.updatedAt = nowIso();
      const summary = computeBankSummary(bank, space.questions, webPlans(space, nowIso())[bank.id]);
      saveSpace(spaceId, space);
      return ok(summary as T, "已保存题库设置");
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
      const wrongOnly = input.scope === "wrong_only";
      if (!space.banks.some(b => b.id === bankId && !b.deletedAt)) return err("VALIDATION_ERROR", "题库不存在");
      let count = 0;
      for (const q of space.questions) {
        if (q.bankId !== bankId || q.deletedAt) continue;
        if (wrongOnly) {
          if (!q.state.isWrong) continue;
          q.state.isWrong = false;
          q.state.wrongReason = null;
          q.state.consecutiveCorrect = 0;
        } else {
          q.state = { ...defaultQuestionState(), isFavorite: q.state.isFavorite };
        }
        count++;
      }
      if (!wrongOnly) {
        for (const [key, session] of Object.entries(space.practiceSessions)) {
          if (session.bankId === bankId) delete space.practiceSessions[key];
        }
      }
      space.learningEvents.push({ eventId: randomId("ev"), deviceId: meta.deviceId, bankId,
        questionId: "*", eventType: "bank_progress_reset", boolValue: wrongOnly, occurredAt: nowIso() });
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
      space.learningEvents.push({ eventId: randomId("ev"), deviceId: meta.deviceId, bankId: q.bankId,
        questionId: q.id, eventType: "wrong_dismiss", occurredAt: nowIso() });
      saveSpace(spaceId, space);
      return ok(refreshQuestionDue(q.state) as T, "已移出错题本");
    }

    case "qb_start_or_resume_session": {
      const req = input as unknown as StartPracticeInput;
      const bank = space.banks.find((b) => b.id === req.bankId && !b.deletedAt);
      if (!bank) return err("VALIDATION_ERROR", "题库不存在");
      const now = nowIso();
      const today = studyDay(now);
      const daily = req.mode === "ebbinghaus";
      if (daily) {
        let archivedAny = false;
        for (const s of Object.values(space.practiceSessions)) {
          if (s.bankId === bank.id && s.mode === "ebbinghaus" && s.status === "active" && s.studyDay !== today) {
            s.status = "completed";
            archivedAny = true;
          }
        }
        if (archivedAny) saveSpace(spaceId, space);
      }
      const previous = req.forceNew ? undefined : Object.values(space.practiceSessions).find(s =>
        s.status === "active" && s.bankId === bank.id && s.mode === req.mode &&
        (!daily || s.studyDay === today) && (req.resumeSessionId ? req.resumeSessionId === s.id : daily));
      if (!req.forceNew && req.resumeSessionId && !previous) {
        const expiredDaily = space.practiceSessions[req.resumeSessionId];
        if (expiredDaily && expiredDaily.mode === "ebbinghaus" && expiredDaily.studyDay !== today) {
          if (expiredDaily.status === "active") {
            expiredDaily.status = "completed";
            saveSpace(spaceId, space);
          }
          return err("VALIDATION_ERROR", "昨日学习时间已到，本轮练习已自动归档，请查看今日学习计划");
        }
        return err("VALIDATION_ERROR", "该练习已结束，请重新开始");
      }
      if (previous && !daily) return ok({ ...previous, resumed: true } as T, "已恢复练习");
      const filter = req.filter ?? previous?.filter;
      const all = space.questions.filter(q => q.bankId === bank.id && !q.deletedAt);
      const plan = webPlans(space, now)[bank.id].plan;
      let pool = all;
      if (req.mode === "wrong") pool = pool.filter(q => q.state.isWrong);
      else if (req.mode === "favorite") pool = pool.filter(q => q.state.isFavorite);
      else if (daily) {
        const until = filter?.advanceReviewTomorrow ? studyDay(now, 1) : today;
        const due = all.filter(q => {
          const date = q.state.srsDueAt && studyDay(q.state.srsDueAt);
          return date && date <= until;
        }).sort((a, b) => Date.parse(a.state.srsDueAt!) - Date.parse(b.state.srsDueAt!) ||
          a.orderInBank - b.orderInBank || a.id.localeCompare(b.id));
        const count = filter?.advanceReviewTomorrow ? 0 : filter?.extraNewCount ?? plan.newRemaining;
        const retainedExtra = previous?.filter?.extraNewCount
          ? new Set(previous.slots.map(s => s.questionId)) : null;
        const unseen = all.filter(q => !q.state.attemptsCount && !retainedExtra?.has(q.id))
          .sort((a, b) => a.orderInBank - b.orderInBank || a.id.localeCompare(b.id))
          .slice(0, retainedExtra ? req.filter?.extraNewCount ?? 0 : count);
        pool = [...due, ...unseen];
      }
      if (filter?.chapters?.length) pool = pool.filter(q => filter.chapters!.includes(q.chapter));
      if (filter?.questionTypes?.length) pool = pool.filter(q => filter.questionTypes!.includes(q.questionType));
      if (req.mode === "random" || filter?.shuffleQuestions) pool = [...pool].sort(() => Math.random() - 0.5);
      if (filter?.limit) pool = pool.slice(0, filter.limit);

      // 调整目标只裁剪未动过的新题。保留已答、草稿、显式加练、复测及仍存在的当前题。
      const byId = new Map(all.map(q => [q.id, q]));
      const wanted = new Set(pool.map(q => q.id));
      const slots = (previous?.slots ?? []).filter(s => byId.has(s.questionId) && !s.isRetry &&
        (s.result || s.userAnswer || s.revealed || wanted.has(s.questionId) || previous?.filter?.extraNewCount));
      const existing = new Set(slots.map(s => s.questionId));
      for (const q of pool) {
        if (existing.has(q.id)) continue;
        slots.push({
          id: randomId("slot"), questionId: q.id, isRetry: false, userAnswer: null,
          result: null, ratedValue: null, canOverrideCorrect: false, reviewLogId: null,
          revealed: req.mode === "memorize",
        });
      }
      slots.push(...(previous?.slots ?? []).filter(s => s.isRetry && byId.has(s.questionId)));
      if (!slots.some(s => !s.result)) return err("EMPTY", daily ? "今天的学习任务已完成" : "当前条件下没有可练习题目");
      const previousIndex = slots.findIndex(s => s.id === previous?.currentSlotId && !s.result);
      const currentIndex = previousIndex >= 0 ? previousIndex : slots.findIndex(s => !s.result);
      const session: PracticeSessionDetail = {
        id: previous?.id ?? randomId("ps"), bankId: bank.id, bankName: bank.name,
        targetExamDate: bank.targetExamDate, mode: req.mode, studyDay: today, filter,
        shuffleOptions: previous?.shuffleOptions ?? Boolean(filter?.shuffleOptions ?? bank.shuffleOptionsDefault),
        currentIndex, currentSlotId: slots[currentIndex].id,
        answeredCount: slots.filter(s => s.result).length,
        correctCount: slots.filter(s => s.result === "correct").length,
        unknownCount: slots.filter(s => s.result === "unknown").length,
        status: "active", resumed: !!previous,
        bankUnseenCount: plan.unseen, extraBatchSize: plan.extraBatchSize,
        questions: slots.filter(s => !s.isRetry).map(s => toQuestionItem(byId.get(s.questionId)!, bank.name)),
        slots,
      };
      if (daily) {
        for (const old of Object.values(space.practiceSessions)) {
          if (old.mode === req.mode && old.bankId === bank.id && old.status === "active") old.status = "completed";
        }
      }
      space.practiceSessions[session.id] = session;
      saveSpace(spaceId, space);
      return ok(session as T, previous ? "已恢复练习" : "已开始练习");
    }

    case "qb_submit_answer":
    case "qb_rate_memory":
    case "qb_mark_practice_unknown":
    case "qb_undo_practice_answer": {
      const session = space.practiceSessions[String(input.sessionId ?? "")];
      const slot = session?.slots.find(s => s.id === input.slotId);
      const q = slot && space.questions.find(x => x.id === slot.questionId && !x.deletedAt);
      if (!session || !slot || !q || (input.questionId && input.questionId !== q.id) ||
          (input.sourceMode && input.sourceMode !== session.mode)) {
        return err("VALIDATION_ERROR", "练习会话或题目不存在");
      }
      const isReplacingExistingRating =
        command === "qb_rate_memory" && input.replaceLogId != null;
      if (
        !isReplacingExistingRating &&
        session.mode === "ebbinghaus" &&
        session.studyDay !== studyDay(nowIso())
      ) {
        if (session.status === "active") {
          session.status = "completed";
          saveSpace(spaceId, space);
        }
        return err("VALIDATION_ERROR", "昨日学习时间已到，本轮练习已自动归档，请查看今日学习计划");
      }
      const common = { retry: !!input.enqueueRetry, canOverride: false };
      let issue: string | null;
      if (command === "qb_submit_answer") {
        const req = input as unknown as SubmitAnswerInput;
        if (slot.result) return err("VALIDATION_ERROR", "这道题已经作答，请先撤销");
        const correct = gradeUserAnswer(q.answer, req.userAnswer);
        issue = changeWebPractice(space, session, slot, q, meta.deviceId, randomId, {
          ...common, result: correct ? "correct" : "wrong", rating: correct ? 3 : 1,
          answer: req.userAnswer, expectedLog: null, canOverride: !correct && q.questionType === "fill_blank",
        });
      } else if (command === "qb_rate_memory") {
        const req = input as unknown as RateMemoryInput;
        const subjective = q.questionType === "open_ended" || session.mode === "memorize";
        if (!subjective && !slot.result) return err("VALIDATION_ERROR", "请先提交这道题的答案");
        if (slot.result === "unknown") return err("VALIDATION_ERROR", "请先撤销「不会」再调整作答");
        if (req.overrideAsCorrect && !slot.canOverrideCorrect) return err("VALIDATION_ERROR", "当前无法进行判分纠偏");
        if (![1, 2, 3].includes(req.rating)) return err("VALIDATION_ERROR", "记忆评分无效");
        const result = req.overrideAsCorrect ? "correct" : subjective
          ? req.rating === 1 ? "wrong" : req.rating === 2 ? "partial" : "correct"
          : slot.result!;
        issue = changeWebPractice(space, session, slot, q, meta.deviceId, randomId, {
          ...common, result, rating: req.rating, answer: slot.userAnswer, expectedLog: req.replaceLogId ?? null,
          canOverride: slot.canOverrideCorrect && !req.overrideAsCorrect,
        });
      } else if (command === "qb_mark_practice_unknown") {
        issue = changeWebPractice(space, session, slot, q, meta.deviceId, randomId, {
          ...common, result: "unknown", rating: 1, answer: null,
          expectedLog: typeof input.replaceLogId === "number" ? input.replaceLogId : null,
        });
      } else {
        issue = changeWebPractice(space, session, slot, q, meta.deviceId, randomId, Number(input.expectedReviewLogId));
      }
      if (issue) return err("VALIDATION_ERROR", issue);
      saveSpace(spaceId, space);
      const response = {
        questionId: q.id, state: refreshQuestionDue(q.state), slots: session.slots, reviewLogId: slot.reviewLogId!,
      };
      if (command === "qb_submit_answer") {
        const res: SubmitAnswerResult = {
          ...response, isCorrect: slot.result === "correct", canOverrideCorrect: slot.canOverrideCorrect,
          expectedAnswer: q.answer, explanation: q.explanation,
        };
        return ok(res as T, res.isCorrect ? "回答正确" : "回答错误，已加入错题本");
      }
      if (command === "qb_rate_memory") {
        const res: RateMemoryResult = { ...response, rating: Number(input.rating) };
        return ok(res as T, "已记录记忆反馈");
      }
      return ok(response as T, command === "qb_undo_practice_answer" ? "已撤销作答" : "已标记为不会");
    }

    case "qb_save_practice_slot": {
      const req = input as unknown as SavePracticeSlotInput;
      const session = space.practiceSessions[req.sessionId];
      const slot = session?.slots.find((s) => s.id === req.slotId);
      if (session && session.mode === "ebbinghaus" && session.studyDay !== studyDay(nowIso())) {
        if (session.status === "active") {
          session.status = "completed";
          saveSpace(spaceId, space);
        }
        return err("VALIDATION_ERROR", "昨日学习时间已到，本轮练习已自动归档，请查看今日学习计划");
      }
      if (!slot || session.status !== "active") return err("VALIDATION_ERROR", "练习槽位不存在或已结束");
      if (slot.result) return ok(slot as T, "该题已经作答");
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
      space.examSessions[examId] = { ...exam, configJson: JSON.stringify(req) };
      saveSpace(spaceId, space);
      return ok(exam as T, "已生成模拟试卷");
    }

    case "qb_save_exam_answer": {
      const req = input as unknown as SaveExamAnswerInput;
      const exam = space.examSessions[req.examId];
      const item = exam?.items.find((i) => i.question.id === req.questionId);
      if (exam?.summary.status === "in_progress" && item) {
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
      if (exam.summary.status !== "in_progress") return ok(exam as T, "试卷已提交");
      const answers = (input.answers as FinalExamAnswer[] | undefined) ?? [];
      const pending = new Set(exam.items.map(item => item.question.id));
      if (!pending.size || answers.some(a => !pending.delete(a.questionId)) || pending.size) {
        return err("VALIDATION_ERROR", "请为每道题提交一次作答状态");
      }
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
      recordWebExam(space, meta.deviceId, exam.summary.id, exam.items.filter(i => i.question.questionType !== "open_ended"));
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
      if (exam.summary.status === "completed") return ok(exam as T, "已完成主观题自评");
      const subjective = exam.items.filter(i => i.question.questionType === "open_ended" && i.earnedScore == null);
      const pending = new Set(subjective.map(i => i.question.id));
      if (exam.summary.status !== "pending_self_grade" || !Array.isArray(req.grades) ||
          req.grades.some(g => !Number.isFinite(g.earnedScore) || !pending.delete(g.questionId)) || pending.size) {
        return err("VALIDATION_ERROR", "请为每道主观题打分一次");
      }
      for (const g of req.grades) {
        const it = subjective.find(i => i.question.id === g.questionId)!;
        it.earnedScore = Math.max(0, Math.min(it.maxScore, g.earnedScore));
        it.isCorrect = !g.addToWrong && it.earnedScore >= it.maxScore * 0.6;
      }
      recordWebExam(space, meta.deviceId, exam.summary.id, subjective);
      exam.pendingSubjectiveCount = 0;
      exam.summary.earnedScore = exam.items.reduce((s, it) => s + (it.earnedScore ?? 0), 0);
      exam.summary.status = "completed";
      exam.wrongQuestionIds = exam.items
        .filter((item) => item.isCorrect === false)
        .map((item) => item.question.id);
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
      if (bankId && !space.banks.some(b => b.id === bankId && !b.deletedAt)) {
        return err("VALIDATION_ERROR", "题库不存在");
      }
      return ok(webAnalytics(space, bankId, nowIso()) as T, "已生成记忆统计");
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
      if (req.isPinned) for (const other of space.countdowns) other.isPinned = false;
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
      if (input.isPinned) for (const other of space.countdowns) other.isPinned = false;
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
        pendingOutboxCount: await webUnsyncedCount(meta, space, false),
        openConflictCount: space.conflicts.filter((c) => c.status === "open").length,
        autoSyncWindowLabel: "每日 00:10 至 02:40（北京时间）",
        cloudSignedIn: !!meta.session,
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

    case "system_clear_local_data": {
      const includeQuestionBanks = input.includeQuestionBanks === true;
      const includeLogs = input.includeLogs !== false;
      const hadSession = Boolean(meta.session);
      if (meta.session) {
        try {
          const client = createAppwriteClient(
            meta.runtimeConfig.appwriteEndpoint,
            meta.runtimeConfig.appwriteProjectId
          );
          await new Account(client).deleteSession({ sessionId: "current" });
        } catch {
          // 网络异常时仍需完成本地清理。
        }
      }
      meta.session = null;
      meta.activeOwnerSpaceId = "local";
      saveMeta(meta);

      await flushSpaceWrites();
      const stored = await idbListSpaces();
      for (const [id, raw] of memorySpaces) {
        if (!stored.has(id)) stored.set(id, raw);
      }
      const ids = new Set(stored.keys());
      ids.add("local");
      memorySpaces.clear();
      for (const id of ids) {
        const source = stored.has(id)
          ? decodeWebSpace(stored.get(id)!)
          : emptySpace();
        saveSpace(id, clearWebSpaceData(source, includeQuestionBanks));
      }
      await flushSpaceWrites();
      lockWeb();
      const result: ClearLocalDataResult = {
        clearedDataFiles: ids.size,
        clearedVaultFiles: hadSession ? 1 : 0,
        clearedLogFiles: includeLogs ? ids.size : 0,
        clearedCacheFiles: ids.size,
        webviewCleared: true,
        webviewDeferredClear: false,
        questionBanksCleared: includeQuestionBanks,
        clearedAt: nowIso(),
      };
      return ok(
        result as T,
        includeQuestionBanks
          ? "已清除当前浏览器中的全部本地数据（含题库）"
          : "已清除当前浏览器中的本地数据（已保留本地题库）"
      );
    }

    case "cloud_get_status": {
      const cfg = meta.runtimeConfig;
      const configured = Boolean(cfg.appwriteEndpoint && cfg.appwriteProjectId && cfg.coreApiUrl);
      const localSpace = verifiedSpace ? loadSpace("local") : emptySpace();
      const overview: CloudStatusOverview = {
        configured,
        runtimeConfig: cfg,
        activeOwnerSpaceId: spaceId,
        deviceId: meta.deviceId,
        session: meta.session,
        hasUnclaimedLocalData:
          spaceId !== "local" &&
          (localSpace.banks.some((b) => !b.deletedAt) ||
            localSpace.countdowns.length > 0 ||
            Object.keys(exportableWebPreferences(localSpace)).some((k) =>
              isWebNavigationPrefKey(k)
            )),
        hasLocalData: webHasAnyData(space),
        syncPreferences: space.cloudPreferences,
        localCloudVersion: space.cloudVersion,
        remoteCloudVersion: null,
        quota: null,
        backups: [],
        officialBanks: [],
        pendingOutboxCount: await webUnsyncedCount(meta, space, false),
        openConflictCount: space.conflicts.filter((c) => c.status === "open").length,
      };
      let remote = loginHead;
      if (remote) loginHead = null;
      if (!remote && args?.refreshRemote && configured && meta.session) {
        const headRes = await callCoreApiFromWeb<WebHead>(cfg, "GET", `/sync/head?schoolId=${SCHOOL_MANIFEST.schoolId}`, true);
        if (!headRes.ok) return err(headRes.code, headRes.message);
        remote = headRes.data;
      }
      if (remote && meta.session) {
        if (!webAuthorized(meta) || remote.profile?.userId !== meta.session.userId ||
            remote.profile?.schoolId !== meta.session.schoolId) {
          return err("SESSION_EXPIRED", "账号已切换，请重新登录");
        }
        const fresh = loadSpace(spaceId);
        if (recoverWebCommit(meta, fresh, remote.head)) {
          overview.localCloudVersion = fresh.cloudVersion;
          overview.pendingOutboxCount = await webUnsyncedCount(meta, fresh, false);
        }
        overview.remoteCloudVersion = remote.head === null ? 0 : remote.head?.headVersion ?? null;
        overview.backups = remote.head?.backupRefs ?? [];
        overview.quota = remote.quota ?? null;
        overview.officialBanks = remote.officialBanks ?? [];
      }
      return ok(overview as T, "已加载云服务状态");
    }

    case "cloud_scan_sensitive_text":
      return ok(scanWebSensitiveText(space) as T, "已完成网页端敏感文本检测");

    case "cloud_save_runtime_config": {
      const nextCfg = (args?.config ?? input) as CloudRuntimeConfig;
      meta.runtimeConfig = { ...defaultRuntimeConfig(), ...nextCfg };
      saveMeta(meta);
      if (typeof window !== "undefined") {
        window.dispatchEvent(new Event("announcements-scope-changed"));
      }
      if (meta.session) lockWeb();
      return handleWebCommand<T>("cloud_get_status", { refreshRemote: true });
    }

    case "cloud_register_with_invite": {
      const req = input as unknown as CloudRegisterInput;
      return callCoreApiFromWeb<T>(meta.runtimeConfig, "POST", "/auth/register", false, req);
    }

    case "cloud_prepare_login_review": {
      if (!meta.session) return err("UNAUTHENTICATED", "请先登录云账号");
      const guest = loadSpace("local");
      const account = loadSpace(spaceId);
      const rawMode = typeof args?.mode === "string" ? args.mode.trim() : "";
      const mode: "unified" | "guest_only" | "account_only" =
        rawMode === "unified" || rawMode === "guest_only" || rawMode === "account_only"
          ? rawMode
          : args?.guestOnly === false
            ? "account_only"
            : "guest_only";
      let remote: WebSpaceStore | undefined;
      let fileId: string | undefined;
      let remoteHeadVersion = account.cloudVersion;
      let items: LoginReviewItem[];
      const identicalGuestRemote: Array<{ category: string; entityId: string }> = [];

      if (mode !== "guest_only") {
        const res = await readWebHead(meta);
        if (!res.ok) return err(res.code, res.message);
        const ref = res.data?.head?.backupRefs[0];
        if (ref && res.data?.head) {
          remote = emptySpace();
          fileId = ref.fileId;
          remote.cloudVersion = res.data.head.headVersion;
          remoteHeadVersion = remote.cloudVersion;
          restoreWebBundle(remote, await readWebBackup(meta, ref, remote.cloudVersion), "overwrite", true);
          replayWebStudy(remote);
        } else if (mode === "account_only") {
          return err("BACKUP_INVALID", "没有可核对的云端备份");
        } else {
          remoteHeadVersion = res.data?.head?.headVersion ?? 0;
        }
      }

      const includePrefs = account.cloudPreferences.preferences;
      if (mode === "guest_only") {
        items = await buildWebReviewItems(guest, account);
      } else if (mode === "account_only" && remote) {
        const local = await buildWebReviewItems(account, remote, includePrefs);
        const onlyRemote = (await buildWebReviewItems(remote, account, includePrefs)).filter(item => item.status === "local_only");
        items = local.map(item => ({
          ...item, itemId: item.itemId.replace(/^local:/, "account:"), sourceSpace: "account",
          recommended: item.status === "local_only" ? "keep_local" : "skip",
        }));
        for (const item of onlyRemote) items.push({
          ...item, itemId: item.itemId.replace(/^local:/, "account:"), sourceSpace: "account",
          status: "remote_only", recommended: "use_remote", localHash: null, remoteHash: item.localHash,
          remoteUpdatedAt: item.localUpdatedAt, localUpdatedAt: null,
        });
      } else if (!remote) {
        // unified 场景 1：云端暂无备份，直接列出本机游客数据并默认推荐迁入。
        items = (await buildWebReviewItems(guest, account)).map((item) => ({
          ...item,
          recommended: item.status === "local_only" ? "keep_local" : "skip",
        }));
      } else if (!webHasAnyData(account) && webHasAnyData(guest)) {
        // unified 场景 2：账号本机为空、游客与云端均有数据 -> 直接游客 vs 云端一次统筹比对。
        const compared = await buildWebReviewItems(guest, remote, includePrefs);
        const onlyRemote = (await buildWebReviewItems(remote, guest, includePrefs)).filter(
          (item) => item.status === "local_only"
        );
        const comparedKeys = new Set(compared.map((item) => `${item.category}:${item.entityId}`));
        for (const bank of guest.banks.filter((b) => !b.deletedAt)) {
          if (!comparedKeys.has(`bank:${bank.id}`) && remote.banks.some((b) => b.id === bank.id && !b.deletedAt)) {
            identicalGuestRemote.push({ category: "bank", entityId: bank.id });
          }
        }
        for (const cd of guest.countdowns) {
          if (!comparedKeys.has(`countdown:${cd.id}`) && remote.countdowns.some((c) => c.id === cd.id)) {
            identicalGuestRemote.push({ category: "countdown", entityId: cd.id });
          }
        }
        if (includePrefs) {
          for (const key of Object.keys(exportableWebPreferences(guest))) {
            if (!comparedKeys.has(`navigation_layout:${key}`) && remote.preferences?.[key] !== undefined) {
              identicalGuestRemote.push({ category: "navigation_layout", entityId: key });
            }
          }
        }
        items = compared.map((item) => ({
          ...item,
          recommended: item.status === "local_only" ? "keep_local" : "skip",
        }));
        for (const item of onlyRemote) {
          items.push({
            ...item,
            itemId: item.itemId.replace(/^local:/, "account:"),
            sourceSpace: "account",
            status: "remote_only",
            recommended: "use_remote",
            localHash: null,
            remoteHash: item.localHash,
            remoteUpdatedAt: item.localUpdatedAt,
            localUpdatedAt: null,
          });
        }
      } else {
        // unified 场景 2b / 4：账号本机已有数据，先对比账号本机与云端，再附带游客项。
        const local = await buildWebReviewItems(account, remote, includePrefs);
        const onlyRemote = (await buildWebReviewItems(remote, account, includePrefs)).filter(
          (item) => item.status === "local_only"
        );
        items = local.map((item) => ({
          ...item,
          itemId: item.itemId.replace(/^local:/, "account:"),
          sourceSpace: "account",
          recommended: item.status === "local_only" ? "keep_local" : "skip",
        }));
        for (const item of onlyRemote) {
          items.push({
            ...item,
            itemId: item.itemId.replace(/^local:/, "account:"),
            sourceSpace: "account",
            status: "remote_only",
            recommended: "use_remote",
            localHash: null,
            remoteHash: item.localHash,
            remoteUpdatedAt: item.localUpdatedAt,
            localUpdatedAt: null,
          });
        }
        if (webHasAnyData(guest)) {
          const guestItems = (await buildWebReviewItems(guest, account)).map((item) => ({
            ...item,
            recommended: item.status === "local_only" ? "keep_local" : "skip",
          }));
          items.push(...guestItems);
        }
      }

      const now = Date.now();
      webReviewPreviews.clear();
      const token = randomId("review");
      webReviewPreviews.set(token, {
        token,
        mode,
        remote,
        fileId,
        userId: meta.session.userId,
        ownerSpaceId: spaceId,
        items,
        identicalGuestRemote,
        fingerprint: await webReviewFingerprint(account, guest),
        expiresAt: now + 600_000,
      });
      const preview: LoginReviewPreview = {
        token,
        userId: meta.session.userId,
        ownerSpaceId: spaceId,
        mode,
        remoteHeadVersion,
        remoteFileId: fileId ?? null,
        generatedAt: nowIso(),
        localSummary: webSpaceSummary(account),
        guestSummary: webSpaceSummary(guest),
        remoteSummary: remote ? webSpaceSummary(remote) : null,
        items,
      };
      return ok(preview as T, "已生成登录数据核对预览");
    }

    case "cloud_apply_login_review": {
      const req = input as unknown as CloudLoginReviewApplyInput;
      const prepared = webReviewPreviews.get(req.token);
      if (!prepared || prepared.expiresAt <= Date.now()) {
        return err("VALIDATION_ERROR", "数据核对已过期，请重新核对");
      }
      if (
        !meta.session ||
        prepared.userId !== meta.session.userId ||
        prepared.ownerSpaceId !== spaceId
      ) {
        webReviewPreviews.delete(req.token);
        return err("SESSION_EXPIRED", "账号已切换，请重新核对登录数据");
      }
      const guest = loadSpace("local");
      const account = loadSpace(spaceId);
      if ((await webReviewFingerprint(account, guest)) !== prepared.fingerprint) {
        webReviewPreviews.delete(req.token);
        return err("VALIDATION_ERROR", "本机数据已变化，请重新核对");
      }
      const remote = prepared.remote;
      if (remote) {
        const check = await readWebHead(meta);
        if (!check.ok) return err(check.code, check.message);
        if (check.data?.head?.headVersion !== remote.cloudVersion ||
            check.data.head.backupRefs[0]?.fileId !== prepared.fileId) {
          webReviewPreviews.delete(req.token);
          return err("VERSION_CONFLICT", "云端内容已变化，请重新核对");
        }
      }

      let guestMutated = false;
      const applyFromSource = (
        from: WebSpaceStore,
        category: string,
        entityId: string,
        modeKind: "copy" | "guest",
        replaceExisting: boolean,
        removeFromGuest: boolean
      ): string | null => {
        if (category === "bank") {
          const bank = from.banks.find((b) => b.id === entityId);
          if (!bank) return "待合并的题库不存在";
          if (replaceExisting) removeWebBank(account, bank.id);
          const guestSessions = removeFromGuest
            ? Object.entries(guest.practiceSessions).filter(([, s]) => s.bankId === bank.id)
            : [];
          if (
            guestSessions.length &&
            (account.banks.some((b) => b.id === bank.id) ||
              guestSessions.some(([id]) => account.practiceSessions[id]) ||
              from.questions.some(
                (q) => q.bankId === bank.id && account.questions.some((existing) => existing.id === q.id)
              ))
          ) {
            return "访客练习与当前题库编号重复，已保留访客数据";
          }
          restoreWebBundle(account, bankRecords(from, bank), modeKind);
          if (removeFromGuest) {
            for (const [id, practice] of guestSessions) account.practiceSessions[id] = practice;
            removeWebBank(guest, bank.id);
            guestMutated = true;
          }
          return null;
        }
        if (category === "countdown") {
          const countdown = from.countdowns.find((entry) => entry.id === entityId);
          if (!countdown) return "待合并的倒计时不存在";
          if (replaceExisting) account.countdowns = account.countdowns.filter((c) => c.id !== countdown.id);
          restoreWebBundle(account, { countdowns: [countdown] }, "copy");
          if (removeFromGuest) {
            guest.countdowns = guest.countdowns.filter((c) => c.id !== countdown.id);
            guestMutated = true;
          }
          return null;
        }
        if (category === "navigation_layout") {
          const sourceVal = from.preferences?.[entityId];
          if (sourceVal === undefined || !isValidNavigationPreferencePayload(sourceVal)) {
            return "待合并的导航布局不存在或格式无效";
          }
          account.preferences[entityId] = structuredClone(sourceVal);
          account.preferenceRevisions[entityId] =
            Number(account.preferenceRevisions[entityId] ?? 0) + 1;
          account.preferenceUpdatedAt[entityId] = nowIso();
          if (removeFromGuest) {
            delete guest.preferences[entityId];
            delete guest.preferenceRevisions[entityId];
            delete guest.preferenceUpdatedAt[entityId];
            guestMutated = true;
          }
          return null;
        }
        return null;
      };

      // 统一比对且账号空间为空时，自动采纳游客与云端完全一致的实体并移除游客重复项。
      if (remote && prepared.identicalGuestRemote.length > 0) {
        for (const identical of prepared.identicalGuestRemote) {
          const failMsg = applyFromSource(remote, identical.category, identical.entityId, "copy", true, false);
          if (!failMsg) {
            if (identical.category === "bank") removeWebBank(guest, identical.entityId);
            else if (identical.category === "countdown") guest.countdowns = guest.countdowns.filter((c) => c.id !== identical.entityId);
            else if (identical.category === "navigation_layout") {
              delete guest.preferences[identical.entityId];
              delete guest.preferenceRevisions[identical.entityId];
              delete guest.preferenceUpdatedAt[identical.entityId];
            }
            guestMutated = true;
          }
        }
      }

      const seen = new Set<string>();
      for (const decision of req.decisions) {
        const item = prepared.items.find(entry => entry.itemId === decision.itemId);
        if (!item || seen.has(item.itemId)) return err("VALIDATION_ERROR", "核对项重复或不存在");
        seen.add(item.itemId);
        const choice = decision.resolution;
        if (choice === "skip") continue;

        if (item.sourceSpace === "account") {
          if (choice === "keep_local") continue;
          if (!remote || (choice !== "use_remote" && choice !== "keep_both")) {
            return err("VALIDATION_ERROR", "核对方式无效");
          }
          if (item.category === "navigation_layout" && choice === "keep_both") {
            return err("VALIDATION_ERROR", "导航布局不支持保留双份，请选择保留本机或采用云端");
          }
          const failMsg = applyFromSource(remote, item.category, item.entityId, "copy", choice === "use_remote", false);
          if (failMsg) return err("VALIDATION_ERROR", failMsg);
        } else {
          // sourceSpace === "local"（游客项）
          if (choice === "use_remote") {
            if (!remote) return err("VALIDATION_ERROR", "当前没有可用的云端数据");
            const failMsg = applyFromSource(remote, item.category, item.entityId, "copy", true, false);
            if (failMsg) return err("VALIDATION_ERROR", failMsg);
          } else if (choice === "keep_local" || choice === "keep_both") {
            if (item.category === "navigation_layout" && choice === "keep_both") {
              return err("VALIDATION_ERROR", "导航布局不支持保留双份，请选择认领或暂不认领");
            }
            if (choice === "keep_both" && remote && item.remoteHash && !account.banks.some((b) => b.id === item.entityId)) {
              const remoteErr = applyFromSource(remote, item.category, item.entityId, "copy", false, false);
              if (remoteErr) return err("VALIDATION_ERROR", remoteErr);
            }
            const failMsg = applyFromSource(
              guest,
              item.category,
              item.entityId,
              choice === "keep_both" ? "copy" : "guest",
              false,
              true
            );
            if (failMsg) return err(failMsg.includes("编号重复") ? "VERSION_CONFLICT" : "VALIDATION_ERROR", failMsg);
          } else {
            return err("VALIDATION_ERROR", "核对方式无效");
          }
        }
      }

      if (req.clearGuestAfterApply) {
        const empty = emptySpace();
        Object.assign(guest, empty);
        guestMutated = true;
      }

      const remoteComplete = prepared.items
        .filter((item) => prepared.mode !== "unified" || Boolean(item.remoteHash))
        .every((item) =>
          req.decisions.some((d) => d.itemId === item.itemId && d.resolution !== "skip")
        );
      if (remote && remoteComplete) {
        account.campusReplicas = remote.campusReplicas;
        delete account.pendingCommit;
        const remoteIndex = await webIndex(meta, remote, true);
        const nextIndex = retainWebKeys(
          structuredClone(remoteIndex),
          await webIndex(meta, account, true)
        );
        if (remoteIndex.preferences) {
          nextIndex.preferences = { ...remoteIndex.preferences };
        }
        account.recordIndex = nextIndex;
        account.cloudVersion = remote.cloudVersion;
        account.lastPayloadHash = null;
        account.conflicts = [];
      }
      if (!webAuthorized(meta) || await webReviewFingerprint(loadSpace(spaceId), loadSpace("local")) !== prepared.fingerprint) {
        return err("VERSION_CONFLICT", "核对期间账号或数据已变化，请重试");
      }
      saveSpace(spaceId, account);
      if (guestMutated) {
        await flushSpaceWrites();
        saveSpace("local", guest);
      }
      webReviewPreviews.delete(req.token);
      return handleWebCommand<T>("cloud_get_status", { refreshRemote: false });
    }

    case "cloud_prepare_logout": {
      if (!meta.session) return err("UNAUTHENTICATED", "请先登录云账号");
      const accountSpaceId = meta.session.ownerSpaceId;
      const account = loadSpace(accountSpaceId);
      const unsyncedCount = await webUnsyncedCount(meta, account);
      const preview: CloudLogoutPreview = {
        userId: meta.session.userId,
        email: meta.session.email,
        ownerSpaceId: accountSpaceId,
        summary: webSpaceSummary(account),
        unsyncedCount,
      };
      return ok(preview as T, "已读取退出账号的数据摘要");
    }

    case "cloud_login": {
      const req = input as unknown as CloudLoginInput;
      const cfg = meta.runtimeConfig;
      if (!cfg.appwriteEndpoint || !cfg.appwriteProjectId || !cfg.coreApiUrl) {
        return err("VALIDATION_ERROR", "请先点击右上角「节点」配置 Appwrite 与 Core API 地址");
      }
      const auth = await signIn(browserAccount(cfg.appwriteEndpoint, cfg.appwriteProjectId), req);
      if (auth.code !== "OK") return err(auth.code, auth.message);
      temporaryJwt = null;
      const headRes = await callCoreApiFromWeb<WebHead>(cfg, "GET", `/sync/head?schoolId=${SCHOOL_MANIFEST.schoolId}`, true);
      if (!headRes.ok || !headRes.data?.profile || headRes.data.profile.userId !== auth.user.$id || headRes.data.profile.schoolId !== SCHOOL_MANIFEST.schoolId) {
        const client = createAppwriteClient(cfg.appwriteEndpoint, cfg.appwriteProjectId);
        await new Account(client).deleteSession({ sessionId: "current" }).catch(() => undefined);
        return err(headRes.ok ? "SCHOOL_MISMATCH" : headRes.code, headRes.ok ? "账号学校不符" : headRes.message);
      }
      const p = headRes.data.profile;
      const nextSpaceId = `user:${p.userId}`;
      webReviewPreviews.clear();
      meta.session = {
        userId: p.userId,
        email: p.email,
        displayName: p.displayName ?? null,
        schoolId: p.schoolId,
        ownerSpaceId: nextSpaceId,
        role: p.isAdmin ? "admin" : "user",
        mfaEnabled: auth.user.mfa,
        lastVerifiedAt: nowIso(),
      };
      meta.activeOwnerSpaceId = nextSpaceId;
      saveMeta(meta);
      verifiedSpace = nextSpaceId;
      await ensureSpaceLoaded(nextSpaceId);
      loginHead = headRes.data;
      previewFile = null;
      try {
        window.sessionStorage?.setItem("superwzbc_post_login_reconcile", "1");
      } catch {
        // 隐私模式可能禁用 sessionStorage
      }
      window.dispatchEvent(new Event("web-login"));
      return handleWebCommand<T>("cloud_get_status", { refreshRemote: false });
    }

    case "cloud_logout": {
      const req = input as Partial<CloudLogoutInput>;
      const choice = req.choice === "follow_account" ? "follow_account" : "keep_local";
      if (!meta.session) return err("UNAUTHENTICATED", "请先登录云账号");
      const accountSpaceId = meta.session.ownerSpaceId;
      if (
        !accountSpaceId.startsWith("user:") ||
        meta.activeOwnerSpaceId !== accountSpaceId
      ) {
        return err("SESSION_EXPIRED", "账号状态已变化，请重新登录");
      }
      const account = loadSpace(accountSpaceId);
      if (choice === "follow_account" && (await webUnsyncedCount(meta, account) > 0 ||
          !webAuthorized(meta) || JSON.stringify(loadSpace(accountSpaceId)) !== JSON.stringify(account))) {
        return err(
          "VALIDATION_ERROR",
          "当前账号还有未同步数据，请先同步或选择保留在本机"
        );
      }
      if (choice === "follow_account") {
        try {
          await clearWebAccountSpaceCache(accountSpaceId);
        } catch {
          return err("INTERNAL_ERROR", "清除本机缓存失败，请稍后重试");
        }
      }
      webReviewPreviews.clear();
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
      lockWeb();
      return handleWebCommand<T>("cloud_get_status", { refreshRemote: false });
    }

    case "cloud_claim_local_data": {
      if (spaceId === "local") return err("VALIDATION_ERROR", "请先登录云账号");
      const guest = loadSpace("local");
      for (const bank of guest.banks) {
        if (!space.banks.some((item) => item.id === bank.id)) space.banks.push(bank);
      }
      for (const question of guest.questions) {
        if (!space.questions.some((item) => item.id === question.id)) space.questions.push(question);
      }
      for (const event of guest.learningEvents) {
        if (!space.learningEvents.some((item) => item.eventId === event.eventId)) {
          space.learningEvents.push(event);
        }
      }
      for (const countdown of guest.countdowns) {
        if (!space.countdowns.some((item) => item.id === countdown.id)) {
          space.countdowns.push(countdown);
        }
      }
      for (const [id, session] of Object.entries(guest.practiceSessions)) {
        if (!space.practiceSessions[id]) space.practiceSessions[id] = session;
      }
      for (const [id, session] of Object.entries(guest.examSessions)) {
        if (!space.examSessions[id]) space.examSessions[id] = session;
      }
      for (const [prefKey, prefVal] of Object.entries(exportableWebPreferences(guest))) {
        if (!Object.prototype.hasOwnProperty.call(space.preferences, prefKey)) {
          space.preferences[prefKey] = structuredClone(prefVal);
          space.preferenceRevisions[prefKey] =
            Number(space.preferenceRevisions[prefKey] ?? 0) + 1;
          space.preferenceUpdatedAt[prefKey] =
            guest.preferenceUpdatedAt?.[prefKey] ?? nowIso();
        }
      }
      space.campusReplicas = {
        syncedAt: space.campusReplicas.syncedAt ?? guest.campusReplicas.syncedAt,
        schedule: space.campusReplicas.schedule ?? guest.campusReplicas.schedule,
        exams: space.campusReplicas.exams ?? guest.campusReplicas.exams,
        tasks: space.campusReplicas.tasks ?? guest.campusReplicas.tasks,
        electricitySummary:
          space.campusReplicas.electricitySummary ?? guest.campusReplicas.electricitySummary,
        librarySeatSummary:
          space.campusReplicas.librarySeatSummary ?? guest.campusReplicas.librarySeatSummary,
      };
      saveSpace(spaceId, space);
      saveSpace("local", emptySpace());
      return handleWebCommand<T>("cloud_get_status", { refreshRemote: true });
    }

    case "cloud_sync_now":
      return await syncWeb(meta, space, input as unknown as CloudSyncNowInput) as ApiResponse<T>;

    case "cloud_web_rollback": {
      const key = spaceId + ":pre_restore";
      await ensureSpaceLoaded(key);
      const raw = memorySpaces.get(key);
      if (!raw || !Array.isArray(JSON.parse(raw)?.banks)) {
        return err("BACKUP_INVALID", "当前账号没有可用的本机安全快照");
      }
      if (input.confirmed !== true) return ok(true as T);
      if (spaceId !== verifiedSpace || JSON.stringify(loadSpace(spaceId)) !== JSON.stringify(space)) {
        return err("VERSION_CONFLICT", "本机数据已变化，请重新确认");
      }
      const previous = decodeWebSpace(raw);
      previous.lastPayloadHash = null;
      saveSpace(spaceId, previous);
      return ok(true as T, "已回到上次覆盖恢复前的本机状态");
    }

    case "cloud_resolve_conflict":
    case "cloud_preview_restore":
    case "cloud_execute_restore": {
      const before = JSON.stringify(space);
      const previewing = command === "cloud_preview_restore";
      const resolving = command === "cloud_resolve_conflict";
      const conflict = resolving ? space.conflicts.find(item =>
        item.conflictId === input.conflictId && item.status === "open") : undefined;
      if (resolving && !conflict) return err("VALIDATION_ERROR", "未找到对应同步冲突");
      const resolution = resolving ? String(input.resolution ?? "") : "";
      if (conflict && !["keep_local", "keep_remote", "keep_both"].includes(resolution)) {
        return err("VALIDATION_ERROR", "无效的冲突解决策略");
      }
      const expected = conflict ? parseBackupJson<{ serverVersion: number; manifestFileId: string }>(conflict.remoteJson) : null;
      const fileId = String(expected?.manifestFileId ?? args?.fileId ?? input.fileId ?? "");
      const mode = conflict ? (resolution === "keep_remote" ? "overwrite" : "copy") : String(input.mode ?? "copy");
      const empty = !webHasAnyData(space);
      let bundle: Bundle;
      let version = 0;
      let latest = false;
      if (!previewing) {
        if (!["latest", "overwrite", "copy"].includes(mode)) return err("VALIDATION_ERROR", "未知的恢复方式");
        if (!conflict && mode === "overwrite" && input.confirmedOverwrite !== true) return err("VALIDATION_ERROR", "覆盖恢复需要二次确认");
        const check = await readWebHead(meta);
        if (!check.ok || !check.data) return err(check.code, check.message);
        const head = check.data.head;
        if (conflict && head?.backupRefs[0] &&
            (head.headVersion !== expected?.serverVersion || head.backupRefs[0].fileId !== fileId)) {
          if (webAuthorized(meta) && JSON.stringify(loadSpace(spaceId)) === before) {
            conflict.remoteJson = JSON.stringify({ serverVersion: head.headVersion, manifestFileId: head.backupRefs[0].fileId });
            saveSpace(spaceId, space);
          }
          return err("VERSION_CONFLICT", "云端版本已变化，请重新核对后选择");
        }
        const ref = head?.backupRefs.find(item => item.fileId === fileId);
        if (!head || !ref) return err("BACKUP_INVALID", "恢复点已失效，请刷新");
        latest = head.backupRefs[0]?.fileId === fileId;
        if (mode === "latest" && (!empty || !latest)) return err("VERSION_CONFLICT", "本机数据或备份已变化，请先核对差异");
        version = latest ? head.headVersion : ref.version;
        bundle = await readWebBackup(meta, ref, version);
      } else {
        const file = await downloadWebFile(meta, fileId);
        bundle = file.bundle;
        previewFile = { ...file, fileId, space: spaceId, expires: Date.now() + 600_000 };
      }
      const schoolId = String(bundle.schoolId ?? "");
      const banksArr = Array.isArray(bundle.banks) ? bundle.banks : [];
      const questionsArr = Array.isArray(bundle.questions) ? bundle.questions : [];
      const eventsArr = Array.isArray(bundle.learningEvents) ? bundle.learningEvents : [];
      const countdownsArr = Array.isArray(bundle.countdowns) ? bundle.countdowns : [];
      const schedObj = (bundle.schedule as Record<string, unknown> | null) ?? null;
      const schedCourses = Array.isArray(schedObj?.courses) ? schedObj!.courses : [];
      const schoolMatches = schoolId === SCHOOL_MANIFEST.schoolId;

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
          navigationMobilePinned: extractWebNavPreview(bundle, NAV_MOBILE_PREF_KEY),
          navigationDesktopPinned: extractWebNavPreview(bundle, NAV_DESKTOP_PREF_KEY),
          schoolMatches,
        };
        return ok(preview as T, "备份校验通过");
      }

      if (!schoolMatches) {
        return err(
          "SCHOOL_MISMATCH",
          `备份归属学校（${schoolId}）与当前应用（${SCHOOL_MANIFEST.schoolId}）不一致`
        );
      }
      const applyPrefs = space.cloudPreferences.preferences;
      let restored: { banks: number; questions: number; events: number; courses: number };
      try {
        restored = resolution === "keep_local" ? { banks: 0, questions: 0, events: 0, courses: 0 }
          : restoreWebBundle(space, bundle, mode, applyPrefs);
      } catch (error) {
        return err(
          "BACKUP_INVALID",
          `备份结构无效：${error instanceof Error ? error.message : String(error)}`
        );
      }
      if (restored.events) replayWebStudy(space);
      if (conflict && resolution !== "keep_remote") {
        const remote = emptySpace();
        restoreWebBundle(remote, bundle, "overwrite", true);
        replayWebStudy(remote);
        const remoteIdx = await webIndex(meta, remote, true);
        const nextIdx = retainWebKeys(
          structuredClone(remoteIdx),
          await webIndex(meta, space, true)
        );
        if (remoteIdx.preferences) {
          nextIdx.preferences = { ...remoteIdx.preferences };
        }
        space.recordIndex = nextIdx;
        space.cloudVersion = version;
        space.lastPayloadHash = null;
        delete space.pendingCommit;
      } else if (latest && (empty || mode === "overwrite")) {
        delete space.pendingCommit;
        space.cloudVersion = version;
        const includesStudy = bundle.questionBankIncluded === true ||
          (bundle.questionBankIncluded !== false && !!(banksArr.length || questionsArr.length || eventsArr.length));
        const restoredScope = {
          ...space,
          cloudPreferences: {
            ...space.cloudPreferences,
            questionBank: includesStudy,
            preferences: applyPrefs && bundle.preferences != null,
          },
        };
        space.recordIndex = await webIndex(meta, restoredScope);
        space.lastPayloadHash = await webFullBackupFingerprint(meta, restoredScope);
      } else {
        space.lastPayloadHash = null;
      }
      if (!webAuthorized(meta) || JSON.stringify(loadSpace(spaceId)) !== before) {
        return err("VERSION_CONFLICT", "恢复期间本机数据已变化，请重新预览");
      }
      if (mode === "overwrite") {
        const key = spaceId + ":pre_restore";
        try {
          await flushSpaceWrites();
          if (typeof indexedDB === "undefined") writeStorage(SPACE_STORAGE_PREFIX + key, before);
          else await idbSetSpace(key, before);
          memorySpaces.set(key, before);
        } catch {
          return err("INTERNAL_ERROR", "无法保存安全快照，已取消覆盖恢复");
        }
        if (verifiedSpace !== spaceId || JSON.stringify(loadSpace(spaceId)) !== before) {
          return err("VERSION_CONFLICT", "本机数据已变化，请重新预览");
        }
      }
      if (conflict) {
        space.conflicts = space.conflicts.filter(c => c.entityType !== "cloud_snapshot");
        appendLog(space, "cloud_sync", "conflict_resolve", "ok", `已解决同步冲突（云端 v${version}）`);
        saveSpace(spaceId, space);
        return ok(space.conflicts.filter(c => c.status === "open") as T, "冲突已处理，待传改动将在下次同步时提交");
      }
      appendLog(
        space,
        "backup_restore",
        mode,
        "ok",
        `网页端恢复完成（${restored.banks} 个题库、${restored.questions} 道题、${restored.events} 条学习事件）`
      );
      saveSpace(spaceId, space);
      const res: ExecuteRestoreResult = {
        mode,
        safetyBackupPath: null,
        restoredBanks: restored.banks,
        restoredQuestions: restored.questions,
        restoredEvents: restored.events,
        restoredCourses: restored.courses,
        verifiedOk: true,
      };
      return ok(res as T, "云端备份已恢复到浏览器本地空间");
    }

    case "cloud_list_conflicts":
      return ok(space.conflicts.filter((c) => c.status === "open") as T, "已加载冲突列表");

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

    case "cloud_clear_campus_category": {
      const category = String(args?.category ?? input.category ?? "");
      const valid = new Set([
        "schedule",
        "exams",
        "tasks",
        "electricity_summary",
        "library_seat_summary",
      ]);
      if (!valid.has(category)) return err("VALIDATION_ERROR", "未知的校园数据分类");
      if (category === "schedule") {
        space.cloudPreferences.schedule = false;
      } else if (category === "exams") {
        space.cloudPreferences.exams = false;
      } else if (category === "tasks") {
        space.cloudPreferences.tasks = false;
      } else if (category === "electricity_summary") {
        space.cloudPreferences.electricitySummary = false;
      } else {
        space.cloudPreferences.librarySeatSummary = false;
      }
      saveSpace(spaceId, space);
      const key = category === "electricity_summary" ? "electricitySummary"
        : category === "library_seat_summary" ? "librarySeatSummary" : category;
      const res = await syncWeb(meta, space, { lane: "full_backup" }, false, key);
      if (!res.ok) return err(res.code, "已关闭此项同步，云端清理尚未完成。" + res.message);
      return ok(res.data as T, "已关闭此项同步，最新云端备份不再包含该分类");
    }

    case "cloud_run_due_syncs": {
      const now = new Date();
      const beijing = new Date(now.getTime() + 8 * 3600 * 1000);
      const today = beijing.toISOString().slice(0, 10);
      const minute = beijing.getUTCHours() * 60 + beijing.getUTCMinutes();
      const lastFullMs = space.lastFullSyncAt ? Date.parse(space.lastFullSyncAt) : NaN;
      const lastFullBeijingDate = Number.isFinite(lastFullMs)
        ? new Date(lastFullMs + 8 * 3600 * 1000).toISOString().slice(0, 10)
        : "";
      const prefs = space.cloudPreferences;
      const pendingEvents = space.learningEvents.filter(
        (event) => !event.syncedBatchId && (Boolean(space.pendingCommit) || webEventHasSyncedQuestion(space.recordIndex, event))
      ).length;
      const ready = !!meta.session && space.cloudVersion > 0 && !!space.recordIndex &&
        !space.conflicts.some(c => c.status === "open");
      const fullDue =
        ready && space.lastNightlyCheck !== today &&
        prefs.cloudSyncEnabled &&
        prefs.autoNightlySync &&
        minute >= 10 &&
        minute <= 160 &&
        lastFullBeijingDate !== today;
      const lastProgressMs = space.lastProgressSyncAt
        ? Date.parse(space.lastProgressSyncAt)
        : 0;
      const progressDue =
        ready && space.progressLimitDay !== today &&
        prefs.cloudSyncEnabled &&
        prefs.autoProgressSync &&
        prefs.questionBank &&
        pendingEvents > 0 &&
        (!lastProgressMs || now.getTime() - lastProgressMs >= 10 * 60_000);
      let fullExecuted = false;
      let progressExecuted = false;
      const skippedReasons: string[] = [];
      const messages: string[] = [];
      let retryAfterSeconds = 0;
      for (const lane of ["full_backup", "progress_events"] as const) {
        const progress = lane === "progress_events";
        if (!(progress ? progressDue : fullDue) || fullExecuted || retryAfterSeconds) continue;
        const result = await syncWeb(meta, loadSpace(spaceId), { lane }, true);
        if (!webAuthorized(meta)) return err("SESSION_EXPIRED", "云账号已切换");
        const fresh = loadSpace(spaceId);
        const exhausted = result.code === "QUOTA_EXCEEDED";
        if (!progress && (result.ok || exhausted || result.code === "VALIDATION_ERROR")) {
          fresh.lastNightlyCheck = today;
          saveSpace(spaceId, fresh);
        } else if (progress && exhausted) {
          fresh.progressLimitDay = today;
          saveSpace(spaceId, fresh);
        }
        if (result.ok && result.data && !result.data.skipped) {
          fullExecuted = !progress;
          progressExecuted = progress;
          messages.push(result.message);
        } else {
          if (!result.ok && !exhausted) retryAfterSeconds = 600;
          skippedReasons.push(result.message);
        }
      }
      return ok(
        {
          checkedAt: now.toISOString(),
          fullExecuted,
          progressExecuted,
          retryAfterSeconds,
          skippedReasons,
          messages,
        } as T,
        fullExecuted || progressExecuted ? "网页端到期同步已执行" : "当前无到期同步"
      );
    }

    case "cloud_download_official_bank": {
      const itemId = String(args?.itemId ?? input.itemId ?? "");
      const fileId = String(args?.fileId ?? input.fileId ?? "");
      return (await downloadPublicOfficialBankFromWeb(meta.runtimeConfig, {
        itemId,
        fileId,
      })) as ApiResponse<T>;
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
