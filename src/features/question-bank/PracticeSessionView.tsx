import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Check,
  ChevronLeft,
  ChevronRight,
  CircleHelp,
  Eye,
  EyeOff,
  LayoutGrid,
  MoreHorizontal,
  NotebookPen,
  Pencil,
  RotateCcw,
  Star,
  X,
} from "lucide-react";
import type { ApiResponse } from "../../platform/contracts";
import { useViewportMode } from "../../platform/viewport";
import { registerBackLayer } from "../../shared/backStack";
import { ModalSheet } from "../../shared/ModalSheet";
import {
  getShanghaiDateKey,
  msUntilNextShanghaiMidnight,
} from "../../shared/time";
import {
  markPracticeUnknown,
  rateQuestionMemory,
  removeQuestionFromWrong,
  savePracticeSlot,
  submitPracticeAnswer,
  toggleQuestionFavorite,
  undoPracticeAnswer,
  updatePracticeCursor,
  updateQuestionNote,
} from "./api";
import {
  readPracticePreferences,
  writePracticePreferences,
  type PracticePreferences,
} from "./practicePrefs";
import { PracticePreferenceFields } from "./PracticePreferenceFields";
import { QuestionEditModal } from "./QuestionEditModal";
import { Scratchpad } from "./scratchpad/Scratchpad";
import { useScratchpadBook } from "./scratchpad/useScratchpadBook";
import {
  formatQuestionAnswerText,
  formatUserAnswerText,
  getQuestionTypeDisplayLabel,
  isObjectiveType,
  PRACTICE_MODE_LABELS,
  type PracticeSessionDetail,
  type PracticeSessionSlot,
  type QuestionItem,
  type QuestionOption,
  type QuestionStateView,
  type UserAnswer,
} from "./types";
import { useSwipeNavigation } from "./useSwipeNavigation";

interface PracticeSessionViewProps {
  session: PracticeSessionDetail;
  onExit: () => void;
  onRetryWrong: (questionIds: string[]) => void;
  onContinueExtraStudy?: (extraCount: number) => void;
  onNotice: (message: string, tone: "info" | "error") => void;
  onDataMutated: () => void;
}

const RESULT_LABELS = {
  correct: "回答正确",
  wrong: "回答有误",
  unknown: "标记为不会",
  partial: "已记录自评",
};

const DISPLAY_LETTERS = ["A", "B", "C", "D", "E", "F", "G", "H"];

function deterministicShuffleOptions(
  options: readonly QuestionOption[],
  seedStr: string
): Array<{ displayKey: string; originalKey: string; text: string }> {
  const arr = options.map((o) => ({ originalKey: o.key, text: o.text }));
  let seed = 2166136261;
  for (let i = 0; i < seedStr.length; i += 1) {
    seed ^= seedStr.charCodeAt(i);
    seed = Math.imul(seed, 16777619);
  }
  for (let i = arr.length - 1; i > 0; i -= 1) {
    seed ^= seed << 13;
    seed ^= seed >>> 17;
    seed ^= seed << 5;
    const j = (seed >>> 0) % (i + 1);
    const tmp = arr[i];
    arr[i] = arr[j];
    arr[j] = tmp;
  }
  return arr.map((item, idx) => ({
    displayKey: DISPLAY_LETTERS[idx] ?? item.originalKey,
    originalKey: item.originalKey,
    text: item.text,
  }));
}

function getExpectedBlankCount(q: QuestionItem): number {
  if (q.answer.kind === "fill_blank") {
    return Math.max(1, q.answer.blanks.length);
  }
  return 1;
}

const MEMORY_RATINGS = [
  { rating: 1, label: "忘了" },
  { rating: 2, label: "模糊" },
  { rating: 3, label: "记住" },
] as const;

type PracticeDraft = Partial<Pick<PracticeSessionSlot, "userAnswer" | "revealed">>;

function hasAnswerDraft(answer: UserAnswer | null | undefined): boolean {
  switch (answer?.kind) {
    case "multiple": return answer.choices.length > 0;
    case "fill_blank": return answer.values.some((value) => Boolean(value.trim()));
    case "text": return Boolean(answer.text.trim());
    default: return Boolean(answer);
  }
}

