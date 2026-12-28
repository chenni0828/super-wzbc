import type {
  BankDailyStudyPlan, BankMemoryAnalytics, QuestionBankSummary, QuestionStateView,
  PracticeSessionDetail, PracticeSessionSlot, PracticeSlotResult, UserAnswer,
} from "./types";

export interface StoredLearningEvent {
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

type Bank = Pick<QuestionBankSummary, "id" | "name" | "targetExamDate" | "wrongAutoResolveStreak"
  | "dailyNewLimit" | "dailyPlanMode" | "examFinishBufferDays"> & { deletedAt: string | null };
interface Question {
  id: string;
  bankId: string;
  gradingRevision?: number;
  questionType?: string;
  stem?: string;
  options?: unknown;
  answer?: unknown;
  state: QuestionStateView;
  deletedAt: string | null;
}
interface Space {
  banks: Bank[];
  questions: Question[];
  learningEvents: StoredLearningEvent[];
  practiceSessions: Record<string, PracticeSessionDetail>;
  studyScheduleVersion?: number;
}

export interface WebBankPlan {
  plan: BankDailyStudyPlan;
  daysUntilExam: number | null;
  answeredToday: number;
}

interface StudyExports extends WebAssembly.Exports {
  memory: WebAssembly.Memory;
  qb_prepare(length: number): number;
  qb_run(): number;
  qb_output(): number;
}

let engine: StudyExports | undefined;
let initializing: Promise<void> | undefined;

export async function ensureWebStudy(): Promise<void> {
  if (engine) return;
  initializing ??= (async () => {
    const { default: url } = await import("virtual:qb-study");
    if (!url) throw new Error("当前构建未包含网页题库核心");
    let bytes: ArrayBuffer;
    if (url.startsWith("data:")) {
      const binary = atob(url.slice(url.indexOf(",") + 1));
      bytes = Uint8Array.from(binary, c => c.charCodeAt(0)).buffer;
    } else {
      const response = await fetch(url);
      if (!response.ok) throw new Error("加载网页题库核心失败，请刷新后重试");
      bytes = await response.arrayBuffer();
    }
    const { instance } = await WebAssembly.instantiate(bytes, {});
    engine = instance.exports as StudyExports;
  })().finally(() => { initializing = undefined; });
  await initializing;
}

function run<T>(space: Space, op: string, now: string, options: {
  bankId?: string | null;
  submissions?: WebSubmission[];
} = {}): T {
  if (!engine) throw new Error("题库计算核心尚未就绪，已停止修改学习记录");
  const banks = space.banks.filter(b => !b.deletedAt).map(b => ({
    bankId: b.id, bankName: b.name, targetExamDate: b.targetExamDate,
    wrongAutoResolveStreak: b.wrongAutoResolveStreak ?? 2, dailyNewLimit: b.dailyNewLimit ?? 20,
    dailyPlanMode: b.dailyPlanMode ?? "auto", examFinishBufferDays: b.examFinishBufferDays ?? 1,
  }));
  const activeBanks = new Set(banks.map(b => b.bankId));
  const active = space.questions.filter(q => !q.deletedAt && activeBanks.has(q.bankId));
  const byQuestion = new Map(active.map(q => [q.id, q.bankId]));
  const questions = options.submissions ? options.submissions.map(s => s.question) :
    op === "migrate" ? active.filter(q => q.state.attemptsCount === 1) :
    op === "replay" ? active.filter(q => q.state.attemptsCount || q.state.isFavorite || q.state.isWrong) : active;
  const events = space.learningEvents.filter(e => activeBanks.has(e.bankId) &&
    (e.eventType === "bank_progress_reset" || e.eventType === "revoke" || byQuestion.get(e.questionId) === e.bankId))
    .map(e => ({
      eventId: e.eventId, deviceId: e.deviceId ?? "local", bankId: e.bankId, questionId: e.questionId,
      eventType: ["answer", "memory_rate"].includes(e.eventType) ? "attempt" : e.eventType,
      targetEventId: e.targetEventId, sourceMode: e.sourceMode, rating: e.rating,
      result: e.result, isInSessionRetry: false, favoriteValue: e.boolValue,
      resetScope: e.boolValue ? "wrong_only" : "all", clientTs: e.occurredAt,
    }));
  const input = new TextEncoder().encode(JSON.stringify({
    op, now, bankId: options.bankId, eventIds: options.submissions?.map(s => s.event.eventId), banks, events,
    questions: questions.map(({ id, bankId, state }) => ({ id, bankId, state })),
  }));
  const addr = engine.qb_prepare(input.length);
  new Uint8Array(engine.memory.buffer, addr, input.length).set(input);
  const size = engine.qb_run();
  const output = new Uint8Array(engine.memory.buffer, engine.qb_output(), size);
  const result = JSON.parse(new TextDecoder().decode(output)) as { Ok: T } | { Err: string };
  if ("Err" in result) throw new Error(result.Err);
  return result.Ok;
}

export function studyDay(iso: string, days = 0): string {
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? new Date(ms + 28_800_000 + days * 86_400_000).toISOString().slice(0, 10) : "";
}

export function webPlans(space: Space, now: string): Record<string, WebBankPlan> {
  return run(space, "plans", now);
}

export function webAnalytics(space: Space, bankId: string | null, now: string): BankMemoryAnalytics {
  return run(space, "analytics", now, { bankId });
}

interface WebSubmission {
  question: Question;
  event: StoredLearningEvent & { result: PracticeSlotResult };
}

function recordWebAnswers(space: Space, submissions: WebSubmission[]): void {
  if (!submissions.length) return;
  for (const { event } of submissions) space.learningEvents.push(event);
  const states = run<Record<string, QuestionStateView>>(
    space, "apply", submissions[0].event.occurredAt, { submissions },
  );
  for (const { question } of submissions) question.state = states[question.id];
}

export function recordWebExam(
  space: Space,
  deviceId: string,
  examId: string,
  items: Array<{
    gradingRevision?: number;
    question: {
      id: string;
      questionType?: string;
      stem?: string;
      options?: unknown;
      answer?: unknown;
      state: QuestionStateView;
    };
    isCorrect: boolean | null;
  }>,
): void {
  const stored = new Map(space.questions.filter(q => !q.deletedAt).map(q => [q.id, q]));
  const existing = new Set(space.learningEvents.map(e => e.eventId));
  const occurredAt = new Date().toISOString();
  const submissions: WebSubmission[] = [];
  for (const item of items) {
    const question = stored.get(item.question.id);
    const eventId = "exam_" + examId + "_" + item.question.id;
    if (!question || item.isCorrect === null || existing.has(eventId)) continue;
    // 对齐原生 exam.rs：仅当试卷快照的判分版本与当前题目一致时，才写入学习事件与 SRS 状态
    const currentRev = question.gradingRevision ?? 1;
    if (item.gradingRevision != null) {
      if (item.gradingRevision !== currentRev) continue;
    } else if (
      (item.question.questionType != null &&
        question.questionType != null &&
        item.question.questionType !== question.questionType) ||
      (item.question.stem != null &&
        question.stem != null &&
        item.question.stem !== question.stem) ||
      (item.question.options !== undefined &&
        question.options !== undefined &&
        JSON.stringify(item.question.options) !== JSON.stringify(question.options)) ||
      (item.question.answer !== undefined &&
        question.answer !== undefined &&
        JSON.stringify(item.question.answer) !== JSON.stringify(question.answer))
    ) {
      continue;
    }
    existing.add(eventId);
    submissions.push({ question, event: {
      eventId, deviceId, bankId: question.bankId, questionId: question.id,
      eventType: "answer", sourceMode: "exam", rating: item.isCorrect ? 3 : 1,
      result: item.isCorrect ? "correct" : "wrong", occurredAt,
    } });
  }
  recordWebAnswers(space, submissions);
  for (const item of items) {
    const q = stored.get(item.question.id);
    if (q) item.question.state = structuredClone(q.state);
  }
}

function recomputeSession(session: PracticeSessionDetail, question: Question) {
  session.answeredCount = session.slots.filter(s => s.result !== null).length;
  session.correctCount = session.slots.filter(s => s.result === "correct").length;
  session.unknownCount = session.slots.filter(s => s.result === "unknown").length;
  const saved = session.questions.find(q => q.id === question.id);
  if (saved) saved.state = structuredClone(question.state);
}

function sameReview(state: QuestionStateView, saved?: QuestionStateView | null): boolean {
  if (!saved) return false;
  return state.attemptsCount === saved.attemptsCount && state.correctCount === saved.correctCount &&
    state.wrongCount === saved.wrongCount && state.lastAnsweredAt === saved.lastAnsweredAt &&
    state.lastResult === saved.lastResult && state.srsDueAt === saved.srsDueAt &&
    state.srsIntervalMinutes === saved.srsIntervalMinutes && state.srsEase === saved.srsEase &&
    state.srsStage === saved.srsStage && state.isWrong === saved.isWrong &&
    state.consecutiveCorrect === saved.consecutiveCorrect && (state.wrongReason ?? null) === (saved.wrongReason ?? null);
}

interface PracticeChange {
  expectedLog: number | null;
  result: PracticeSlotResult;
  rating: number;
  answer: UserAnswer | null;
  canOverride: boolean;
  retry: boolean;
}

// 调整难度是替换原作答。撤销事件使旧版云同步也能正确移除旧作答。
export function changeWebPractice(
  space: Space, session: PracticeSessionDetail, slot: PracticeSessionSlot, question: Question,
  deviceId: string, nextId: (prefix: string) => string, change: PracticeChange | number,
): string | null {
  const undo = typeof change === "number";
  const expected = undo ? change : change.expectedLog;
  if (session.status !== "active" || question.deletedAt || session.bankId !== question.bankId ||
      slot.questionId !== question.id || (slot.reviewLogId ?? null) !== expected ||
      (undo && expected == null)) return "该题作答已改变，请刷新后重试";
  const replacing = slot.result != null;
  if ((undo || expected != null) && !replacing) return "原作答不存在";
  if (replacing && session.slots.some(s => s.retryOf === slot.id && s.result)) return "请先撤销本题的巩固复测";
  if (replacing && !slot.isRetry &&
      (!slot.priorState || !slot.learningEventId || !sameReview(question.state, slot.appliedState))) {
    return "这道题已有新的学习记录，请重新打开练习";
  }
  const now = new Date().toISOString();
  const originalTime = slot.appliedState?.lastAnsweredAt ?? now;
  const base = { deviceId, bankId: question.bankId, questionId: question.id, sourceMode: session.mode };
  if (replacing && !slot.isRetry) {
    space.learningEvents.push({ ...base, eventId: nextId("ev"), eventType: "revoke",
      targetEventId: slot.learningEventId, occurredAt: now });
    question.state = { ...slot.priorState!, isFavorite: question.state.isFavorite };
  }
  if (undo) {
    session.slots = session.slots.filter(s => s.retryOf !== slot.id);
    Object.assign(slot, { result: null, userAnswer: null, ratedValue: null, reviewLogId: null,
      canOverrideCorrect: false, revealed: false, priorState: null, appliedState: null, learningEventId: null });
  } else {
    slot.priorState = structuredClone(question.state);
    if (!slot.isRetry) {
      slot.learningEventId = nextId("ev");
      recordWebAnswers(space, [{ question, event: { ...base, eventId: slot.learningEventId,
        eventType: "answer", rating: change.rating, result: change.result, occurredAt: originalTime } }]);
    }
    slot.result = change.result;
    slot.userAnswer = change.answer;
    slot.ratedValue = change.rating;
    slot.reviewLogId ??= session.slots.reduce((max, s) => Math.max(max, (s.reviewLogId ?? 0) + 1), Date.now());
    slot.revealed = true;
    slot.canOverrideCorrect = change.canOverride;
    slot.appliedState = structuredClone(question.state);
    if (!slot.isRetry && change.retry && (change.result === "wrong" || change.result === "unknown") &&
        !session.slots.some(s => s.retryOf === slot.id)) {
      session.slots.push({ id: nextId("slot"), questionId: question.id, retryOf: slot.id,
        isRetry: true, userAnswer: null, result: null, ratedValue: null, canOverrideCorrect: false,
        reviewLogId: null, revealed: false });
    } else if (change.result === "correct") {
      session.slots = session.slots.filter(s => s.retryOf !== slot.id || s.result);
    }
  }
  recomputeSession(session, question);
  return null;
}

export function migrateWebStudy(space: Space, force = false): boolean {
  if (!force && (space.studyScheduleVersion ?? 0) >= 2) return false;
  const changes = run<Record<string, QuestionStateView>>(space, "migrate", new Date().toISOString());
  for (const q of space.questions) {
    if (!Object.hasOwn(changes, q.id)) continue;
    q.state = changes[q.id];
  }
  for (const session of Object.values(space.practiceSessions)) {
    for (const slot of session.slots) {
      const state = changes[slot.questionId];
      if (state && slot.appliedState?.attemptsCount === 1 && slot.appliedState.lastAnsweredAt === state.lastAnsweredAt) {
        slot.appliedState = structuredClone(state);
      }
    }
  }
  space.studyScheduleVersion = 2;
  return Object.keys(changes).length > 0;
}

export function replayWebStudy(space: Space): void {
  const states = run<Record<string, QuestionStateView>>(space, "replay", new Date().toISOString());
  for (const q of space.questions) {
    if (!q.deletedAt && Object.hasOwn(states, q.id)) q.state = states[q.id];
  }
}
