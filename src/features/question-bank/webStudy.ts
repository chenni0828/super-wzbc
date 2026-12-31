import type {
  BankDailyStudyPlan, BankMemoryAnalytics, QuestionBankSummary, QuestionStateView,
  PracticeSessionDetail, PracticeSessionSlot, PracticeSlotResult, UserAnswer, OfficialUpdatePreview, QuestionItem,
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
}

export interface WebBankPlan {
  plan: BankDailyStudyPlan;
  dueIds: string[];
  adjusted: Record<string, string>;
  daysUntilExam: number | null;
  answeredToday: number;
}

interface StudyExports extends WebAssembly.Exports {
  memory: WebAssembly.Memory;
  qb_prepare(length: number): number;
  qb_run(): number;
  qb_grade(): number;
  qb_plan_official(): number;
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
  // 只有题库计划可以按单库裁剪。校准和重放需要整个学习空间的有效事件。
  const scope = op === "plans" ? options.bankId : null;
  const banks = space.banks.filter(b => !b.deletedAt && (!scope || b.id === scope)).map(b => ({
    bankId: b.id, bankName: b.name, targetExamDate: b.targetExamDate,
    wrongAutoResolveStreak: b.wrongAutoResolveStreak ?? 2, dailyNewLimit: b.dailyNewLimit ?? 20,
    dailyPlanMode: b.dailyPlanMode ?? "auto", examFinishBufferDays: b.examFinishBufferDays ?? 1,
  }));
  const activeBanks = new Set(banks.map(b => b.bankId));
  const active = space.questions.filter(q => !q.deletedAt && activeBanks.has(q.bankId));
  const byQuestion = new Map(active.map(q => [q.id, q.bankId]));
  const questions = options.submissions ? options.submissions.map(s => s.question) :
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
  return compute<T>(engine, input, "qb_run");
}

function compute<T>(core: StudyExports, input: Uint8Array, entry: "qb_run" | "qb_plan_official" | "qb_grade"): T {
  const addr = core.qb_prepare(input.length);
  new Uint8Array(core.memory.buffer, addr, input.length).set(input);
  const size = core[entry]();
  const output = new Uint8Array(core.memory.buffer, core.qb_output(), size);
  const result = JSON.parse(new TextDecoder().decode(output)) as { Ok: T } | { Err: string };
  if ("Err" in result) throw new Error(result.Err);
  return result.Ok;
}

export function gradeWebAnswer(question: Pick<QuestionItem, "questionType" | "answer">, userAnswer: UserAnswer) {
  if (!engine) throw new Error("题库计算核心尚未就绪");
  const { questionType, answer } = question;
  return compute<boolean | null>(engine,
    new TextEncoder().encode(JSON.stringify({ questionType, answer, userAnswer })), "qb_grade");
}

type OfficialDraft = Pick<QuestionItem, "questionType" | "typeLabel" | "stem" | "options" |
  "answer" | "chapter" | "section" | "explanation"> & { fingerprint: string };

export function planOfficialUpdate(
  bankId: string,
  installed: { id: string; orderInBank: number; protected: boolean; question: OfficialDraft }[],
  incoming: OfficialDraft[]
) {
  if (!engine) throw new Error("题库计算核心尚未就绪");
  return compute<{
    rows: { existingId: string | null; fingerprint: string; contentChanged: boolean; needsWrite: boolean }[];
    removableIds: string[];
    preview: OfficialUpdatePreview;
  }>(engine, new TextEncoder().encode(JSON.stringify({ bankId, installed, incoming })), "qb_plan_official");
}

export function studyDay(iso: string, days = 0): string {
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? new Date(ms + 28_800_000 + days * 86_400_000).toISOString().slice(0, 10) : "";
}

export function webPlans(space: Space, now: string, bankId?: string): Record<string, WebBankPlan> {
  return run(space, "plans", now, { bankId });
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
  const formal = session.slots.filter(s => !s.isRetry);
  session.answeredCount = formal.filter(s => s.result !== null).length;
  session.correctCount = formal.filter(s => s.result === "correct").length;
  session.unknownCount = formal.filter(s => s.result === "unknown").length;
  const saved = session.questions.find(q => q.id === question.id);
  if (saved) saved.state = structuredClone(question.state);
}

// 移出错题本和个人倍率重算不改变作答身份。仍需拦截已撤销、被替换或已有后续作答的记录。
function sameReview(space: Space, state: QuestionStateView, slot: PracticeSessionSlot): boolean {
  const saved = slot.appliedState;
  const id = slot.learningEventId;
  if (!saved || !id || !space.learningEvents.some(e => e.eventId === id && e.questionId === slot.questionId) ||
      space.learningEvents.some(e => e.eventType === "revoke" && e.targetEventId === id)) return false;
  return state.attemptsCount === saved.attemptsCount && state.correctCount === saved.correctCount &&
    state.wrongCount === saved.wrongCount && state.lastAnsweredAt === saved.lastAnsweredAt &&
    state.lastResult === saved.lastResult;
}