export function PracticeSessionView({
  session,
  onExit,
  onRetryWrong,
  onContinueExtraStudy,
  onNotice,
  onDataMutated,
}: PracticeSessionViewProps) {
  const viewport = useViewportMode();

  // 记录本轮开局时处于「未学」状态的题号，用于在结算页准确推算剩余未学新题数
  const initialUnseenIdsRef = useRef<Set<string>>(
    new Set(
      session.questions
        .filter((q) => q.state.attemptsCount === 0)
        .map((q) => q.id)
    )
  );

  // 题目内容按题号共享，作答和复测状态按本轮槽位独立保存。
  const [questionMap, setQuestionMap] = useState<Record<string, QuestionItem>>(
    () => {
      const map: Record<string, QuestionItem> = {};
      for (const q of session.questions) map[q.id] = q;
      return map;
    }
  );
  const [slots, setSlots] = useState(session.slots);
  const slotsRef = useRef(slots);
  const [activeSlotId, setActiveSlotId] = useState(() => {
    const savedSlot = session.slots.find((slot) => slot.id === session.currentSlotId);
    return (savedSlot ?? session.slots[session.currentIndex] ?? session.slots[0])?.id;
  });
  const activeSlotRef = useRef(activeSlotId);
  const pendingWrite = useRef<Promise<unknown>>(Promise.resolve());
  const unsavedDrafts = useRef(new Map<string, PracticeDraft>());
  const busyRef = useRef(false);

  // 刷题心流偏好（持久化于 localStorage）
  const [prefs, setPrefs] = useState<PracticePreferences>(() =>
    readPracticePreferences()
  );

  // 背题模式：遮罩回忆 / 全展开速览
  const isMemorizeMode = session.mode === "memorize";
  const [memorizeMaskEnabled, setMemorizeMaskEnabled] = useState(true);

  // 本轮完成结算态
  const [summaryOpen, setSummaryOpen] = useState(false);

  // 自动下一题状态与计时器
  const [autoNextPending, setAutoNextPending] = useState(false);
  const autoNextTimerRef = useRef<number | null>(null);
  const mountedRef = useRef(false);

  // 答题卡抽屉、顶栏更多菜单、就地编辑弹窗与单题笔记
  const [sheetOpen, setSheetOpen] = useState(false);
  const [scratchpadOpen, setScratchpadOpen] = useState(false);
  const { book: scratchpads, pause: pauseScratchpads } = useScratchpadBook(session.bankId, `practice:${session.id}`);
  const [moreMenuOpen, setMoreMenuOpen] = useState(false);
  const [editModalOpen, setEditModalOpen] = useState(false);
  const [dailyExpiredOpen, setDailyExpiredOpen] = useState(false);
  const sessionDayRef = useRef<string>(session.studyDay || getShanghaiDateKey());
  const [noteOpen, setNoteOpen] = useState(false);
  const [noteDraft, setNoteDraft] = useState("");
  const [savingNote, setSavingNote] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const moreMenuRef = useRef<HTMLDivElement | null>(null);
  const questionStemRef = useRef<HTMLParagraphElement | null>(null);
  const focusStemOnNavigation = useRef(false);

  const clearAutoNext = useCallback(() => {
    if (autoNextTimerRef.current !== null) {
      window.clearTimeout(autoNextTimerRef.current);
      autoNextTimerRef.current = null;
    }
    setAutoNextPending(false);
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (autoNextTimerRef.current !== null) {
        window.clearTimeout(autoNextTimerRef.current);
        autoNextTimerRef.current = null;
      }
    };
  }, []);

  // 每日学习计划（ebbinghaus）停在做题页跨天时，明确提示已到期归档并引导返回今日计划。
  useEffect(() => {
    if (session.mode !== "ebbinghaus") return;
    let timer: number | null = null;
    const checkExpired = () => {
      if (getShanghaiDateKey() !== sessionDayRef.current) {
        setDailyExpiredOpen(true);
      }
    };
    const scheduleMidnight = () => {
      if (timer !== null) window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        checkExpired();
      }, msUntilNextShanghaiMidnight());
    };
    const handleVisibility = () => {
      if (document.visibilityState === "visible") checkExpired();
    };
    checkExpired();
    scheduleMidnight();
    document.addEventListener("visibilitychange", handleVisibility);
    window.addEventListener("focus", checkExpired);
    return () => {
      if (timer !== null) window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", handleVisibility);
      window.removeEventListener("focus", checkExpired);
    };
  }, [session.mode]);

  const updatePref = useCallback(
    <K extends keyof PracticePreferences>(
      key: K,
      value: PracticePreferences[K]
    ) => {
      setPrefs((prev) => {
        const next = { ...prev, [key]: value };
        writePracticePreferences(next);
        return next;
      });
      if ((key === "autoNextOnCorrect" || key === "autoNextOnRate") && !value) {
        clearAutoNext();
      }
    },
    [clearAutoNext]
  );

  const currentIndex = Math.max(0, slots.findIndex((slot) => slot.id === activeSlotId));
  const currentSlot = slots[currentIndex];
  const currentQuestion = currentSlot
    ? questionMap[currentSlot.questionId]
    : undefined;
  const currentSlotKey = currentSlot?.id ?? "";
  const currentResult = currentSlot?.result ?? null;
  const currentDraft = currentSlot?.userAnswer;
  const hasResult = currentResult !== null;
  const previousSlot = slots[currentIndex - 1];
  const undoTarget = hasResult ? currentSlot : previousSlot;
  const canUndo = undoTarget?.reviewLogId != null && !slots.some((slot) =>
    slot.questionId === undoTarget.questionId && slot.isRetry && slot.result && !undoTarget.isRetry
  );
  const enqueueRetry = prefs.requeueWrongInSession &&
    (session.mode === "ebbinghaus" || session.mode === "wrong");

  const isObjective = currentQuestion
    ? isObjectiveType(currentQuestion.questionType)
    : true;
  const isInstantSingleOrTf =
    !isMemorizeMode &&
    prefs.instantJudgeSingle &&
    Boolean(
      currentQuestion &&
        (currentQuestion.questionType === "single_choice" ||
          currentQuestion.questionType === "true_false")
    );
  const isAnswerRevealed = currentSlot
    ? Boolean(
        hasResult ||
          (isMemorizeMode && !memorizeMaskEnabled) ||
          currentSlot.revealed
      )
    : false;

  const displayedOptions = useMemo(() => {
    if (!currentQuestion || currentQuestion.options.length === 0) return [];
    if (session.shuffleOptions && !isMemorizeMode) {
      return deterministicShuffleOptions(
        currentQuestion.options,
        `${session.id}:${currentSlotKey}`
      );
    }
    return currentQuestion.options.map((o) => ({
      displayKey: o.key,
      originalKey: o.key,
      text: o.text,
    }));
  }, [currentQuestion, currentSlotKey, session.id, session.shuffleOptions, isMemorizeMode]);

  // 统计本轮实时进度与正误数据（用于桌面双栏侧栏与本轮结算页）
  const sessionStats = useMemo(() => {
    let answered = 0;
    let correct = 0;
    let wrong = 0;
    let unknown = 0;
    let retryCount = 0;
    const wrongQuestionIdSet = new Set<string>();

    for (const slot of slots) {
      if (slot.isRetry) retryCount += 1;
      if (!slot.result) continue;
      answered += 1;
      if (slot.result === "correct") {
        correct += 1;
      } else if (slot.result === "wrong") {
        wrong += 1;
        wrongQuestionIdSet.add(slot.questionId);
      } else if (slot.result === "unknown") {
        unknown += 1;
        wrongQuestionIdSet.add(slot.questionId);
      }
    }
    const graded = correct + wrong + unknown;
    const accuracy = graded > 0 ? Math.round((correct / graded) * 100) : 0;
    return {
      answered,
      correct,
      wrong,
      unknown,
      graded,
      retryCount,
      accuracy,
      wrongQuestionIds: Array.from(wrongQuestionIdSet),
    };
  }, [slots]);

  // 同步当前题笔记内容与折叠态
  useEffect(() => {
    setMoreMenuOpen(false);
    if (!currentQuestion) return;
    setNoteDraft(currentQuestion.userNote ?? "");
    setNoteOpen(Boolean(currentQuestion.userNote));
  }, [currentSlotKey, currentQuestion?.id]);

  useEffect(() => {
    const card = questionStemRef.current?.closest("article");
    if (card && card.getBoundingClientRect().top < 0) {
      card.scrollIntoView?.({ block: "start", behavior: "instant" });
    }
    if (focusStemOnNavigation.current) {
      focusStemOnNavigation.current = false;
      questionStemRef.current?.focus({ preventScroll: true });
    }
  }, [currentSlotKey]);

  // 点击外部或按 Escape 关闭顶栏更多菜单
  useEffect(() => {
    if (!moreMenuOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      if (
        moreMenuRef.current &&
        !moreMenuRef.current.contains(e.target as Node)
      ) {
        setMoreMenuOpen(false);
      }
    };
    const onEsc = (e: KeyboardEvent) => {
      if (e.key === "Escape") setMoreMenuOpen(false);
    };
    window.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onEsc);
    return () => {
      window.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onEsc);
    };
  }, [moreMenuOpen]);

  const queueWrite = useCallback(<T,>(write: () => Promise<T>) => {
    const pending = pendingWrite.current.then(write);
    pendingWrite.current = pending.catch(() => undefined);
    return pending;
  }, []);

  const replaceSlots = useCallback((next: PracticeSessionSlot[]) => {
    // 撤销作答时可能移除复测题。再次出题即便复用同一槽位编号也应拿到空白纸。
    if (scratchpads.size && next.length < slotsRef.current.length) {
      const remaining = new Set(next.map((slot) => slot.id));
      for (const id of scratchpads.keys()) if (!remaining.has(id)) scratchpads.delete(id);
    }
    slotsRef.current = next;
    setSlots(next);
  }, [scratchpads]);

  const patchQuestion = useCallback(
    (questionId: string, updater: (q: QuestionItem) => QuestionItem) => {
      setQuestionMap((prev) => {
        const cur = prev[questionId];
        if (!cur) return prev;
        return { ...prev, [questionId]: updater(cur) };
      });
    },
    []
  );

  const writeDraft = useCallback(
    async (slotId: string, changes: PracticeDraft) => {
      if (unsavedDrafts.current.get(slotId) !== changes) return true;
      const res = await savePracticeSlot({ sessionId: session.id, slotId, ...changes });
      if (unsavedDrafts.current.get(slotId) !== changes) return true;
      if (res.ok) {
        unsavedDrafts.current.delete(slotId);
      } else if (session.mode === "ebbinghaus" && res.message?.includes("已自动归档")) {
        unsavedDrafts.current.delete(slotId);
        setDailyExpiredOpen(true);
      } else {
        onNotice(res.message || "保存答题草稿失败", "error");
      }
      return res.ok;
    },
    [session.id, session.mode, onNotice]
  );

  const saveDraft = useCallback(
    (slotId: string, changes: PracticeDraft) => {
      if (busyRef.current) return;
      replaceSlots(
        slotsRef.current.map((slot) => slot.id === slotId ? { ...slot, ...changes } : slot)
      );
      const pending = { ...unsavedDrafts.current.get(slotId), ...changes };
      unsavedDrafts.current.set(slotId, pending);
      void queueWrite(() => writeDraft(slotId, pending));
    },
    [queueWrite, replaceSlots, writeDraft]
  );

  const flushDrafts = useCallback(async () => {
    let saved = true;
    for (const [slotId, changes] of unsavedDrafts.current) {
      if (!(await writeDraft(slotId, changes))) saved = false;
    }
    return saved;
  }, [writeDraft]);

  const persistCursor = useCallback(
    async (slotId: string, completed = false) => {
      const res = await updatePracticeCursor(session.id, slotId, completed);
      if (!res.ok) onNotice(res.message || "保存练习位置失败", "error");
      return res.ok;
    },
    [session.id, onNotice]
  );

  const handleExit = useCallback(async () => {
    if (busyRef.current) return;
    clearAutoNext();
    busyRef.current = true;
    setSubmitting(true);
    try {
      if (!summaryOpen) {
        const allAnswered =
          slotsRef.current.length > 0 &&
          slotsRef.current.every((slot) => slot.result !== null);
        const saved = await queueWrite(async () =>
          (await flushDrafts()) &&
          (!currentSlotKey || persistCursor(currentSlotKey, allAnswered))
        );
        if (!saved) return;
        if (!allAnswered) pauseScratchpads();
      }
      onExit();
    } finally {
      busyRef.current = false;
      setSubmitting(false);
    }
  }, [
    clearAutoNext, summaryOpen, queueWrite, flushDrafts,
    currentSlotKey, persistCursor, pauseScratchpads, onExit,
  ]);

  const exitRef = useRef(handleExit);
  exitRef.current = handleExit;
  useEffect(() => {
    const layer = registerBackLayer(
      () => void exitRef.current(),
      () => !busyRef.current
    );
    return () => layer.unregister();
  }, []);

  const handleGoIndex = useCallback(
    (nextIndex: number, focusStem = false) => {
      if (busyRef.current) return;
      clearAutoNext();
      const currentSlots = slotsRef.current;
      const clamped = Math.max(0, Math.min(currentSlots.length - 1, nextIndex));
      const nextSlot = currentSlots[clamped];
      if (!nextSlot || nextSlot.id === activeSlotRef.current) return;
      focusStemOnNavigation.current = focusStem;
      activeSlotRef.current = nextSlot.id;
      setActiveSlotId(nextSlot.id);
      void queueWrite(() => persistCursor(nextSlot.id));
    },
    [clearAutoNext, queueWrite, persistCursor]
  );

  const scheduleAutoNext = useCallback(
    (fromSlotId: string, delay: number, showCountdown: boolean) => {
      if (!mountedRef.current || activeSlotRef.current !== fromSlotId) return;
      const index = slotsRef.current.findIndex((slot) => slot.id === fromSlotId);
      if (index < 0 || index + 1 >= slotsRef.current.length) return;
      clearAutoNext();
      if (showCountdown) setAutoNextPending(true);
      const focusStem = document.activeElement instanceof HTMLElement &&
        document.activeElement.closest(".qb-question-card") !== null;
      autoNextTimerRef.current = window.setTimeout(() => {
        autoNextTimerRef.current = null;
        setAutoNextPending(false);
        if (activeSlotRef.current === fromSlotId) handleGoIndex(index + 1, focusStem);
      }, delay);
    },
    [clearAutoNext, handleGoIndex]
  );

  const commitAnswerChange = useCallback(
    async <T extends { state: QuestionStateView; slots: PracticeSessionSlot[] },>(
      questionId: string,
      write: () => Promise<ApiResponse<T>>,
      errorMessage: string,
      onSaved?: (data: T) => void
    ) => {
      if (busyRef.current) return;
      if (session.mode === "ebbinghaus" && getShanghaiDateKey() !== sessionDayRef.current) {
        setDailyExpiredOpen(true);
        return;
      }
      clearAutoNext();
      busyRef.current = true;
      setSubmitting(true);
      try {
        const res = await queueWrite(async () => {
          if (!(await flushDrafts())) return null;
          return write();
        });
        if (!res) return;
        if (!res.ok || !res.data?.slots) {
          if (session.mode === "ebbinghaus" && res.message?.includes("已自动归档")) {
            setDailyExpiredOpen(true);
            return;
          }
          onNotice(res.message || errorMessage, "error");
          return;
        }
        const data = res.data;
        replaceSlots(res.data.slots);
        patchQuestion(questionId, (question) => ({ ...question, state: data.state }));
        onDataMutated();
        onSaved?.(data);
      } finally {
        busyRef.current = false;
        setSubmitting(false);
      }
    },
    [clearAutoNext, flushDrafts, queueWrite, replaceSlots, patchQuestion, onDataMutated, onNotice, session.mode]
  );

  const handleSubmitObjective = useCallback(
    (explicitAnswer?: UserAnswer) => {
      if (!currentQuestion || !currentSlot || hasResult || busyRef.current) return;
      const answer = explicitAnswer ?? currentSlot.userAnswer;
      if (!answer) {
        onNotice("请先选择或填写你的答案", "error");
        return;
      }
      if (answer.kind === "multiple" && answer.choices.length === 0) {
        onNotice("请至少勾选一个选项", "error");
        return;
      }
      if (answer.kind === "fill_blank" && !answer.values.some((value) => value.trim())) {
        onNotice("请先填写答案内容", "error");
        return;
      }

      return commitAnswerChange(
        currentQuestion.id,
        () => submitPracticeAnswer({
          sessionId: session.id,
          slotId: currentSlot.id,
          questionId: currentQuestion.id,
          sourceMode: session.mode,
          userAnswer: answer,
          enqueueRetry,
        }),
        "提交答案失败",
        (result) => {
          if (result.isCorrect && prefs.autoNextOnCorrect) {
            scheduleAutoNext(currentSlot.id, 450, true);
          }
        }
      );
    },
    [
      currentQuestion, currentSlot, hasResult, onNotice, commitAnswerChange,
      session.id, session.mode, enqueueRetry, prefs.autoNextOnCorrect, scheduleAutoNext,
    ]
  );

  const handleSelectAnswer = useCallback(
    (answer: UserAnswer) => {
      if (!currentSlot || hasResult || isMemorizeMode || busyRef.current) return;
      if (isInstantSingleOrTf) {
        void handleSubmitObjective(answer);
      } else {
        saveDraft(currentSlot.id, { userAnswer: answer });
      }
    },
    [currentSlot, hasResult, isMemorizeMode, isInstantSingleOrTf, saveDraft, handleSubmitObjective]
  );

  const handleToggleMulti = useCallback(
    (originalKey: string) => {
      const draft = slotsRef.current.find((slot) => slot.id === currentSlotKey)?.userAnswer;
      const choices = draft?.kind === "multiple" ? draft.choices : [];
      const next = choices.includes(originalKey)
        ? choices.filter((key) => key !== originalKey)
        : [...choices, originalKey].sort();
      handleSelectAnswer({ kind: "multiple", choices: next });
    },
    [currentSlotKey, handleSelectAnswer]
  );

  const handleChangeBlank = useCallback(
    (slotIndex: number, text: string) => {
      if (!currentQuestion) return;
      const draft = slotsRef.current.find((slot) => slot.id === currentSlotKey)?.userAnswer;
      const values = draft?.kind === "fill_blank"
        ? [...draft.values]
        : Array<string>(getExpectedBlankCount(currentQuestion)).fill("");
      values[slotIndex] = text;
      handleSelectAnswer({ kind: "fill_blank", values });
    },
    [currentQuestion, currentSlotKey, handleSelectAnswer]
  );

  const handleRateMemory = useCallback(
    (rating: 1 | 2 | 3, overrideAsCorrect = false) => {
      if (!currentQuestion || !currentSlot || currentResult === "unknown") return;
      return commitAnswerChange(
        currentQuestion.id,
        () => rateQuestionMemory({
          sessionId: session.id,
          slotId: currentSlot.id,
          questionId: currentQuestion.id,
          sourceMode: session.mode,
          rating,
          overrideAsCorrect,
          replaceLogId: currentSlot.reviewLogId ?? undefined,
          enqueueRetry,
        }),
        "记录记忆反馈失败",
        () => {
          if (overrideAsCorrect) {
            onNotice("已更正答题结果", "info");
          } else if (!hasResult && (!isObjective || isMemorizeMode) && prefs.autoNextOnRate) {
            scheduleAutoNext(currentSlot.id, 220, false);
          }
        }
      );
    },
    [
      currentQuestion, currentSlot, currentResult, commitAnswerChange, session.id,
      session.mode, enqueueRetry, onNotice, hasResult, isObjective, isMemorizeMode,
      prefs.autoNextOnRate, scheduleAutoNext,
    ]
  );

  const handleUnknown = useCallback(() => {
    if (!currentQuestion || !currentSlot || currentResult === "unknown") return;
    return commitAnswerChange(
      currentQuestion.id,
      () => markPracticeUnknown(session.id, currentSlot.id, enqueueRetry, currentSlot.reviewLogId ?? undefined),
      "标记不会失败"
    );
  }, [currentQuestion, currentSlot, currentResult, commitAnswerChange, session.id, enqueueRetry]);

  const handleUndo = useCallback(() => {
    if (!canUndo || undoTarget?.reviewLogId == null) return;
    const { id, questionId, reviewLogId } = undoTarget;
    return commitAnswerChange(
      questionId,
      () => undoPracticeAnswer(session.id, id, reviewLogId),
      "撤销作答失败",
      () => {
        activeSlotRef.current = id;
        setActiveSlotId(id);
        onNotice("已撤销，可以重新作答", "info");
      }
    );
  }, [canUndo, undoTarget, commitAnswerChange, session.id, onNotice]);

  const handleToggleFavorite = useCallback(async () => {
    if (!currentQuestion || busyRef.current) return;
    const res = await queueWrite(() => toggleQuestionFavorite(currentQuestion.id));
    if (res.ok && res.data) {
      patchQuestion(currentQuestion.id, (q) => ({
        ...q,
        state: res.data!,
      }));
      onDataMutated();
      onNotice(res.message || "已更新收藏", "info");
    }
  }, [currentQuestion, queueWrite, patchQuestion, onDataMutated, onNotice]);

  const handleRemoveFromWrong = useCallback(async () => {
    if (!currentQuestion || busyRef.current) return;
    const res = await queueWrite(() => removeQuestionFromWrong(currentQuestion.id));
    if (res.ok && res.data) {
      patchQuestion(currentQuestion.id, (q) => ({
        ...q,
        state: res.data!,
      }));
      onDataMutated();
      onNotice("已从错题本移出", "info");
    }
  }, [currentQuestion, queueWrite, patchQuestion, onDataMutated, onNotice]);

  const handleSaveNote = async () => {
    if (!currentQuestion || savingNote) return;
    setSavingNote(true);
    try {
      const res = await updateQuestionNote(currentQuestion.id, noteDraft);
      if (res.ok) {
        patchQuestion(currentQuestion.id, (q) => ({
          ...q,
          userNote: res.data ?? null,
        }));
        onNotice(res.message || "已保存个人笔记", "info");
      } else {
        onNotice(res.message || "保存笔记失败", "error");
      }
    } finally {
      setSavingNote(false);
    }
  };

  const handleCompleteRound = useCallback(async () => {
    if (busyRef.current || !currentSlotKey) return;
    clearAutoNext();
    busyRef.current = true;
    setSubmitting(true);
    try {
      const completed = await queueWrite(async () =>
        (await flushDrafts()) && persistCursor(currentSlotKey, true)
      );
      if (completed) setSummaryOpen(true);
    } finally {
      busyRef.current = false;
      setSubmitting(false);
    }
  }, [clearAutoNext, currentSlotKey, flushDrafts, queueWrite, persistCursor]);

  // 移动端左右手势滑动切题（末题左滑不直接触发结算，与键盘 → 行为一致防误触）
  const swipeHandlers = useSwipeNavigation({
    enabled: !submitting && !summaryOpen && !sheetOpen && !scratchpadOpen && !editModalOpen && !moreMenuOpen,
    onPrev: () => {
      if (currentIndex > 0) handleGoIndex(currentIndex - 1);
    },
    onNext: () => {
      if (currentIndex + 1 < slots.length) {
        handleGoIndex(currentIndex + 1);
      } else {
        onNotice("已是最后一题，可点击下方「完成结算」", "info");
      }
    },
  });

  // 桌面端极速刷题快捷键
  useEffect(() => {
    if (
      viewport !== "desktop" ||
      sheetOpen ||
      scratchpadOpen ||
      editModalOpen ||
      summaryOpen ||
      !currentQuestion ||
      !currentSlot
    ) {
      return;
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (busyRef.current || event.defaultPrevented || event.altKey || event.repeat) return;
      const target = event.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.isContentEditable)
      ) {
        return;
      }

      if (event.ctrlKey || event.metaKey) {
        if (event.key.toLowerCase() === "z" && !event.shiftKey && canUndo) {
          event.preventDefault();
          void handleUndo();
        }
        return;
      }
      if (event.key === "0" && currentResult !== "unknown") {
        event.preventDefault();
        void handleUnknown();
        return;
      }

      if (event.key === "ArrowLeft") {
        event.preventDefault();
        handleGoIndex(currentIndex - 1, true);
        return;
      }
      if (event.key === "ArrowRight") {
        event.preventDefault();
        if (currentIndex + 1 < slots.length) {
          handleGoIndex(currentIndex + 1, true);
        }
        return;
      }
      if (event.key === "f" || event.key === "F") {
        event.preventDefault();
        void handleToggleFavorite();
        return;
      }
      if (event.key === " ") {
        if (!hasResult && (isMemorizeMode || !isObjective) && target?.tagName !== "BUTTON") {
          event.preventDefault();
          saveDraft(currentSlot.id, { revealed: !currentSlot.revealed });
        }
        return;
      }
      if (event.key === "Enter") {
        if (target?.tagName === "BUTTON") return;
        event.preventDefault();
        if (isMemorizeMode || hasResult) {
          if (currentIndex + 1 < slots.length) {
            handleGoIndex(currentIndex + 1, true);
          } else {
            void handleCompleteRound();
          }
        } else if (isObjective) {
          void handleSubmitObjective();
        } else {
          saveDraft(currentSlot.id, { revealed: true });
        }
        return;
      }

      const upper = event.key.toUpperCase();

      // 答案已展开后，按 1-3 直达 3 档记忆自评（忘了 / 模糊 / 记住）
      if (isAnswerRevealed && currentResult !== "unknown" && ["1", "2", "3"].includes(event.key)) {
        event.preventDefault();
        void handleRateMemory(Number(event.key) as 1 | 2 | 3);
        return;
      }

      let optIdx = -1;
      if (["1", "2", "3", "4"].includes(event.key)) {
        optIdx = Number(event.key) - 1;
      } else if (["A", "B", "C", "D"].includes(upper)) {
        optIdx = upper.charCodeAt(0) - "A".charCodeAt(0);
      }
      if (optIdx >= 0 && !hasResult && !isMemorizeMode) {
        if (
          currentQuestion.questionType === "single_choice" &&
          displayedOptions[optIdx]
        ) {
          event.preventDefault();
          handleSelectAnswer({ kind: "single", choice: displayedOptions[optIdx].originalKey });
        } else if (
          currentQuestion.questionType === "multiple_choice" &&
          displayedOptions[optIdx]
        ) {
          event.preventDefault();
          handleToggleMulti(displayedOptions[optIdx].originalKey);
        } else if (
          currentQuestion.questionType === "true_false" &&
          (optIdx === 0 || optIdx === 1)
        ) {
          event.preventDefault();
          handleSelectAnswer({ kind: "true_false", value: optIdx === 0 });
        }
      }
    };

    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    viewport,
    sheetOpen,
    scratchpadOpen,
    editModalOpen,
    summaryOpen,
    currentQuestion,
    currentSlot,
    currentIndex,
    slots.length,
    isMemorizeMode,
    isObjective,
    isAnswerRevealed,
    hasResult,
    currentResult,
    displayedOptions,
    handleGoIndex,
    handleCompleteRound,
    handleToggleFavorite,
    handleSubmitObjective,
    handleRateMemory,
    handleUnknown,
    canUndo,
    handleUndo,
    handleSelectAnswer,
    handleToggleMulti,
    saveDraft,
  ]);

  // =========================================================================
  // 本轮完成结算页
  // =========================================================================
  if (summaryOpen) {
    let newlyLearnedThisRound = 0;
    for (const qid of initialUnseenIdsRef.current) {
      if ((questionMap[qid]?.state.attemptsCount ?? 0) > 0) {
        newlyLearnedThisRound += 1;
      }
    }
    const remainingUnseen = Math.max(
      0,
      (session.bankUnseenCount ?? 0) - newlyLearnedThisRound
    );
    const preferredExtra =
      session.extraBatchSize > 0 ? session.extraBatchSize : 20;
    const nextExtraBatch = Math.min(remainingUnseen, preferredExtra);

    return (
      <div className="qb-page" data-testid="qb-session-summary">
        <header className="subpage-topbar">
          <button
            type="button"
            className="subpage-topbar__back"
            onClick={onExit}
          >
            <ChevronLeft size={18} strokeWidth={2} aria-hidden="true" />
            <span>{session.bankName}</span>
          </button>
          <h1 className="subpage-topbar__title">本轮练习结算</h1>
          <div className="subpage-topbar__right" />
        </header>

        <section className="qb-summary-card tabular">
          <div className="qb-score-hero__val">
            {sessionStats.graded > 0 ? `${sessionStats.accuracy}%` : "已完成"}
          </div>
          <div className="qb-score-hero__sub">
            {PRACTICE_MODE_LABELS[session.mode]} · 已作答 {sessionStats.answered} 题 · 答对{" "}
            {sessionStats.correct} 题 · 答错 {sessionStats.wrong} 题 · 不会 {sessionStats.unknown} 题
            {sessionStats.retryCount > 0
              ? ` · 含 ${sessionStats.retryCount} 题本轮复测`
              : ""}
          </div>

          <div className="qb-kpi-strip">
            <div className="qb-kpi-card qb-kpi-card--canvas">
              <span className="qb-kpi-card__label">本轮题量</span>
              <span className="qb-kpi-card__val">{slots.length}</span>
            </div>
            <div className="qb-kpi-card qb-kpi-card--canvas">
              <span className="qb-kpi-card__label">答对</span>
              <span className="qb-kpi-card__val">{sessionStats.correct}</span>
            </div>
            <div className="qb-kpi-card qb-kpi-card--canvas">
              <span className="qb-kpi-card__label">待巩固</span>
              <span className="qb-kpi-card__val">
                {sessionStats.wrongQuestionIds.length}
              </span>
            </div>
          </div>

          <div className="qb-summary-actions">
            {session.mode === "ebbinghaus" &&
              nextExtraBatch > 0 &&
              onContinueExtraStudy && (
                <button
                  type="button"
                  className="qb-light-btn qb-light-btn--strong"
                  onClick={() => onContinueExtraStudy(nextExtraBatch)}
                  data-testid="qb-summary-extra-study-btn"
                >
                  <span>继续顺序加练（+{nextExtraBatch} 题）</span>
                  <ChevronRight size={14} strokeWidth={2} aria-hidden="true" />
                </button>
              )}
            {sessionStats.wrongQuestionIds.length > 0 && (
              <button
                type="button"
                className={
                  session.mode === "ebbinghaus" &&
                  nextExtraBatch > 0 &&
                  onContinueExtraStudy
                    ? "qb-light-btn"
                    : "qb-light-btn qb-light-btn--strong"
                }
                onClick={() => onRetryWrong(sessionStats.wrongQuestionIds)}
                data-testid="qb-summary-retry-wrong-btn"
              >
                <RotateCcw size={15} strokeWidth={2} aria-hidden="true" />
                <span>
                  重刷本轮错题（{sessionStats.wrongQuestionIds.length} 题）
                </span>
              </button>
            )}
            <button
              type="button"
              className="qb-light-btn"
              onClick={onExit}
              data-testid="qb-summary-back-btn"
            >
              <span>返回题库工作台</span>
              <ChevronRight size={14} strokeWidth={2} aria-hidden="true" />
            </button>
          </div>
        </section>

        {sessionStats.wrongQuestionIds.length > 0 && (
          <section className="qb-modal-stack">
            <div className="qb-section-head">
              <h2 className="qb-section-title">本轮错题与不会的题</h2>
            </div>
            <div className="qb-list-surface">
              {sessionStats.wrongQuestionIds.map((qid) => {
                const item = questionMap[qid];
                if (!item) return null;
                return (
                  <div key={qid} className="qb-search-row">
                    <div className="qb-search-row__meta">
                      <span className="qb-pill qb-pill--notice">
                        {getQuestionTypeDisplayLabel(item)}
                      </span>
                      {item.chapter && (
                        <span
                          className="qb-search-row__path"
                          title={item.chapter}
                        >
                          {item.chapter}
                        </span>
                      )}
                    </div>
                    <div className="qb-search-row__stem">{item.stem}</div>
                  </div>
                );
              })}
            </div>
          </section>
        )}
      </div>
    );
  }

  if (!currentQuestion || !currentSlot) {
    return null;
  }

  const progressPct =
    slots.length > 0
      ? Math.round((sessionStats.answered / slots.length) * 100)
      : 0;
  const displayKey = (key: string) =>
    displayedOptions.find((option) => option.originalKey.toUpperCase() === key.toUpperCase())?.displayKey ?? key;
  const expected = currentQuestion.answer;
  const expectedText = expected.kind === "single"
    ? displayKey(expected.choice)
    : expected.kind === "multiple"
      ? expected.choices.map(displayKey).sort().join("、")
      : formatQuestionAnswerText(expected);
  const draftText = currentDraft?.kind === "single"
    ? displayKey(currentDraft.choice)
    : currentDraft?.kind === "multiple"
      ? currentDraft.choices.map(displayKey).sort().join("、")
      : formatUserAnswerText(currentDraft ?? null);

  const isOptionCorrectKey = (origKey: string): boolean => {
    if (currentQuestion.answer.kind === "single") {
      return (
        currentQuestion.answer.choice.toUpperCase() === origKey.toUpperCase()
      );
    }
    if (currentQuestion.answer.kind === "multiple") {
      return currentQuestion.answer.choices
        .map((c) => c.toUpperCase())
        .includes(origKey.toUpperCase());
    }
    return false;
  };

  const isOptionSelectedKey = (origKey: string): boolean => {
    if (currentDraft?.kind === "single") {
      return currentDraft.choice.toUpperCase() === origKey.toUpperCase();
    }
    if (currentDraft?.kind === "multiple") {
      return currentDraft.choices
        .map((c) => c.toUpperCase())
        .includes(origKey.toUpperCase());
    }
    return false;
  };

  const blankCount = getExpectedBlankCount(currentQuestion);
  const blankValues =
    currentDraft?.kind === "fill_blank"
      ? currentDraft.values
      : Array.from({ length: blankCount }, () => "");

  const isLast = currentIndex + 1 >= slots.length;
  const undoButton = canUndo && (
    <button type="button" className="qb-light-btn qb-undo" disabled={submitting}
      onClick={() => void handleUndo()} data-testid="qb-undo-answer-btn" aria-keyshortcuts="Control+Z">
      <RotateCcw size={14} aria-hidden="true" />
      {hasResult ? "撤销作答" : "撤销上题"}
    </button>
  );

  const renderPrefsToggles = () => (
    <PracticePreferenceFields prefs={prefs} mode={session.mode} onChange={updatePref} />
  );

  const renderSheetCells = (closeDrawerOnSelect: boolean) => (
    <div className="qb-sheet-grid tabular">
      {slots.map((slot, idx) => {
        const state = slot.result ?? (hasAnswerDraft(slot.userAnswer) ? "draft" : null);
        const label = state === "draft" ? "有草稿" : state ? RESULT_LABELS[state] : "待作答";
        const cls = [
          "qb-sheet-cell",
          idx === currentIndex ? "is-current" : "",
          state ? `is-${state}` : "",
        ]
          .filter(Boolean)
          .join(" ");
        return (
          <button
            key={slot.id}
            type="button"
            className={cls}
            title={label}
            aria-label={`第 ${idx + 1} 题，${label}${slot.isRetry ? "，本轮复测" : ""}`}
            aria-current={idx === currentIndex ? "step" : undefined}
            disabled={submitting}
            onClick={() => {
              handleGoIndex(idx);
              if (closeDrawerOnSelect) setSheetOpen(false);
            }}
          >
            {idx + 1}
            {slot.isRetry && (
              <span className="qb-sheet-cell__flag" aria-hidden="true" />
            )}
          </button>
        );
      })}
    </div>
  );

  return (
    <div className="qb-session" data-testid="qb-practice-session">
      <header className="subpage-topbar">
        <button
          type="button"
          className="subpage-topbar__back"
          onClick={() => void handleExit()}
          disabled={submitting}
          data-testid="qb-practice-back-btn"
        >
          <ChevronLeft size={18} strokeWidth={2} aria-hidden="true" />
          <span>{session.bankName}</span>
        </button>

        <h1 className="subpage-topbar__title tabular">
          {PRACTICE_MODE_LABELS[session.mode]} · {currentIndex + 1}/
          {slots.length}
        </h1>

        <div className="subpage-topbar__right subpage-topbar__right--icons">
          <button
            type="button"
            className={`subpage-topbar__icon-btn${currentQuestion.state.isFavorite ? " is-active" : ""}`}
            onClick={() => void handleToggleFavorite()}
            disabled={submitting}
            aria-pressed={currentQuestion.state.isFavorite}
            aria-label={
              currentQuestion.state.isFavorite ? "取消收藏" : "加入收藏"
            }
            title={
              currentQuestion.state.isFavorite ? "取消收藏" : "加入收藏"
            }
            data-testid="qb-favorite-toggle-btn"
          >
            <Star
              size={18}
              strokeWidth={1.85}
              fill={currentQuestion.state.isFavorite ? "currentColor" : "none"}
              aria-hidden="true"
            />
          </button>

          <div className="qb-more-menu-wrap" ref={moreMenuRef}>
            <button
              type="button"
              className="subpage-topbar__icon-btn"
              disabled={submitting}
              onClick={() => {
                clearAutoNext();
                setMoreMenuOpen((v) => !v);
              }}
              aria-haspopup="menu"
              aria-expanded={moreMenuOpen}
              aria-label="更多题目操作"
              title="更多题目操作"
              data-testid="qb-session-more-btn"
            >
              <MoreHorizontal size={18} strokeWidth={2} aria-hidden="true" />
            </button>

            {moreMenuOpen && (
              <div className="qb-more-menu" role="menu">
                {isMemorizeMode && (
                  <button
                    type="button"
                    role="menuitem"
                    className="qb-more-menu__item"
                    onClick={() => {
                      setMemorizeMaskEnabled((v) => !v);
                      setMoreMenuOpen(false);
                    }}
                    data-testid="qb-memorize-mask-toggle"
                  >
                    {memorizeMaskEnabled ? (
                      <Eye size={14} strokeWidth={1.9} aria-hidden="true" />
                    ) : (
                      <EyeOff size={14} strokeWidth={1.9} aria-hidden="true" />
                    )}
                    <span>
                      {memorizeMaskEnabled ? "切为全展开速览" : "切为遮罩背题"}
                    </span>
                  </button>
                )}
                <button
                  type="button"
                  role="menuitem"
                  className="qb-more-menu__item"
                  onClick={() => {
                    clearAutoNext();
                    setMoreMenuOpen(false);
                    setEditModalOpen(true);
                  }}
                  data-testid="qb-edit-question-btn"
                >
                  <Pencil size={14} strokeWidth={1.9} aria-hidden="true" />
                  <span>编辑本题</span>
                </button>
              </div>
            )}
          </div>
        </div>
      </header>

      <div className="qb-session-progress" aria-hidden="true">
        <div
          className="qb-session-progress__fill"
          style={{ transform: `scaleX(${progressPct / 100})` }}
        />
      </div>

      <div className="qb-session-layout">
        <div className="qb-session-main">
          <article
            key={currentSlotKey}
            className="qb-question-card"
            data-testid="qb-question-card"
            onTouchStart={swipeHandlers.onTouchStart}
            onTouchEnd={swipeHandlers.onTouchEnd}
          >
            <div className="qb-question-head">
              <div className="qb-question-badges">
                <span className="qb-pill qb-pill--notice">
                  {getQuestionTypeDisplayLabel(currentQuestion)}
                </span>
                {currentSlot.isRetry && (
                  <span className="qb-pill qb-pill--notice">本轮复测</span>
                )}
                {currentQuestion.state.isWrong && (
                  <span className="qb-pill">
                    {currentQuestion.state.wrongReason === "unknown" ? "不会" : "错题本"}
                  </span>
                )}
              </div>
              <div className="qb-question-tools">
                {undoButton}
                <Scratchpad
                  book={scratchpads}
                  pageId={currentSlotKey}
                  open={scratchpadOpen}
                  disabled={submitting}
                  onOpen={() => {
                    clearAutoNext();
                    setMoreMenuOpen(false);
                    setScratchpadOpen(true);
                  }}
                  onClose={() => setScratchpadOpen(false)}
                />
              </div>
            </div>

            {(currentQuestion.chapter || currentQuestion.section) && (() => {
              const locationText = [
                currentQuestion.chapter,
                currentQuestion.section,
              ]
                .filter(Boolean)
                .join(" · ");
              return (
                <div
                  className="qb-question-context"
                  title={locationText}
                  data-testid="qb-question-context"
                >
                  {locationText}
                </div>
              );
            })()}

            <p ref={questionStemRef} tabIndex={-1} className="qb-question-stem" data-testid="qb-question-stem">
              {currentQuestion.stem}
            </p>

            {/* 1. 单选 / 多选 */}
            {(currentQuestion.questionType === "single_choice" ||
              currentQuestion.questionType === "multiple_choice") && (
              <div className="qb-options-list">
                {displayedOptions.map((opt) => {
                  const selected = isOptionSelectedKey(opt.originalKey);
                  const correct = isOptionCorrectKey(opt.originalKey);
                  const showJudged = isAnswerRevealed;
                  const cls = [
                    "qb-option-btn",
                    selected && !showJudged ? "is-selected" : "",
                    showJudged && correct ? "is-correct" : "",
                    showJudged && selected && !correct ? "is-wrong" : "",
                  ]
                    .filter(Boolean)
                    .join(" ");

                  return (
                    <button
                      key={opt.originalKey}
                      type="button"
                      className={cls}
                      aria-pressed={selected}
                      disabled={hasResult || isMemorizeMode || submitting}
                      onClick={() => {
                        if (currentQuestion.questionType === "single_choice") {
                          handleSelectAnswer({ kind: "single", choice: opt.originalKey });
                        } else {
                          handleToggleMulti(opt.originalKey);
                        }
                      }}
                      data-testid={`qb-option-${opt.originalKey}`}
                    >
                      <span className="qb-option-key">
                        {showJudged && correct ? (
                          <Check
                            size={14}
                            strokeWidth={2.4}
                            aria-hidden="true"
                          />
                        ) : (
                          opt.displayKey
                        )}
                      </span>
                      <span className="qb-option-text">{opt.text}</span>
                    </button>
                  );
                })}
              </div>
            )}

            {/* 2. 判断题 */}
            {currentQuestion.questionType === "true_false" && (
              <div className="qb-tf-grid">
                {[
                  { label: "正确", val: true, key: "T" },
                  { label: "错误", val: false, key: "F" },
                ].map((item) => {
                  const selected =
                    currentDraft?.kind === "true_false" &&
                    currentDraft.value === item.val;
                  const correct =
                    currentQuestion.answer.kind === "true_false" &&
                    currentQuestion.answer.value === item.val;
                  const showJudged = isAnswerRevealed;
                  const cls = [
                    "qb-option-btn",
                    selected && !showJudged ? "is-selected" : "",
                    showJudged && correct ? "is-correct" : "",
                    showJudged && selected && !correct ? "is-wrong" : "",
                  ]
                    .filter(Boolean)
                    .join(" ");
                  return (
                    <button
                      key={item.key}
                      type="button"
                      className={cls}
                      aria-pressed={selected}
                      disabled={hasResult || isMemorizeMode || submitting}
                      onClick={() => handleSelectAnswer({ kind: "true_false", value: item.val })}
                      data-testid={`qb-tf-${item.key}`}
                    >
                      <span className="qb-option-key">{item.key}</span>
                      <span className="qb-option-text">{item.label}</span>
                    </button>
                  );
                })}
              </div>
            )}

            {/* 3. 填空题 */}
            {currentQuestion.questionType === "fill_blank" &&
              !isMemorizeMode && (
                <div className="qb-blank-list">
                  {Array.from({ length: blankCount }, (_, idx) => (
                    <div key={idx} className="qb-blank-item">
                      {blankCount > 1 && (
                        <label className="qb-blank-label">
                          第 {idx + 1} 空
                        </label>
                      )}
                      <input
                        type="text"
                        className="qb-input"
                        disabled={hasResult || submitting}
                        placeholder={`输入第 ${idx + 1} 空答案`}
                        value={blankValues[idx] ?? ""}
                        onChange={(e) => handleChangeBlank(idx, e.target.value)}
                        data-testid={`qb-blank-input-${idx}`}
                      />
                    </div>
                  ))}
                </div>
              )}

            {/* 4. 简答 / 计算综合题草稿框 */}
            {!isObjective && !isMemorizeMode && (
              <textarea
                className="qb-textarea"
                placeholder="可先在脑海回忆要点或在此写下简要思路，再点击下方展开参考答案自评"
                value={currentDraft?.kind === "text" ? currentDraft.text : ""}
                disabled={hasResult || submitting}
                onChange={(e) => handleSelectAnswer({ kind: "text", text: e.target.value })}
              />
            )}

            {!isAnswerRevealed && (
              <div className="qb-answer-actions">
                <button
                  type="button"
                  className="qb-unknown"
                  disabled={submitting}
                  onClick={() => void handleUnknown()}
                  data-testid="qb-mark-unknown-btn"
                >
                  <CircleHelp size={18} strokeWidth={1.8} aria-hidden="true" />
                  <span>不会</span>
                  <span className="qb-unknown__hint">
                    {currentSlot.isRetry || currentQuestion.state.isWrong
                      ? "查看答案与解析"
                      : currentQuestion.explanation ? "看解析并加入错题本" : "看答案并加入错题本"}
                  </span>
                  <ChevronRight size={14} aria-hidden="true" />
                </button>
                {hasAnswerDraft(currentDraft) && (
                  <button
                    type="button"
                    className="qb-light-btn"
                    disabled={submitting}
                    onClick={() => saveDraft(currentSlot.id, { userAnswer: null })}
                  >
                    清除草稿
                  </button>
                )}
              </div>
            )}

            {/* 遮罩背题 / 主观题展开按钮 */}
            {!isAnswerRevealed && (isMemorizeMode || !isObjective) && (
              <button
                type="button"
                className="qb-mask-reveal"
                disabled={submitting}
                onClick={() => saveDraft(currentSlot.id, { revealed: true })}
                data-testid="qb-reveal-answer-btn"
              >
                <Eye size={16} strokeWidth={1.9} aria-hidden="true" />
                <span>
                  {isMemorizeMode
                    ? "点击或按空格键展开答案与解析"
                    : "查看参考答案与解析并自评"}
                </span>
              </button>
            )}

            {/* 答案与解析区 */}
            {isAnswerRevealed && (
              <div className="qb-answer-box" data-testid="qb-answer-box">
                {currentResult && (
                  <div className="qb-answer-box__status" role="status">
                    <span
                      className={`qb-answer-box__verdict${currentResult === "wrong" ? " is-wrong" : ""}`}
                    >
                      {RESULT_LABELS[currentResult]}
                    </span>
                    <span className="qb-answer-box__hint">
                      {currentSlot.isRetry ? "本轮复测" : currentResult === "unknown" ? "已加入错题本" : "已安排复习"}
                    </span>
                  </div>
                )}

                {hasResult && currentResult !== "unknown" && hasAnswerDraft(currentDraft) && (
                  <div className="qb-answer-box__block">
                    <span className="qb-answer-box__label">我的作答</span>
                    <div className="qb-answer-box__body">{draftText}</div>
                  </div>
                )}

                <div className="qb-answer-box__block">
                  <span className="qb-answer-box__label">参考答案</span>
                  <div className="qb-answer-box__body">{expectedText}</div>
                </div>

                {currentQuestion.explanation && (
                  <div className="qb-answer-box__block">
                    <span className="qb-answer-box__label">解析</span>
                    <div className="qb-answer-box__body">
                      {currentQuestion.explanation}
                    </div>
                  </div>
                )}

                <div className="qb-inline-actions">
                  {currentSlot.canOverrideCorrect && (
                    <button
                      type="button"
                      className="qb-light-btn"
                      disabled={submitting}
                      onClick={() => void handleRateMemory(3, true)}
                      data-testid="qb-override-correct-btn"
                    >
                      <Check size={14} strokeWidth={2} aria-hidden="true" />
                      <span>我答对了（纠偏）</span>
                    </button>
                  )}
                  {currentQuestion.state.isWrong && currentResult !== "unknown" && (
                    <button
                      type="button"
                      className="qb-light-btn"
                      disabled={submitting}
                      onClick={() => void handleRemoveFromWrong()}
                    >
                      <span>移出错题本</span>
                    </button>
                  )}
                </div>

                {currentResult !== "unknown" && (
                  <div className="qb-answer-box__block">
                    <span className="qb-answer-box__label">
                      {!isObjective || isMemorizeMode
                        ? "记忆自评"
                        : "调整记忆难度"}
                    </span>
                    <div className="qb-srs-bar" role="group" aria-label="记忆自评">
                      <button type="button" className="qb-srs-btn" disabled={submitting}
                        onClick={() => void handleUnknown()} data-testid="qb-srs-unknown">
                        <span className="qb-srs-btn__title">不会</span>
                      </button>
                      {MEMORY_RATINGS.map((item) => {
                        const active = currentSlot.ratedValue === item.rating;
                        return (
                          <button
                            key={item.rating}
                            type="button"
                            aria-pressed={active}
                            disabled={submitting}
                            className={`qb-srs-btn${active ? " is-active" : ""}`}
                            onClick={() => void handleRateMemory(item.rating)}
                            data-testid={`qb-srs-rate-${item.rating}`}
                          >
                            <span className="qb-srs-btn__title">
                              {item.label}
                            </span>
                          </button>
                        );
                      })}
                    </div>
                  </div>
                )}
              </div>
            )}

            {/* 单题折叠个人笔记 */}
            <div className="qb-note-panel">
              <button
                type="button"
                className="qb-note-toggle"
                onClick={() => setNoteOpen((v) => !v)}
              >
                <span className="qb-note-toggle__lead">
                  <NotebookPen
                    size={14}
                    strokeWidth={1.9}
                    aria-hidden="true"
                  />
                  <span>
                    {currentQuestion.userNote
                      ? "个人笔记（已记录）"
                      : "添加个人笔记"}
                  </span>
                </span>
                <span>{noteOpen ? "收起" : "展开"}</span>
              </button>
              {noteOpen && (
                <>
                  <textarea
                    className="qb-textarea qb-textarea--compact"
                    placeholder="记录这道题的易错陷阱或记忆口诀（支持全库搜题检索）"
                    value={noteDraft}
                    onChange={(e) => setNoteDraft(e.target.value)}
                  />
                  <div className="qb-note-actions">
                    <button
                      type="button"
                      className="qb-light-btn"
                      disabled={savingNote}
                      onClick={() => void handleSaveNote()}
                    >
                      {savingNote ? "保存中..." : "保存笔记"}
                    </button>
                  </div>
                </>
              )}
            </div>
          </article>

          <p className="qb-kbd-hint">
            1–4 或 A–D 选择 · 0 不会 · 展开后 1–3 自评 · Ctrl+Z 撤销 · ← → 切题
          </p>
        </div>

        {/* 桌面宽屏右侧常驻答题卡与偏好面板 */}
        <aside
          className="qb-side-panel"
          aria-label="答题卡与刷题统计"
          data-testid="qb-desktop-side-panel"
        >
          <div className="qb-side-stats tabular">
            <div className="qb-side-stat">
              <span className="qb-side-stat__val">
                {sessionStats.answered}/{slots.length}
              </span>
              <span className="qb-side-stat__label">已答</span>
            </div>
            <div className="qb-side-stat">
              <span className="qb-side-stat__val">{sessionStats.correct}</span>
              <span className="qb-side-stat__label">答对</span>
            </div>
            <div className="qb-side-stat">
              <span className="qb-side-stat__val">
                {sessionStats.graded > 0 ? `${sessionStats.accuracy}%` : "--"}
              </span>
              <span className="qb-side-stat__label">正确率</span>
            </div>
          </div>

          {renderPrefsToggles()}

          <div className="qb-side-sheet-wrap">
            <span className="qb-section-title">答题卡（点题号直达）</span>
            {renderSheetCells(false)}
          </div>
        </aside>
      </div>

      {/* 底部固定单手操作条 */}
      <div className="qb-bottom-dock">
        <div className="qb-bottom-dock__inner">
          <button
            type="button"
            className="qb-dock-btn"
            disabled={currentIndex <= 0 || submitting}
            onClick={() => handleGoIndex(currentIndex - 1)}
            data-testid="qb-prev-btn"
          >
            <ChevronLeft size={16} strokeWidth={2} aria-hidden="true" />
            <span>上一题</span>
          </button>

          <button
            type="button"
            className="qb-dock-btn qb-dock-sheet-trigger tabular"
            disabled={submitting}
            onClick={() => {
              clearAutoNext();
              setSheetOpen(true);
            }}
            data-testid="qb-answer-sheet-btn"
          >
            <LayoutGrid size={15} strokeWidth={1.9} aria-hidden="true" />
            <span>
              {currentIndex + 1}/{slots.length}
            </span>
          </button>

          {autoNextPending ? (
            <button
              type="button"
              className="qb-dock-btn qb-dock-btn--primary qb-dock-btn--auto-next"
              onClick={clearAutoNext}
              data-testid="qb-auto-next-hold-btn"
            >
              <span className="qb-dock-btn__fill" aria-hidden="true" />
              <span className="qb-dock-btn__label">点此停留</span>
            </button>
          ) : !isMemorizeMode &&
          isObjective &&
          !hasResult &&
          !isInstantSingleOrTf ? (
            <button
              type="button"
              className="qb-dock-btn qb-dock-btn--primary"
              disabled={submitting}
              onClick={() => void handleSubmitObjective()}
              data-testid="qb-submit-answer-btn"
            >
              <span>{submitting ? "判分中..." : "提交答案"}</span>
            </button>
          ) : (
            <button
              type="button"
              className="qb-dock-btn qb-dock-btn--primary"
              disabled={submitting}
              onClick={() => {
                if (isLast) {
                  void handleCompleteRound();
                } else {
                  handleGoIndex(currentIndex + 1);
                }
              }}
              data-testid="qb-next-btn"
            >
              <span>{isLast ? "完成结算" : "下一题"}</span>
              {!isLast && (
                <ChevronRight size={16} strokeWidth={2} aria-hidden="true" />
              )}
            </button>
          )}
        </div>
      </div>

      {/* 移动端 / 窄屏答题卡与刷题偏好抽屉 */}
      <ModalSheet
        open={sheetOpen}
        onClose={() => setSheetOpen(false)}
        labelledBy="qb-sheet-title"
        panelTestId="qb-answer-sheet-modal"
        variant={viewport === "mobile" ? "sheet" : "dialog"}
      >
        <div className="shared-modal__head">
          <div className="shared-modal__head-text">
            <h2 id="qb-sheet-title" className="shared-modal__title">
              答题卡与刷题偏好（共 {slots.length} 题）
            </h2>
            <p className="shared-modal__subtitle tabular">
              已答 {sessionStats.answered} 题 · 正确率{" "}
              {sessionStats.graded > 0 ? `${sessionStats.accuracy}%` : "--"}
              {sessionStats.unknown > 0 ? ` · 不会 ${sessionStats.unknown} 题` : ""}
              （支持题面左右滑动切题）
            </p>
          </div>
          <button
            type="button"
            className="shared-modal__close"
            onClick={() => setSheetOpen(false)}
            aria-label="关闭答题卡"
          >
            <X size={18} strokeWidth={1.9} aria-hidden="true" />
          </button>
        </div>

        <div className="shared-modal__scroll">
          <div className="qb-modal-stack">
            {renderPrefsToggles()}
            {renderSheetCells(true)}
          </div>
        </div>
      </ModalSheet>

      {/* 单题就地编辑 / 删除弹窗 */}
      <QuestionEditModal
        open={editModalOpen}
        question={currentQuestion}
        onClose={() => setEditModalOpen(false)}
        onSaved={(updated) => {
          setQuestionMap((prev) => ({ ...prev, [updated.id]: updated }));
          onDataMutated();
          onNotice("已原地保存题目修改", "info");
        }}
        onDeleted={(deletedId) => {
          onDataMutated();
          const remaining = slotsRef.current.filter((slot) => {
            if (slot.questionId !== deletedId) return true;
            unsavedDrafts.current.delete(slot.id);
            return false;
          });
          if (remaining.length === 0) {
            onNotice("已删除本题，本轮已无剩余题目", "info");
            onExit();
            return;
          }
          replaceSlots(remaining);
          handleGoIndex(currentIndex);
          onNotice("已从题库删除本题", "info");
        }}
      />

      {/* 每日计划跨天自动归档提示弹窗 */}
      <ModalSheet
        open={dailyExpiredOpen}
        onClose={() => {
          onDataMutated();
          onExit();
        }}
        disableDismiss
        labelledBy="qb-daily-expired-title"
        panelTestId="qb-daily-expired-modal"
        variant={viewport === "mobile" ? "sheet" : "dialog"}
      >
        <div className="shared-modal__head">
          <div className="shared-modal__head-text">
            <h2 id="qb-daily-expired-title" className="shared-modal__title">
              昨日学习时间已到
            </h2>
            <p className="shared-modal__subtitle">
              本轮每日练习已随跨天自动归档，你已完成题目的进度与笔记均已安全保存。
            </p>
          </div>
        </div>
        <div className="shared-modal__actions">
          <button
            type="button"
            className="btn-primary"
            data-testid="qb-daily-expired-confirm"
            onClick={() => {
              setDailyExpiredOpen(false);
              onDataMutated();
              onExit();
            }}
          >
            查看今日计划
          </button>
        </div>
      </ModalSheet>
    </div>
  );
}
