import { browserAccount, signIn } from "../features/cloud/webAuth";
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
const IDB_NAME = "superwzbc_v3_web";
const IDB_STORE = "spaces";
const SRS_INTERVALS_MINUTES = [5, 30, 720, 1440, 2880, 5760, 10080, 21600, 43200];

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
      cloudPreferences: { ...createDefaultCloudSyncScope(), ...(parsed.cloudPreferences ?? {}) },
      campusReplicas: { ...emptySpace().campusReplicas, ...(parsed.campusReplicas ?? {}) },
    };
  } catch {
    return emptySpace();
  }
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

function fitWebMcpSnapshot<T extends Record<string, unknown>>(snapshot: T): T {
  const limit = 512 * 1024 - 64;
  const paths: ReadonlyArray<readonly string[]> = [
    ["study", "wrongQuestions"],
    ["tasks", "items"],
    ["exams", "items"],
    ["schedule", "courses"],
    ["study", "weakTopics"],
    ["study", "reviewPlan"],
    ["schedule", "unscheduledCourses"],
    ["countdowns", "items"],
    ["schedule", "hidden"],
  ];
  const bytes = () => new TextEncoder().encode(JSON.stringify(snapshot)).byteLength;
  let truncated = false;
  while (bytes() > limit) {
    let changed = false;
    for (const path of paths) {
      let current: unknown = snapshot;
      for (const key of path) {
        if (!current || typeof current !== "object" || Array.isArray(current)) {
          current = null;
          break;
        }
        current = (current as Record<string, unknown>)[key];
      }
      if (!Array.isArray(current) || current.length === 0) continue;
      const nextLength = current.length <= 1 ? 0 : Math.floor((current.length * 3) / 4);
      current.splice(nextLength);
      changed = true;
      truncated = true;
      if (bytes() <= limit) break;
    }
    if (!changed) break;
  }
  if (bytes() > limit) {
    for (const key of ["tasks", "schedule", "exams", "countdowns"]) {
      if (key in snapshot) {
        delete snapshot[key];
        truncated = true;
      }
      if (bytes() <= limit) break;
    }
  }
  if (truncated) (snapshot as Record<string, unknown>).truncated = true;
  return snapshot;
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

function scanWebSensitiveText(space: WebSpaceStore): SensitiveScanFinding[] {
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
  const isDue = Boolean(state.srsDueAt && state.srsDueAt <= nowIso());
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
  mode: string
): { banks: number; questions: number; events: number; courses: number } {
  const overwrite = mode === "overwrite";
  const banksRaw = Array.isArray(bundle.banks) ? bundle.banks : [];
  const questionsRaw = Array.isArray(bundle.questions) ? bundle.questions : [];
  const statesRaw = Array.isArray(bundle.questionStates) ? bundle.questionStates : [];
  const eventsRaw = Array.isArray(bundle.learningEvents) ? bundle.learningEvents : [];
  const countdownsRaw = Array.isArray(bundle.countdowns) ? bundle.countdowns : [];
  const bankIncluded =
    bundle.questionBankIncluded !== false &&
    (banksRaw.length > 0 ||
      questionsRaw.length > 0 ||
      statesRaw.length > 0 ||
      eventsRaw.length > 0 ||
      bundle.questionBankIncluded === true);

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
      if (!originalId) continue;
      let targetId = originalId;
      if (space.banks.some((bank) => bank.id === targetId)) {
        if (!overwrite) targetId = randomId("bank");
        else throw new Error(`备份题库 ID 与其他数据空间冲突：${targetId}`);
      }
      bankMap.set(originalId, targetId);
      space.banks.push({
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
      });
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
      if (!originalId || !mappedBankId) continue;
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
      if (!originalEventId) continue;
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
        eventType: String(raw.eventType ?? "answer"),
        targetEventId: rawTargetId ? (eventIdMap.get(rawTargetId) ?? rawTargetId) : null,
        sourceMode: typeof raw.sourceMode === "string" ? raw.sourceMode : null,
        rating: typeof raw.rating === "number" ? raw.rating : null,
        result: typeof raw.result === "string" ? raw.result : null,
        boolValue: typeof raw.boolValue === "boolean" ? raw.boolValue : null,
        occurredAt: String(raw.occurredAt ?? nowIso()),
        syncedBatchId: "restored",
      });
      restoredEvents += 1;
    }
  }

  let hasPinnedCountdown = space.countdowns.some((item) => item.isPinned);
  for (const rawValue of countdownsRaw) {
    const raw = rawValue as Record<string, unknown>;
    const originalId = String(raw.id ?? "");
    if (!originalId) continue;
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

function applySrsUpdate(
  state: QuestionStateView,
  isCorrect: boolean,
  rating: 1 | 2 | 3,
  wrongAutoResolveStreak: number,
  occurredAt?: string
): QuestionStateView {
  const now = occurredAt ? new Date(occurredAt) : new Date();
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
    } catch (error) {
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

async function pullProgress(meta: WebGlobalMeta, space: WebSpaceStore) {
  const progressList = await callCoreApiFromWeb<{
    headVersion?: number;
    fullRestoreRequired?: boolean;
    entries?: Array<{ version?: number; batchId?: string; fileId?: string; contentSha256?: string }>;
  }>(
    meta.runtimeConfig,
    "GET",
    `/sync/progress?schoolId=${SCHOOL_MANIFEST.schoolId}&afterVersion=${space.cloudVersion}`,
    true
  );
  if (
    progressList.ok &&
    progressList.data &&
    !progressList.data.fullRestoreRequired
  ) {
    let newestVersion = space.cloudVersion;
    for (const entry of progressList.data.entries ?? []) {
      if (!entry.fileId || entry.version !== newestVersion + 1) break;
      const download = await callCoreApiFromWeb<{ payloadGzipBase64?: string }>(
        meta.runtimeConfig,
        "GET",
        `/sync/download/${encodeURIComponent(entry.fileId)}?schoolId=${SCHOOL_MANIFEST.schoolId}`,
        true
      );
      if (!download.ok || !download.data?.payloadGzipBase64) {
        break;
      }
      const bytes = base64ToBytes(download.data.payloadGzipBase64);
      if (await sha256Hex(bytes) !== entry.contentSha256) break;
      const plain = await gunzipBytes(bytes);
      const payload = JSON.parse(new TextDecoder().decode(plain)) as {
        schoolId?: string;
        events?: Array<Record<string, unknown>>;
      };
      if (payload.schoolId !== SCHOOL_MANIFEST.schoolId || !Array.isArray(payload.events)) {
        break;
      }
      const remoteBatch = `remote:${entry.batchId ?? entry.fileId}`;
      for (const raw of payload.events ?? []) {
        const eventId = String(raw.eventId ?? "");
        const questionId = String(raw.questionId ?? "");
        const bankId = String(raw.bankId ?? "");
        if (!eventId || space.learningEvents.some((event) => event.eventId === eventId)) {
          continue;
        }
        space.learningEvents.push({
          eventId,
          deviceId: String(raw.deviceId ?? "cloud"),
          bankId,
          questionId,
          eventType: String(raw.eventType ?? "answer"),
          targetEventId: typeof raw.targetEventId === "string" ? raw.targetEventId : null,
          sourceMode: typeof raw.sourceMode === "string" ? raw.sourceMode : null,
          rating: typeof raw.rating === "number" ? raw.rating : null,
          result: typeof raw.result === "string" ? raw.result : null,
          boolValue: typeof raw.boolValue === "boolean" ? raw.boolValue : null,
          occurredAt: String(raw.occurredAt ?? nowIso()),
          syncedBatchId: remoteBatch,
        });
        const question = space.questions.find((item) => item.id === questionId);
        if (question) {
          if (raw.eventType === "answer" || raw.eventType === "attempt") {
            const bank = space.banks.find((item) => item.id === bankId);
            const result = String(raw.result ?? "");
            const correct = result === "correct" || result === "partial";
            const rating =
              typeof raw.rating === "number"
                ? (Math.max(1, Math.min(3, Math.floor(raw.rating))) as 1 | 2 | 3)
                : correct
                  ? 2
                  : 1;
            question.state = applySrsUpdate(
              question.state,
              correct,
              rating,
              bank?.wrongAutoResolveStreak ?? 2, String(raw.occurredAt ?? nowIso())
            );
          } else if (raw.eventType === "bank_progress_reset") {
            question.state = { ...defaultQuestionState(), isFavorite: question.state.isFavorite };
          } else if (raw.eventType === "revoke") {
            const events = space.learningEvents.filter(e => e.questionId === questionId);
            const revoked = new Set(events.filter(e => e.eventType === "revoke").map(e => e.targetEventId));
            const streak = space.banks.find(b => b.id === bankId)?.wrongAutoResolveStreak ?? 2;
            let state = { ...defaultQuestionState(), isFavorite: question.state.isFavorite };
            for (const event of events) {
              if (revoked.has(event.eventId)) continue;
              if (event.eventType === "answer" || event.eventType === "attempt") {
                const correct = event.result === "correct" || event.result === "partial";
                const rating = Math.min(3, Math.max(1, event.rating ?? (correct ? 2 : 1))) as 1 | 2 | 3;
                state = applySrsUpdate(state, correct, rating, streak, event.occurredAt);
              } else if (event.eventType === "wrong_dismiss") {
                state.isWrong = false;
                state.wrongReason = null;
              } else if (event.eventType === "bank_progress_reset") {
                state = { ...defaultQuestionState(), isFavorite: state.isFavorite };
              }
            }
            question.state = state;
          } else if (raw.eventType === "favorite_set") {
            question.state.isFavorite = Boolean(raw.boolValue);
          } else if (raw.eventType === "wrong_dismiss") {
            question.state.isWrong = false;
            question.state.wrongReason = null;
          }
        }
      }
      newestVersion = Math.max(newestVersion, entry.version);
    }
    space.cloudVersion = newestVersion;
  }
}

let verifiedSpace = "";
function lockWeb() {
  verifiedSpace = "";
  const meta = loadMeta();
  if (meta.session) saveMeta({ ...meta, session: null, activeOwnerSpaceId: "local" });
  window.dispatchEvent(new Event("web-lock"));
}

export async function verifyWebSession() {
  const meta = loadMeta();
  if (!meta.session) {
    verifiedSpace = "";
    return false;
  }
  const response = await callCoreApiFromWeb<{profile?:{userId:string;schoolId:string}}>(
    meta.runtimeConfig, "GET", "/sync/head?view=session&schoolId=" + SCHOOL_MANIFEST.schoolId, true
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
  userId: string;
  ownerSpaceId: string;
  items: LoginReviewItem[];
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

function webFullBackupPayload(
  meta: WebGlobalMeta,
  space: WebSpaceStore
): Record<string, unknown> {
  const prefs = space.cloudPreferences;
  const bankIncluded = prefs.questionBank;
  return {
    schemaVersion: 1,
    schoolId: meta.session?.schoolId ?? "",
    exportedAt: nowIso(),
    deviceId: meta.deviceId,
    questionBankIncluded: bankIncluded,
    banks: bankIncluded ? space.banks : [],
    questions: bankIncluded ? space.questions : [],
    bankExamLinks: [],
    learningEvents: bankIncluded
      ? space.learningEvents.map((event) => ({ ...event, syncedBatchId: null }))
      : [],
    questionStates: [],
    examSessions: bankIncluded ? Object.values(space.examSessions) : [],
    examItems: [],
    countdowns: space.countdowns,
    schedule: prefs.schedule ? space.campusReplicas.schedule : null,
    exams: prefs.exams ? space.campusReplicas.exams : null,
    tasks: prefs.tasks ? space.campusReplicas.tasks : null,
    electricitySummary: prefs.electricitySummary
      ? space.campusReplicas.electricitySummary
      : null,
    librarySeatSummary: prefs.librarySeatSummary
      ? space.campusReplicas.librarySeatSummary
      : null,
    preferences: null,
  };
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
    space.campusReplicas.librarySeatSummary !== null
  );
}

async function webUnsyncedCount(
  meta: WebGlobalMeta,
  space: WebSpaceStore
): Promise<number> {
  const pendingEvents = space.learningEvents.filter((event) => !event.syncedBatchId).length;
  if (pendingEvents > 0) return pendingEvents;
  if (!space.lastPayloadHash) return webHasAnyData(space) ? 1 : 0;
  const currentHash = await webFullBackupFingerprint(meta, space);
  return currentHash === space.lastPayloadHash ? 0 : 1;
}

async function webHash(value: unknown): Promise<string> {
  return sha256Hex(new TextEncoder().encode(JSON.stringify(value)));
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

async function buildWebReviewItems(
  guest: WebSpaceStore,
  account: WebSpaceStore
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
    const localHash = await webHash({ bank, questions });
    const remoteHash = remoteBank
      ? await webHash({ bank: remoteBank, questions: remoteQuestions })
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
      recommended: remoteBank ? "keep_both" : "keep_local",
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
      recommended: remote ? "keep_both" : "keep_local",
    });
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
  const publicCommand = ["cloud_get_status", "cloud_login", "cloud_logout", "cloud_register_with_invite", "cloud_save_runtime_config"].includes(command);
  const authorized = () => !!verifiedSpace && verifiedSpace === meta.activeOwnerSpaceId &&
    loadMeta().session?.ownerSpaceId === verifiedSpace;
  if (!publicCommand && !authorized()) return err("SESSION_EXPIRED", "请先登录云账号");
  if (authorized()) {
    await ensureSpaceLoaded(meta.activeOwnerSpaceId);
    await ensureSpaceLoaded("local");
  }
  if (!publicCommand && !authorized()) return err("SESSION_EXPIRED", "请重新登录");
  try {
    return await handleWebCommandInner<T>(command, args);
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
      if (req.bankId && !bank) return err("VALIDATION_ERROR", "原题库已删除，请刷新后重试");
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
          if (req.duplicateStrategy === "official_update") {
            Object.assign(dup, { stem: item.stem, answer: item.answer, options: item.options, explanation: item.explanation,
              chapter: item.chapter, section: item.section, updatedAt: now });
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
                space.learningEvents.push({ eventId: randomId("ev"), deviceId: meta.deviceId, bankId,
                  questionId: q.id, eventType: "wrong_dismiss", occurredAt: nowIso() });
              count++;
            }
          } else {
            const fav = q.state.isFavorite;
            q.state = { ...defaultQuestionState(), isFavorite: fav };
              space.learningEvents.push({ eventId: randomId("ev"), deviceId: meta.deviceId, bankId,
                questionId: q.id, eventType: "bank_progress_reset", occurredAt: nowIso() });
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
      space.learningEvents.push({ eventId: randomId("ev"), deviceId: meta.deviceId, bankId: q.bankId,
        questionId: q.id, eventType: "wrong_dismiss", occurredAt: nowIso() });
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
      const priorState = structuredClone(q.state);
      q.state = applySrsUpdate(q.state, isCorrect, isCorrect ? 2 : 1, bank?.wrongAutoResolveStreak ?? 2);
      const logId = Date.now();
      const slot = session.slots.find((s) => s.id === req.slotId);
      const eventId = randomId("ev");
      if (slot) {
        slot.userAnswer = req.userAnswer;
        slot.result = isCorrect ? "correct" : "wrong";
        slot.reviewLogId = logId;
        slot.revealed = true;
        slot.priorState = priorState;
        slot.appliedState = structuredClone(q.state);
        slot.learningEventId = eventId;
      }
      session.answeredCount = session.slots.filter((s) => s.result !== null).length;
      session.correctCount = session.slots.filter((s) => s.result === "correct").length;
      space.learningEvents.push({
        eventId,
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
      const priorState = structuredClone(q.state);
      q.state = applySrsUpdate(q.state, isCorrect, req.rating, bank?.wrongAutoResolveStreak ?? 2);
      const logId = Date.now();
      const slot = session.slots.find((s) => s.id === req.slotId);
      const eventId = randomId("ev");
      if (slot) {
        slot.ratedValue = req.rating;
        slot.result = isCorrect ? "correct" : "wrong";
        slot.reviewLogId = logId;
        slot.revealed = true;
        slot.priorState = priorState;
        slot.appliedState = structuredClone(q.state);
        slot.learningEventId = eventId;
      }
      space.learningEvents.push({
        eventId,
        deviceId: meta.deviceId,
        bankId: q.bankId,
        questionId: q.id,
        eventType: "answer",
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
      const priorState = structuredClone(q.state);
      q.state = applySrsUpdate(q.state, false, 1, 2);
      q.state.wrongReason = "unknown";
      const eventId = randomId("ev");
      slot.result = "unknown";
      slot.revealed = true;
      slot.priorState = priorState;
      slot.appliedState = structuredClone(q.state);
      slot.learningEventId = eventId;
      session.unknownCount += 1;
      space.learningEvents.push({
        eventId,
        deviceId: meta.deviceId,
        bankId: q.bankId,
        questionId: q.id,
        eventType: "answer",
        sourceMode: session.mode,
        rating: 1,
        result: "unknown",
        occurredAt: nowIso(),
      });
      saveSpace(spaceId, space);
      return ok({ state: refreshQuestionDue(q.state), slots: session.slots } as T, "已标记为不会");
    }

    case "qb_undo_practice_answer": {
      const session = space.practiceSessions[String(input.sessionId ?? "")];
      const slot = session?.slots.find((s) => s.id === String(input.slotId ?? ""));
      const q = slot ? space.questions.find((x) => x.id === slot.questionId) : undefined;
      if (!session || !slot || !q) return err("VALIDATION_ERROR", "槽位不存在");
      if (slot.learningEventId) {
        space.learningEvents.push({
          eventId: randomId("ev"),
          deviceId: meta.deviceId,
          bankId: q.bankId,
          questionId: q.id,
          eventType: "revoke",
          targetEventId: slot.learningEventId,
          sourceMode: session.mode,
          occurredAt: nowIso(),
        });
      }
      if (slot.priorState) q.state = structuredClone(slot.priorState);
      slot.result = null;
      slot.userAnswer = null;
      slot.ratedValue = null;
      slot.reviewLogId = null;
      slot.revealed = false;
      slot.priorState = null;
      slot.appliedState = null;
      slot.learningEventId = null;
      session.answeredCount = session.slots.filter((s) => s.result !== null).length;
      session.correctCount = session.slots.filter((s) => s.result === "correct").length;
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
        const storedQuestion = space.questions.find((candidate) => candidate.id === it.question.id);
        const eventId = `exam_${exam.summary.id}_${it.question.id}`;
        if (
          storedQuestion &&
          !space.learningEvents.some((event) => event.eventId === eventId)
        ) {
          const bank = space.banks.find((candidate) => candidate.id === storedQuestion.bankId);
          storedQuestion.state = applySrsUpdate(
            storedQuestion.state,
            correct,
            correct ? 2 : 1,
            bank?.wrongAutoResolveStreak ?? 2
          );
          it.question = toQuestionItem(storedQuestion, exam.bankName);
          space.learningEvents.push({
            eventId,
            deviceId: meta.deviceId,
            bankId: storedQuestion.bankId,
            questionId: storedQuestion.id,
            eventType: "answer",
            sourceMode: "exam",
            rating: correct ? 2 : 1,
            result: correct ? "correct" : "wrong",
            occurredAt: nowIso(),
          });
        }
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
          const storedQuestion = space.questions.find(
            (candidate) => candidate.id === it.question.id
          );
          const eventId = `exam_${exam.summary.id}_${it.question.id}`;
          if (
            storedQuestion &&
            !space.learningEvents.some((event) => event.eventId === eventId)
          ) {
            const bank = space.banks.find(
              (candidate) => candidate.id === storedQuestion.bankId
            );
            storedQuestion.state = applySrsUpdate(
              storedQuestion.state,
              it.isCorrect,
              it.isCorrect ? 2 : 1,
              bank?.wrongAutoResolveStreak ?? 2
            );
            it.question = toQuestionItem(storedQuestion, exam.bankName);
            space.learningEvents.push({
              eventId,
              deviceId: meta.deviceId,
              bankId: storedQuestion.bankId,
              questionId: storedQuestion.id,
              eventType: "answer",
              sourceMode: "exam",
              rating: it.isCorrect ? 2 : 1,
              result: it.isCorrect ? "correct" : "wrong",
              occurredAt: nowIso(),
            });
          }
        }
      }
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
        pendingOutboxCount: space.learningEvents.filter((event) => !event.syncedBatchId).length,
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
          (localSpace.banks.some((b) => !b.deletedAt) || localSpace.countdowns.length > 0),
        localCloudVersion: space.cloudVersion,
        remoteCloudVersion: null,
        quota: null,
        backups: [],
        announcements: [],
        officialBanks: [],
        pendingOutboxCount: space.learningEvents.filter((event) => !event.syncedBatchId).length,
        openConflictCount: space.conflicts.filter((c) => c.status === "open").length,
      };
      if (args?.refreshRemote && configured && meta.session) {
        const headRes = await callCoreApiFromWeb<{
          profile?: { userId: string; schoolId: string };
          head?: { headVersion?: number; backupRefs?: CloudStatusOverview["backups"] } | null;
          quota?: CloudStatusOverview["quota"];
          announcements?: CloudStatusOverview["announcements"];
          officialBanks?: CloudStatusOverview["officialBanks"];
        }>(cfg, "GET", `/sync/head?schoolId=${SCHOOL_MANIFEST.schoolId}`, true);
        if (!headRes.ok) return err(headRes.code, headRes.message);
        if (headRes.ok && headRes.data) {
          if (headRes.data.profile?.userId !== meta.session.userId || headRes.data.profile?.schoolId !== meta.session.schoolId) {
            lockWeb();
            return err("SESSION_EXPIRED", "账号已切换，请重新登录");
          }
          overview.remoteCloudVersion = headRes.data.head?.headVersion ?? 0;
          overview.backups = headRes.data.head?.backupRefs ?? [];
          overview.quota = headRes.data.quota ?? null;
          overview.announcements = headRes.data.announcements ?? [];
          overview.officialBanks = headRes.data.officialBanks ?? [];
        }
      }
      return ok(overview as T, "已加载云服务状态");
    }

    case "cloud_scan_sensitive_text":
      return ok(scanWebSensitiveText(space) as T, "已完成网页端敏感文本检测");

    case "cloud_save_runtime_config": {
      const nextCfg = (args?.config ?? input) as CloudRuntimeConfig;
      meta.runtimeConfig = { ...defaultRuntimeConfig(), ...nextCfg };
      saveMeta(meta);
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
      const items = await buildWebReviewItems(guest, account);
      const now = Date.now();
      for (const [key, value] of webReviewPreviews) {
        if (value.expiresAt <= now) webReviewPreviews.delete(key);
      }
      const token = randomId("review");
      webReviewPreviews.set(token, {
        token,
        userId: meta.session.userId,
        ownerSpaceId: spaceId,
        items,
        fingerprint: await webReviewFingerprint(account, guest),
        expiresAt: now + 600_000,
      });
      const preview: LoginReviewPreview = {
        token,
        userId: meta.session.userId,
        ownerSpaceId: spaceId,
        remoteHeadVersion: account.cloudVersion,
        remoteFileId: null,
        generatedAt: nowIso(),
        localSummary: webSpaceSummary(account),
        guestSummary: webSpaceSummary(guest),
        items,
      };
      return ok(preview as T, "已生成登录数据核对预览");
    }

    case "cloud_apply_login_review": {
      const req = input as unknown as CloudLoginReviewApplyInput;
      const prepared = webReviewPreviews.get(req.token);
      if (!prepared) {
        return err("VALIDATION_ERROR", "登录核对已过期，请重新核对");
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
      for (const decision of req.decisions) {
        const item = prepared.items.find((entry) => entry.itemId === decision.itemId);
        if (!item) continue;
        if (decision.resolution !== "keep_local" && decision.resolution !== "keep_both") {
          continue;
        }
        if (item.category === "bank") {
          const bank = guest.banks.find((entry) => entry.id === item.entityId);
          if (!bank) continue;
          const questions = guest.questions.filter((entry) => entry.bankId === bank.id);
          const conflict = account.banks.some((entry) => entry.id === bank.id);
          const bankId = conflict ? randomId("bank") : bank.id;
          account.banks.push({
            ...bank,
            id: bankId,
            name: conflict ? `${bank.name}（副本）` : bank.name,
          });
          for (const question of questions) {
            const questionConflict = account.questions.some((entry) => entry.id === question.id);
            account.questions.push({
              ...question,
              id: questionConflict ? randomId("q") : question.id,
              bankId,
            });
          }
          guest.banks = guest.banks.filter((entry) => entry.id !== bank.id);
          guest.questions = guest.questions.filter((entry) => entry.bankId !== bank.id);
        } else if (item.category === "countdown") {
          const countdown = guest.countdowns.find((entry) => entry.id === item.entityId);
          if (!countdown) continue;
          const conflict = account.countdowns.some((entry) => entry.id === countdown.id);
          account.countdowns.push({
            ...countdown,
            id: conflict ? randomId("countdown") : countdown.id,
            title: conflict ? `${countdown.title}（副本）` : countdown.title,
          });
          guest.countdowns = guest.countdowns.filter((entry) => entry.id !== countdown.id);
        }
      }
      saveSpace("local", guest);
      saveSpace(spaceId, account);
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
      const headRes = await callCoreApiFromWeb<{
        head?: {
          headVersion?: number;
          latestFullFileId?: string | null;
          backupRefs?: Array<{ version?: number; fileId?: string }>;
        } | null;
        profile?: {
          userId: string;
          email: string;
          displayName?: string;
          schoolId: string;
          isAdmin?: boolean;
        };
      }>(cfg, "GET", `/sync/head?schoolId=${SCHOOL_MANIFEST.schoolId}`, true);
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
      const targetSpace = loadSpace(nextSpaceId);
      const hasLocalPersonalData =
        targetSpace.banks.length > 0 ||
        targetSpace.questions.length > 0 ||
        targetSpace.learningEvents.length > 0 ||
        targetSpace.countdowns.length > 0;
      const hasLocalCampusData =
        targetSpace.campusReplicas.schedule !== null ||
        targetSpace.campusReplicas.exams !== null ||
        targetSpace.campusReplicas.tasks !== null ||
        targetSpace.campusReplicas.electricitySummary !== null ||
        targetSpace.campusReplicas.librarySeatSummary !== null;
      const remoteHead = headRes.data.head;
      const remoteHeadVersion = remoteHead?.headVersion ?? 0;
      const latestFullFileId =
        remoteHead?.latestFullFileId ?? remoteHead?.backupRefs?.[0]?.fileId ?? null;
      if (
        targetSpace.cloudVersion === 0 &&
        !hasLocalPersonalData &&
        !hasLocalCampusData &&
        remoteHeadVersion > 0 &&
        latestFullFileId
      ) {
        const download = await callCoreApiFromWeb<{
          payloadGzipBase64?: string;
          contentSha256?: string;
        }>(
          cfg,
          "GET",
          `/sync/download/${encodeURIComponent(latestFullFileId)}?schoolId=${SCHOOL_MANIFEST.schoolId}`,
          true
        );
        if (download.ok && download.data?.payloadGzipBase64) {
          try {
            const gz = base64ToBytes(download.data.payloadGzipBase64);
            const actualSha = await sha256Hex(gz);
            if (
              download.data.contentSha256 &&
              download.data.contentSha256 !== actualSha
            ) {
              throw new Error("云端备份 SHA-256 校验失败");
            }
            const plain = await gunzipBytes(gz);
            const bundle = JSON.parse(
              new TextDecoder().decode(plain)
            ) as Record<string, unknown>;
            if (String(bundle.schoolId ?? "") !== SCHOOL_MANIFEST.schoolId) {
              throw new Error("云端备份归属学校与当前应用不一致");
            }
            restoreWebBundle(targetSpace, bundle, "overwrite");
            targetSpace.cloudVersion = remoteHead?.backupRefs?.find(ref => ref.fileId === latestFullFileId)?.version ?? 0;
            if (targetSpace.cloudVersion < remoteHeadVersion) await pullProgress(meta, targetSpace);
            targetSpace.lastFullSyncAt = nowIso();
            targetSpace.lastPayloadHash = await webFullBackupFingerprint(meta, targetSpace);
            appendLog(
              targetSpace,
              "cloud_sync",
              "full_backup",
              "ok",
              `新设备已自动下载云端备份（v${targetSpace.cloudVersion}）`
            );
            saveSpace(nextSpaceId, targetSpace);
          } catch (error) {
            appendLog(
              targetSpace,
              "cloud_sync",
              "full_backup",
              "error",
              `新设备自动恢复云端备份失败：${
                error instanceof Error ? error.message : String(error)
              }`
            );
            const unchanged = loadSpace(nextSpaceId);
            unchanged.logs = targetSpace.logs;
            saveSpace(nextSpaceId, unchanged);
          }
        } else {
          appendLog(
            targetSpace,
            "cloud_sync",
            "full_backup",
            "error",
            `新设备下载云端备份失败：${download.message}`
          );
          saveSpace(nextSpaceId, targetSpace);
        }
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
      const unsyncedCount = await webUnsyncedCount(meta, account);
      if (choice === "follow_account" && unsyncedCount > 0) {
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

    case "cloud_sync_now": {
      const req = input as unknown as CloudSyncNowInput;
      if (!meta.session) return err("UNAUTHENTICATED", "请先登录云账号");
      const lane = req.lane === "progress_events" ? "progress_events" : "full_backup";
      const prefs = space.cloudPreferences;
      if (!prefs.cloudSyncEnabled) {
        return err("VALIDATION_ERROR", "请先开启云端同步总开关");
      }
      if (lane === "progress_events" && !prefs.questionBank) {
        return err("VALIDATION_ERROR", "已关闭题库与学习进度同步，不能上传学习事件");
      }
      const remoteHeadRes = await callCoreApiFromWeb<{
        head?: {
          headVersion?: number;
          latestFullFileId?: string | null;
          backupRefs?: Array<{ version?: number; fileId?: string }>;
        } | null;
        quota?: { maxChunkBytes?: number };
      }>(
        meta.runtimeConfig,
        "GET",
        `/sync/head?view=sync&schoolId=${SCHOOL_MANIFEST.schoolId}`,
        true
      );
      if (!remoteHeadRes.ok) return remoteHeadRes as ApiResponse<T>;
      const remoteHeadVersion = remoteHeadRes.data?.head?.headVersion ?? 0;
      const remoteManifestFileId =
        remoteHeadRes.data?.head?.latestFullFileId ??
        remoteHeadRes.data?.head?.backupRefs?.[0]?.fileId ??
        null;
      if (remoteHeadVersion > space.cloudVersion && prefs.questionBank) {
        const before = JSON.stringify(space);
        await pullProgress(meta, space);
        if (JSON.stringify(loadSpace(spaceId)) !== before) return err("VERSION_CONFLICT", "同步期间本机内容有变化，请重试");
        saveSpace(spaceId, space);
      }
      if (remoteHeadVersion !== space.cloudVersion) {
        const existing = space.conflicts.find(
          (item) =>
            item.status === "open" &&
            item.fieldName === "head_version" &&
            item.remoteJson?.includes(`"serverVersion":${remoteHeadVersion}`)
        );
        if (!existing) {
          space.conflicts.unshift({
            conflictId: `web_conf_${remoteHeadVersion}_${Date.now()}`,
            entityType: "cloud_snapshot",
            entityId: lane,
            fieldName: "head_version",
            baseJson: JSON.stringify({ baseVersion: space.cloudVersion }),
            localJson: JSON.stringify({ localVersion: space.cloudVersion }),
            remoteJson: JSON.stringify({
              serverVersion: remoteHeadVersion,
              manifestFileId: remoteManifestFileId,
            }),
            status: "open",
            createdAt: nowIso(),
          });
        }
        appendLog(
          space,
          "cloud_sync",
          lane,
          "error",
          `版本冲突：本地 v${space.cloudVersion}，云端 v${remoteHeadVersion}`
        );
        saveSpace(spaceId, space);
        return err("VERSION_CONFLICT", "云端已有更新版本，请先处理同步冲突");
      }
      const bankIncluded = prefs.questionBank;
      if (lane === "full_backup" && !req.ignoreSensitiveWarnings) {
        const warnings = scanWebSensitiveText(space);
        if (warnings.length > 0) {
          const result: CloudSyncResult = {
            lane,
            skipped: true,
            headVersion: space.cloudVersion,
            contentSha256: "",
            byteLength: 0,
            sensitiveWarnings: warnings,
            syncedAt: nowIso(),
          };
          return {
            ok: false,
            code: "VALIDATION_ERROR",
            message: `检测到 ${warnings.length} 处可能包含个人隐私信息的自由文本，请确认后再上传`,
            data: result as T,
          };
        }
      }
      const unsyncedEvents = space.learningEvents.filter((e) => !e.syncedBatchId).slice(0, 500);
      if (lane === "progress_events" && unsyncedEvents.length === 0) {
        return ok(
          {
            lane,
            skipped: true,
            headVersion: space.cloudVersion,
            contentSha256: "",
            byteLength: 0,
            sensitiveWarnings: [],
            syncedAt: nowIso(),
          } as T,
          "暂无待同步的学习事件，已跳过上传"
        );
      }
      const packagedEventIds = new Set(
        lane === "progress_events"
          ? unsyncedEvents.map((e) => e.eventId)
          : bankIncluded
            ? space.learningEvents.map((e) => e.eventId)
            : []
      );
      const payloadObj =
        lane === "progress_events"
          ? {
              kind: "progress_events",
              schemaVersion: 1,
              schoolId: meta.session.schoolId,
              deviceId: meta.deviceId,
              events: unsyncedEvents,
            }
          : webFullBackupPayload(meta, space);

      const rawBytes = new TextEncoder().encode(JSON.stringify(payloadObj));
      const gz = await gzipBytes(rawBytes);
      const sha = await sha256Hex(gz);
      const stablePayload = { ...(payloadObj as Record<string, unknown>) };
      delete stablePayload.exportedAt;
      const contentFingerprint = await sha256Hex(
        new TextEncoder().encode(JSON.stringify(stablePayload))
      );
      if (
        lane === "full_backup" &&
        space.lastPayloadHash === contentFingerprint &&
        space.cloudVersion === remoteHeadVersion
      ) {
        return ok(
          {
            lane,
            skipped: true,
            headVersion: space.cloudVersion,
            contentSha256: contentFingerprint,
            byteLength: 0,
            sensitiveWarnings: [],
            syncedAt: nowIso(),
          } as T,
          "数据与上次同步完全一致，已跳过上传"
        );
      }
      const batchId = `web_${lane}_${space.cloudVersion}_${sha.slice(0, 12)}`;
      const mcpSnapshot = lane === "full_backup" ? fitWebMcpSnapshot({
        generatedAt: nowIso(),
        study: {
          reviewPlan: bankIncluded
            ? space.banks
                .filter((bank) => !bank.deletedAt)
                .map((bank) => ({
                  bankId: bank.id,
                  bankName: bank.name,
                  targetExamDate: bank.targetExamDate,
                  totalQuestions: space.questions.filter(
                    (question) => question.bankId === bank.id && !question.deletedAt
                  ).length,
                  dueCount: space.questions.filter(
                    (question) =>
                      question.bankId === bank.id &&
                      !question.deletedAt &&
                      question.state.isWrong
                  ).length,
                  wrongCount: space.questions.filter(
                    (question) =>
                      question.bankId === bank.id &&
                      !question.deletedAt &&
                      question.state.isWrong
                  ).length,
                }))
            : [],
          weakTopics: [],
          wrongQuestions: bankIncluded
            ? space.questions
                .filter((question) => !question.deletedAt && question.state.isWrong)
                .slice(0, 50)
                .map((question) => ({
                  questionId: question.id,
                  bankId: question.bankId,
                  bankName: space.banks.find((bank) => bank.id === question.bankId)?.name ?? "",
                  chapter: question.chapter,
                  typeLabel: question.typeLabel,
                  stem: question.stem,
                  explanation: question.explanation,
                  userNote: question.userNote,
                  wrongCount: question.state.wrongCount,
                }))
            : [],
        },
        ...(prefs.schedule && space.campusReplicas.schedule
          ? { schedule: space.campusReplicas.schedule }
          : {}),
        ...(prefs.exams && space.campusReplicas.exams
          ? { exams: space.campusReplicas.exams }
          : {}),
        ...(prefs.tasks && space.campusReplicas.tasks
          ? { tasks: space.campusReplicas.tasks }
          : {}),
        countdowns: { items: space.countdowns },
      }) : undefined;

      const commitRes = await callCoreApiFromWeb<{
        headVersion: number;
        skipped?: boolean;
        serverVersion?: number;
        manifestFileId?: string | null;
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
        mcpSnapshot,
      });

      Object.assign(space, loadSpace(spaceId));
      if (!commitRes.ok) {
        if (commitRes.code === "VERSION_CONFLICT") {
          space.conflicts.unshift({
            conflictId: `web_conf_${commitRes.data?.serverVersion ?? remoteHeadVersion}_${Date.now()}`,
            entityType: "cloud_snapshot",
            entityId: lane,
            fieldName: "head_version",
            baseJson: JSON.stringify({ baseVersion: space.cloudVersion }),
            localJson: JSON.stringify({ localVersion: space.cloudVersion }),
            remoteJson: JSON.stringify({
              serverVersion: commitRes.data?.serverVersion ?? remoteHeadVersion,
              manifestFileId: commitRes.data?.manifestFileId ?? null,
            }),
            status: "open",
            createdAt: nowIso(),
          });
        }
        appendLog(space, "cloud_sync", lane, "error", commitRes.message);
        saveSpace(spaceId, space);
        return commitRes as ApiResponse<T>;
      }
      const nextVer = commitRes.data?.headVersion ?? space.cloudVersion + 1;
      space.cloudVersion = nextVer;
      for (const ev of space.learningEvents) {
        if (!ev.syncedBatchId && packagedEventIds.has(ev.eventId)) {
          ev.syncedBatchId = batchId;
        }
      }
      if (lane === "full_backup") {
        space.lastFullSyncAt = nowIso();
        space.lastPayloadHash = contentFingerprint;
      } else {
        space.lastProgressSyncAt = nowIso();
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

    case "cloud_preview_restore":
    case "cloud_execute_restore": {
      const before = JSON.stringify(space);
      const fileId = String(args?.fileId ?? input.fileId ?? "");
      const dl = await callCoreApiFromWeb<{ payloadGzipBase64: string; contentSha256?: string }>(
        meta.runtimeConfig,
        "GET",
        `/sync/download/${encodeURIComponent(fileId)}?schoolId=${SCHOOL_MANIFEST.schoolId}`,
        true
      );
      if (!dl.ok || !dl.data?.payloadGzipBase64) return err(dl.code, dl.message);
      const gz = base64ToBytes(dl.data.payloadGzipBase64);
      const actualSha = await sha256Hex(gz);
      if (dl.data.contentSha256 && dl.data.contentSha256 !== actualSha) {
        return err("BACKUP_INVALID", "云端备份内容 SHA-256 校验失败");
      }
      const plain = await gunzipBytes(gz);
      const bundle = JSON.parse(new TextDecoder().decode(plain)) as Record<string, unknown>;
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
      const mode = String(input.mode ?? "copy");
      if (mode !== "overwrite" && mode !== "copy") {
        return err("VALIDATION_ERROR", "未知的备份恢复模式");
      }
      if (mode === "overwrite" && input.confirmedOverwrite !== true) {
        return err("VALIDATION_ERROR", "覆盖恢复需要用户二次确认");
      }
      let restored: { banks: number; questions: number; events: number; courses: number };
      try {
        restored = restoreWebBundle(space, bundle, mode);
      } catch (error) {
        return err(
          "BACKUP_INVALID",
          `备份结构无效：${error instanceof Error ? error.message : String(error)}`
        );
      }
      const headAfterRestore = await callCoreApiFromWeb<{
        head?: {
          headVersion?: number;
          backupRefs?: Array<{ version?: number; fileId?: string }>;
        } | null;
      }>(
        meta.runtimeConfig,
        "GET",
        `/sync/head?schoolId=${SCHOOL_MANIFEST.schoolId}`,
        true
      );
      if (!headAfterRestore.ok) return err(headAfterRestore.code, headAfterRestore.message);
      if (verifiedSpace !== spaceId || JSON.stringify(loadSpace(spaceId)) !== before) {
        return err("VERSION_CONFLICT", "恢复期间本地数据已变化，请重新预览");
      }
      if (mode === "overwrite") {
        const matched = headAfterRestore.data?.head?.backupRefs?.find(b => b.fileId === fileId);
        if (!matched?.version) return err("BACKUP_INVALID", "该恢复点已失效，请刷新");
        space.cloudVersion = matched.version;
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
      appendLog(
        space,
        "backup_restore",
        mode,
        "ok",
        `网页端恢复完成（${restored.banks} 个题库、${restored.questions} 道题、${restored.events} 条学习事件）`
      );
      space.lastPayloadHash = null;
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

    case "cloud_resolve_conflict": {
      const cid = String(input.conflictId ?? "");
      const target = space.conflicts.find((c) => c.conflictId === cid);
      if (!target) return err("VALIDATION_ERROR", "未找到对应同步冲突");
      const resolution = String(input.resolution ?? "");
      if (!["keep_local", "keep_remote", "keep_both"].includes(resolution)) {
        return err("VALIDATION_ERROR", "无效的冲突解决策略");
      }
      const remote = parseBackupJson<{
        serverVersion?: number;
        manifestFileId?: string | null;
      }>(target.remoteJson);
      if (resolution === "keep_remote" || resolution === "keep_both") {
        let manifestFileId = remote?.manifestFileId ?? null;
        if (!manifestFileId) {
          const headRes = await callCoreApiFromWeb<{
            head?: {
              latestFullFileId?: string | null;
              backupRefs?: Array<{ fileId?: string }>;
            } | null;
          }>(
            meta.runtimeConfig,
            "GET",
            `/sync/head?schoolId=${SCHOOL_MANIFEST.schoolId}`,
            true
          );
          manifestFileId =
            headRes.data?.head?.latestFullFileId ??
            headRes.data?.head?.backupRefs?.[0]?.fileId ??
            null;
        }
        if (!manifestFileId) {
          return err("BACKUP_INVALID", "云端暂无可恢复的完整备份，请先刷新状态或选择保留本机数据");
        }
        const restored = await handleWebCommand<ExecuteRestoreResult>(
          "cloud_execute_restore",
          {
            input: {
              fileId: manifestFileId,
              mode: resolution === "keep_remote" ? "overwrite" : "copy",
              confirmedOverwrite: resolution === "keep_remote",
            },
          }
        );
        if (!restored?.ok) return restored as ApiResponse<T>;
        const freshSpace = loadSpace(spaceId);
        const freshTarget = freshSpace.conflicts.find((item) => item.conflictId === cid);
        if (freshTarget) {
          freshTarget.status = "resolved";
          freshSpace.conflicts = freshSpace.conflicts.filter(
            (item) => item.conflictId !== cid
          );
        }
        if (typeof remote?.serverVersion === "number") {
          freshSpace.cloudVersion = remote.serverVersion;
        }
        freshSpace.lastPayloadHash = null;
        saveSpace(spaceId, freshSpace);
        return ok(
          freshSpace.conflicts.filter((item) => item.status === "open") as T,
          "冲突已按云端备份解决"
        );
      }
      target.status = "resolved";
      space.conflicts = space.conflicts.filter((item) => item.conflictId !== cid);
      if (typeof remote?.serverVersion === "number") {
        space.cloudVersion = remote.serverVersion;
      }
      space.lastPayloadHash = null;
      saveSpace(spaceId, space);
      return ok(
        space.conflicts.filter((c) => c.status === "open") as T,
        "已保留本机数据，下次同步将提交为云端新版本"
      );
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
      appendLog(space, "cloud_sync", category, "ok", "已关闭网页端该类别云端同步");
      space.lastPayloadHash = null;
      saveSpace(spaceId, space);
      if (meta.session) {
        const synced = await handleWebCommand<CloudSyncResult>("cloud_sync_now", {
          input: { lane: "full_backup", ignoreSensitiveWarnings: false },
        });
        if (!synced?.ok) {
          return (synced ?? err("INTERNAL_ERROR", "洁净快照提交失败")) as ApiResponse<T>;
        }
          if (synced.data?.skipped) return err("VALIDATION_ERROR", "已停止同步，云端清理待重试");
          const fresh = loadSpace(spaceId);
          const key = category === "electricity_summary" ? "electricitySummary" :
            category === "library_seat_summary" ? "librarySeatSummary" : category;
          if (key === "schedule" || key === "exams" || key === "tasks" || key === "electricitySummary" || key === "librarySeatSummary") {
            fresh.campusReplicas[key] = null;
            saveSpace(spaceId, fresh);
          }
        return ok(
          synced.data as T,
          "已关闭该类别，并推送不含该类别的云端洁净快照"
        );
      }
      const result: CloudSyncResult = {
        lane: "full_backup",
        skipped: true,
        headVersion: space.cloudVersion,
        contentSha256: "",
        byteLength: 0,
        sensitiveWarnings: [],
        syncedAt: nowIso(),
      };
      return ok(result as T, "已关闭该类别并清除网页端副本");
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
      const pendingEvents = space.learningEvents.filter((event) => !event.syncedBatchId).length;
      const fullDue =
        Boolean(meta.session) &&
        prefs.cloudSyncEnabled &&
        prefs.autoNightlySync &&
        minute >= 10 &&
        minute <= 160 &&
        lastFullBeijingDate !== today;
      const lastProgressMs = space.lastProgressSyncAt
        ? Date.parse(space.lastProgressSyncAt)
        : 0;
      const progressDue =
        Boolean(meta.session) &&
        prefs.cloudSyncEnabled &&
        prefs.autoProgressSync &&
        prefs.questionBank &&
        pendingEvents > 0 &&
        (!lastProgressMs || now.getTime() - lastProgressMs >= 10 * 60_000);
      let fullExecuted = false;
      let progressExecuted = false;
      const skippedReasons: string[] = [];
      const messages: string[] = [];
      if (fullDue) {
        const result = await handleWebCommand<CloudSyncResult>("cloud_sync_now", {
          input: { lane: "full_backup" },
        });
        if (result?.ok && result.data && !result.data.skipped) {
          fullExecuted = true;
          messages.push(result.message);
        } else if (result) {
          skippedReasons.push(result.message);
        }
      }
      if (!fullExecuted && progressDue) {
        const result = await handleWebCommand<CloudSyncResult>("cloud_sync_now", {
          input: { lane: "progress_events" },
        });
        if (result?.ok && result.data && !result.data.skipped) {
          progressExecuted = true;
          messages.push(result.message);
        } else if (result) {
          skippedReasons.push(result.message);
        }
      }
      return ok(
        {
          checkedAt: now.toISOString(),
          fullExecuted,
          progressExecuted,
          skippedReasons,
          messages,
        } as T,
        fullExecuted || progressExecuted ? "网页端到期同步已执行" : "当前无到期同步"
      );
    }

    case "cloud_download_official_bank": {
      const itemId = String(args?.itemId ?? input.itemId ?? "");
      const fileId = String(args?.fileId ?? input.fileId ?? "");
      const schoolHash = await sha256Hex(new TextEncoder().encode(SCHOOL_MANIFEST.schoolId));
      if (!fileId.startsWith("official_" + schoolHash.slice(0, 8) + "_")) {
        return err("SCHOOL_MISMATCH", "官方题库文件归属与当前学校不匹配");
      }
      const download = await callCoreApiFromWeb<{
        payloadGzipBase64: string;
        contentSha256?: string;
      }>(
        meta.runtimeConfig,
        "GET",
        `/sync/download/${encodeURIComponent(fileId)}?schoolId=${SCHOOL_MANIFEST.schoolId}`,
        true
      );
      if (!download.ok || !download.data?.payloadGzipBase64) {
        return download as ApiResponse<T>;
      }
      const bytes = base64ToBytes(download.data.payloadGzipBase64);
      const actualSha = await sha256Hex(bytes);
      if (download.data.contentSha256 && download.data.contentSha256 !== actualSha) {
        return err("BACKUP_INVALID", "官方题库内容 SHA-256 校验失败");
      }
      const plain = await gunzipBytes(bytes);
      if (plain.byteLength > 4 * 1024 * 1024) {
        return err("BACKUP_INVALID", "官方题库内容超过 4 MB 安全上限");
      }
      return ok(
        {
          itemId,
          contentSha256: download.data.contentSha256 ?? actualSha,
          content: new TextDecoder().decode(plain),
        } as T,
        "官方题库已下载"
      );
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