interface PracticeChange {
  expectedLog: number | null;
  result: PracticeSlotResult;
  rating: number;
  answer: UserAnswer | null;
  canOverride: boolean;
  retry: boolean;
}

function suspendPendingRetry(session: PracticeSessionDetail, parent: string) {
  session.slots = session.slots.filter(s => {
    if (s.retryOf !== parent || s.result) return true;
    if (s.userAnswer || s.revealed) (session.suspendedSlots ??= []).push(s);
    return false;
  });
}

// 纠偏替换原作答及其排期，保留已完成的复测和暂存的草稿。
export function changeWebPractice(
  space: Space, session: PracticeSessionDetail, slot: PracticeSessionSlot, question: Question,
  deviceId: string, nextId: (prefix: string) => string, change: PracticeChange | number,
): string | null {
  const undo = typeof change === "number";
  const expected = undo ? change : change.expectedLog;
  if (session.mode === "memorize") return "背题仅供预习";
  if (session.status !== "active" || question.deletedAt ||
      (session.bankId !== question.bankId && !session.filter?.customQuestionIds?.includes(question.id)) ||
      slot.questionId !== question.id || (slot.reviewLogId ?? null) !== expected ||
      (undo && expected == null)) return "该题作答已改变，请刷新后重试";
  const replacing = slot.result != null;
  if ((undo || expected != null) && !replacing) return "原作答不存在";
  if (undo && session.slots.some(s => s.retryOf === slot.id && s.result)) return "请先撤销本题的巩固复测";
  if (replacing && !slot.isRetry &&
      (!slot.priorState || !sameReview(space, question.state, slot))) {
    return "这道题已有新的学习记录，请重新打开练习";
  }
  const now = new Date().toISOString();
  if (session.mode === "ebbinghaus" && !replacing && !slot.isRetry) {
    const kind = session.filter?.dailyKind;
    const { attemptsCount, srsDueAt } = question.state;
    const dueDay = srsDueAt && studyDay(srsDueAt);
    const eligible = kind === "study" ? attemptsCount === 0 :
      kind === "review" && attemptsCount > 0 && (
        (dueDay && dueDay <= studyDay(now)) ||
        (space.banks.some(b => b.id === question.bankId && b.targetExamDate) &&
          webPlans(space, now, question.bankId)[question.bankId]?.dueIds.includes(question.id))
      );
    if (!eligible) return "题目进度或考期已变化，请返回题库重新进入";
  }
  const originalTime = slot.appliedState?.lastAnsweredAt ?? now;
  const base = { deviceId, bankId: question.bankId, questionId: question.id, sourceMode: session.mode };
  if (replacing && !slot.isRetry) {
    space.learningEvents.push({ ...base, eventId: nextId("ev"), eventType: "revoke",
      targetEventId: slot.learningEventId, occurredAt: now });
    question.state = { ...slot.priorState!, isFavorite: question.state.isFavorite };
  }
  if (undo) {
    Object.assign(slot, { result: null, userAnswer: null, ratedValue: null, reviewLogId: null,
      canOverrideCorrect: false, revealed: false, priorState: null, appliedState: null, learningEventId: null });
    const parent = slot.isRetry && session.slots.find(s => s.id === slot.retryOf && s.result === "correct");
    const cursor = parent || slot;
    suspendPendingRetry(session, cursor.id);
    session.currentSlotId = cursor.id;
    session.currentIndex = session.slots.indexOf(cursor);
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
    if (!slot.isRetry && change.retry && (session.mode === "ebbinghaus" || session.mode === "wrong") &&
        (change.result === "wrong" || change.result === "unknown") &&
        !session.slots.some(s => s.retryOf === slot.id)) {
      const draft = session.suspendedSlots?.find(s => s.retryOf === slot.id);
      if (draft) session.suspendedSlots = session.suspendedSlots?.filter(s => s !== draft);
      session.slots.push(draft ?? { id: nextId("slot"), questionId: question.id, retryOf: slot.id,
        isRetry: true, userAnswer: null, result: null, ratedValue: null, canOverrideCorrect: false,
        reviewLogId: null, revealed: false });
    } else if (change.result === "correct") {
      suspendPendingRetry(session, slot.id);
    }
  }
  if (replacing && !slot.isRetry) {
    replayWebStudy(space);
    if (!undo) slot.appliedState = structuredClone(question.state);
  }
  recomputeSession(session, question);
  return null;
}

export function replayWebStudy(space: Space): void {
  const states = run<Record<string, QuestionStateView>>(space, "replay", new Date().toISOString());
  for (const q of space.questions) {
    if (!q.deletedAt && Object.hasOwn(states, q.id)) q.state = states[q.id];
  }
}
