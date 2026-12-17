import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Check,
  ChevronLeft,
  ChevronRight,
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
import { useViewportMode } from "../../platform/viewport";
import { registerBackLayer } from "../../shared/backStack";
import { ModalSheet } from "../../shared/ModalSheet";
import {
  rateQuestionMemory,
  removeQuestionFromWrong,
  submitPracticeAnswer,
  toggleQuestionFavorite,
  updatePracticeCursor,
  updateQuestionNote,
} from "./api";
import {
  readPracticePreferences,
  writePracticePreferences,
  type PracticePreferences,
} from "./practicePrefs";
import { QuestionEditModal } from "./QuestionEditModal";
import {
  formatQuestionAnswerText,
  getQuestionTypeDisplayLabel,
  isObjectiveType,
  PRACTICE_MODE_LABELS,
  type PracticeSessionDetail,
  type QuestionItem,
  type QuestionOption,
  type QuestionStateView,
  type RatingIntervalPreview,
  type SrsBaseSnapshot,
  type SubmitAnswerResult,
  type UserAnswer,
} from "./types";
import { useSwipeNavigation } from "./useSwipeNavigation";

interface PracticeSessionViewProps {
  session: PracticeSessionDetail;
  onExit: () => void;
  onNotice: (message: string, tone: "info" | "error") => void;
  onDataMutated: () => void;
}

interface PracticeSlot {
  slotKey: string;
  questionId: string;
  originIndex: number;
  isRetry: boolean;
}

function resolveOriginCursorIndex(
  slots: readonly PracticeSlot[],
  currentIndex: number,
  maxOriginIndex: number
): number {
  const safeMax = Math.max(0, maxOriginIndex);
  if (slots.length === 0) return 0;
  const clamped = Math.max(0, Math.min(slots.length - 1, currentIndex));
  for (let i = clamped; i >= 0; i -= 1) {
    if (!slots[i].isRetry) {
      return Math.min(slots[i].originIndex, safeMax);
    }
  }
  return Math.min(slots[clamped].originIndex, safeMax);
}

interface LocalQuestionFeedback {
  submitted: boolean;
  isCorrect: boolean | null;
  canOverrideCorrect: boolean;
  nextReviewHint: string | null;
  ratedValue: number | null;
  ratingPreviews: RatingIntervalPreview[];
  preRateSnapshot: SrsBaseSnapshot | null;
  reviewLogId: number | null;
}

function toSrsBaseSnapshot(state: QuestionStateView): SrsBaseSnapshot {
  return {
    stage: state.srsStage,
    ease: state.srsEase,
    intervalMinutes: state.srsIntervalMinutes,
    consecutiveCorrect: state.consecutiveCorrect,
    isWrong: state.isWrong,
  };
}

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

const DEFAULT_RATING_PREVIEWS: RatingIntervalPreview[] = [
  { rating: 1, label: "忘了", intervalText: "10 分钟后" },
  { rating: 2, label: "模糊", intervalText: "12 小时后" },
  { rating: 3, label: "记住", intervalText: "1 天后" },
];

export function PracticeSessionView({
  session,
  onExit,
  onNotice,
  onDataMutated,
}: PracticeSessionViewProps) {
  const viewport = useViewportMode();

  // 题目真相源字典 + 槽位队列（支持本轮错题再现）
  const [questionMap, setQuestionMap] = useState<Record<string, QuestionItem>>(
    () => {
      const map: Record<string, QuestionItem> = {};
      for (const q of session.questions) map[q.id] = q;
      return map;
    }
  );
  const [slots, setSlots] = useState<PracticeSlot[]>(() =>
    session.questions.map((q, idx) => ({
      slotKey: q.id,
      questionId: q.id,
      originIndex: idx,
      isRetry: false,
    }))
  );
  const [currentIndex, setCurrentIndex] = useState<number>(
    Math.min(session.currentIndex, Math.max(0, session.questions.length - 1))
  );

  // 刷题心流偏好（持久化于 localStorage）
  const [prefs, setPrefs] = useState<PracticePreferences>(() =>
    readPracticePreferences()
  );

  // 按槽位键存储的作答草稿与提交反馈
  const [draftAnswers, setDraftAnswers] = useState<Record<string, UserAnswer>>(
    {}
  );
  const [feedbackMap, setFeedbackMap] = useState<
    Record<string, LocalQuestionFeedback>
  >({});

  // 背题模式：遮罩回忆 / 全展开速览
  const isMemorizeMode = session.mode === "memorize";
  const [memorizeMaskEnabled, setMemorizeMaskEnabled] = useState(true);
  const [revealedSlotKeys, setRevealedSlotKeys] = useState<
    Record<string, boolean>
  >({});

  // 本轮完成结算态
  const [summaryOpen, setSummaryOpen] = useState(false);

  // 自动下一题状态与计时器
  const [autoNextPending, setAutoNextPending] = useState(false);
  const autoNextTimerRef = useRef<number | null>(null);

  // 答题卡抽屉、顶栏更多菜单、客观题难度微调折叠、就地编辑弹窗与单题笔记
  const [sheetOpen, setSheetOpen] = useState(false);
  const [moreMenuOpen, setMoreMenuOpen] = useState(false);
  const [srsAdjustExpanded, setSrsAdjustExpanded] = useState(false);
  const [editModalOpen, setEditModalOpen] = useState(false);
  const [noteOpen, setNoteOpen] = useState(false);
  const [noteDraft, setNoteDraft] = useState("");
  const [savingNote, setSavingNote] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const moreMenuRef = useRef<HTMLDivElement | null>(null);

  const clearAutoNext = useCallback(() => {
    if (autoNextTimerRef.current !== null) {
      window.clearTimeout(autoNextTimerRef.current);
      autoNextTimerRef.current = null;
    }
    setAutoNextPending(false);
  }, []);

  useEffect(() => {
    return () => {
      if (autoNextTimerRef.current !== null) {
        window.clearTimeout(autoNextTimerRef.current);
      }
    };
  }, []);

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
      if (key === "autoNextOnCorrect" && !value) {
        clearAutoNext();
      }
    },
    [clearAutoNext]
  );

  const currentSlot = slots[currentIndex];
  const currentQuestion = currentSlot
    ? questionMap[currentSlot.questionId]
    : undefined;
  const currentSlotKey = currentSlot?.slotKey ?? "";
  const currentFeedback = currentSlotKey
    ? feedbackMap[currentSlotKey]
    : undefined;
  const currentDraft = currentSlotKey
    ? draftAnswers[currentSlotKey]
    : undefined;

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
        currentFeedback?.submitted ||
          (isMemorizeMode && !memorizeMaskEnabled) ||
          revealedSlotKeys[currentSlotKey]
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
    let retryCount = 0;
    const wrongQuestionIdSet = new Set<string>();

    for (const slot of slots) {
      if (slot.isRetry) retryCount += 1;
      const fb = feedbackMap[slot.slotKey];
      if (!fb?.submitted) continue;
      answered += 1;
      if (fb.isCorrect === true) {
        correct += 1;
      } else if (fb.isCorrect === false) {
        wrong += 1;
        wrongQuestionIdSet.add(slot.questionId);
      }
    }
    const accuracy = answered > 0 ? Math.round((correct / answered) * 100) : 0;
    return {
      answered,
      correct,
      wrong,
      retryCount,
      accuracy,
      wrongQuestionIds: Array.from(wrongQuestionIdSet),
    };
  }, [slots, feedbackMap]);

  // 同步当前题笔记内容与折叠态
  useEffect(() => {
    setSrsAdjustExpanded(false);
    setMoreMenuOpen(false);
    if (!currentQuestion) return;
    setNoteDraft(currentQuestion.userNote ?? "");
    setNoteOpen(Boolean(currentQuestion.userNote));
  }, [currentSlotKey, currentQuestion?.id]);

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

  // 接入 Android / 浏览器历史返回栈
  const onExitRef = useRef(onExit);
  onExitRef.current = onExit;
  const currentIndexRef = useRef(currentIndex);
  currentIndexRef.current = currentIndex;
  const slotsRef = useRef(slots);
  slotsRef.current = slots;

  useEffect(() => {
    const layer = registerBackLayer(() => {
      clearAutoNext();
      const originIdx = resolveOriginCursorIndex(
        slotsRef.current,
        currentIndexRef.current,
        session.questions.length - 1
      );
      void updatePracticeCursor(session.id, originIdx, false);
      onExitRef.current();
    });
    return () => {
      layer.unregister();
    };
  }, [session.id, session.questions.length, clearAutoNext]);

  // 切题自动持久化原始队列断点游标（避免本轮错题再现插队导致下标错位）
  useEffect(() => {
    if (summaryOpen) return;
    const originIdx = resolveOriginCursorIndex(
      slots,
      currentIndex,
      session.questions.length - 1
    );
    void updatePracticeCursor(session.id, originIdx, false);
  }, [session.id, session.questions.length, slots, currentIndex, summaryOpen]);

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

  const handleGoIndex = useCallback(
    (nextIndex: number) => {
      clearAutoNext();
      const clamped = Math.max(0, Math.min(slots.length - 1, nextIndex));
      setCurrentIndex(clamped);
    },
    [slots.length, clearAutoNext]
  );

  // 在艾宾浩斯复习与错题本模式下，将本轮答错/忘了的题在 4 题后（或队尾）再现一次以强化记忆
  const enqueueInSessionRetry = useCallback(
    (questionId: string, afterIndex: number) => {
      if (
        !prefs.requeueWrongInSession ||
        (session.mode !== "ebbinghaus" && session.mode !== "wrong")
      ) {
        return;
      }
      const retryKey = `${questionId}::retry`;
      setSlots((prev) => {
        if (prev.some((s) => s.slotKey === retryKey)) {
          return prev;
        }
        const insertAt = Math.min(prev.length, afterIndex + 4);
        const originIndex = prev[afterIndex]?.originIndex ?? 0;
        const next = [...prev];
        next.splice(insertAt, 0, {
          slotKey: retryKey,
          questionId,
          originIndex,
          isRetry: true,
        });
        return next;
      });
    },
    [prefs.requeueWrongInSession, session.mode]
  );

  const scheduleAutoNextIfNeeded = useCallback(
    (fromIndex: number, totalLen: number) => {
      if (!prefs.autoNextOnCorrect || isMemorizeMode) return;
      if (fromIndex + 1 >= totalLen) return;
      clearAutoNext();
      setAutoNextPending(true);
      autoNextTimerRef.current = window.setTimeout(() => {
        autoNextTimerRef.current = null;
        setAutoNextPending(false);
        setCurrentIndex((cur) =>
          cur === fromIndex && cur + 1 < totalLen ? cur + 1 : cur
        );
      }, 450);
    },
    [prefs.autoNextOnCorrect, isMemorizeMode, clearAutoNext]
  );

  const handleSubmitObjective = useCallback(
    async (explicitAnswer?: UserAnswer) => {
      if (
        !currentQuestion ||
        !currentSlot ||
        submitting ||
        currentFeedback?.submitted
      ) {
        return;
      }
      const answerToSubmit = explicitAnswer ?? currentDraft;
      if (!answerToSubmit) {
        onNotice("请先选择或填写你的答案", "error");
        return;
      }
      if (
        answerToSubmit.kind === "multiple" &&
        answerToSubmit.choices.length === 0
      ) {
        onNotice("请至少勾选一个选项", "error");
        return;
      }
      if (
        answerToSubmit.kind === "fill_blank" &&
        !answerToSubmit.values.some((v) => v.trim())
      ) {
        onNotice("请先填写答案内容", "error");
        return;
      }

      const slotKeyAtSubmit = currentSlot.slotKey;
      const indexAtSubmit = currentIndex;
      const totalAtSubmit = slots.length;
      const preRateSnapshot = toSrsBaseSnapshot(currentQuestion.state);
      const fallbackPreviews =
        currentQuestion.ratingPreviews && currentQuestion.ratingPreviews.length > 0
          ? currentQuestion.ratingPreviews
          : DEFAULT_RATING_PREVIEWS;

      setSubmitting(true);
      try {
        const res = await submitPracticeAnswer({
          sessionId: session.id,
          questionId: currentQuestion.id,
          sourceMode: session.mode,
          userAnswer: answerToSubmit,
        });
        if (res.ok && res.data) {
          const data: SubmitAnswerResult = res.data;
          patchQuestion(currentQuestion.id, (q) => ({
            ...q,
            state: data.state,
          }));
          setFeedbackMap((prev) => ({
            ...prev,
            [slotKeyAtSubmit]: {
              submitted: true,
              isCorrect: data.isCorrect,
              canOverrideCorrect: data.canOverrideCorrect,
              nextReviewHint: data.nextReviewHint,
              ratedValue: data.isCorrect ? 3 : 1,
              ratingPreviews:
                data.ratingPreviews.length > 0
                  ? data.ratingPreviews
                  : fallbackPreviews,
              preRateSnapshot,
              reviewLogId: data.reviewLogId ?? null,
            },
          }));
          onDataMutated();
          if (data.isCorrect) {
            scheduleAutoNextIfNeeded(indexAtSubmit, totalAtSubmit);
          } else {
            enqueueInSessionRetry(currentQuestion.id, indexAtSubmit);
          }
        } else {
          onNotice(res.message || "提交答案失败", "error");
        }
      } finally {
        setSubmitting(false);
      }
    },
    [
      currentQuestion,
      currentSlot,
      currentIndex,
      slots.length,
      submitting,
      currentFeedback?.submitted,
      currentDraft,
      session.id,
      session.mode,
      patchQuestion,
      onDataMutated,
      onNotice,
      scheduleAutoNextIfNeeded,
      enqueueInSessionRetry,
    ]
  );

  const handleSelectSingle = useCallback(
    (originalKey: string) => {
      if (
        !currentQuestion ||
        !currentSlot ||
        currentFeedback?.submitted ||
        isMemorizeMode
      ) {
        return;
      }
      const ans: UserAnswer = { kind: "single", choice: originalKey };
      setDraftAnswers((prev) => ({ ...prev, [currentSlot.slotKey]: ans }));
      if (prefs.instantJudgeSingle) {
        void handleSubmitObjective(ans);
      }
    },
    [
      currentQuestion,
      currentSlot,
      currentFeedback?.submitted,
      isMemorizeMode,
      prefs.instantJudgeSingle,
      handleSubmitObjective,
    ]
  );

  const handleToggleMulti = useCallback(
    (originalKey: string) => {
      if (
        !currentQuestion ||
        !currentSlot ||
        currentFeedback?.submitted ||
        isMemorizeMode
      ) {
        return;
      }
      setDraftAnswers((prev) => {
        const cur = prev[currentSlot.slotKey];
        const list = cur?.kind === "multiple" ? cur.choices : [];
        const next = list.includes(originalKey)
          ? list.filter((x) => x !== originalKey)
          : [...list, originalKey].sort();
        return {
          ...prev,
          [currentSlot.slotKey]: { kind: "multiple", choices: next },
        };
      });
    },
    [currentQuestion, currentSlot, currentFeedback?.submitted, isMemorizeMode]
  );

  const handleSelectTf = useCallback(
    (value: boolean) => {
      if (
        !currentQuestion ||
        !currentSlot ||
        currentFeedback?.submitted ||
        isMemorizeMode
      ) {
        return;
      }
      const ans: UserAnswer = { kind: "true_false", value };
      setDraftAnswers((prev) => ({ ...prev, [currentSlot.slotKey]: ans }));
      if (prefs.instantJudgeSingle) {
        void handleSubmitObjective(ans);
      }
    },
    [
      currentQuestion,
      currentSlot,
      currentFeedback?.submitted,
      isMemorizeMode,
      prefs.instantJudgeSingle,
      handleSubmitObjective,
    ]
  );

  const handleChangeBlank = useCallback(
    (slotIndex: number, text: string) => {
      if (
        !currentQuestion ||
        !currentSlot ||
        currentFeedback?.submitted ||
        isMemorizeMode
      ) {
        return;
      }
      const count = getExpectedBlankCount(currentQuestion);
      setDraftAnswers((prev) => {
        const cur = prev[currentSlot.slotKey];
        const values =
          cur?.kind === "fill_blank"
            ? [...cur.values]
            : Array.from({ length: count }, () => "");
        while (values.length < count) values.push("");
        values[slotIndex] = text;
        return {
          ...prev,
          [currentSlot.slotKey]: { kind: "fill_blank", values },
        };
      });
    },
    [currentQuestion, currentSlot, currentFeedback?.submitted, isMemorizeMode]
  );

  const handleRateMemory = useCallback(
    async (rating: 1 | 2 | 3 | 4, overrideAsCorrect = false) => {
      if (!currentQuestion || !currentSlot || submitting) return;
      clearAutoNext();
      const slotKeyAtRate = currentSlot.slotKey;
      const indexAtRate = currentIndex;
      const existingFeedback = feedbackMap[slotKeyAtRate];
      const isAdjustment = Boolean(existingFeedback?.submitted);
      const preRateSnapshot =
        existingFeedback?.preRateSnapshot ??
        toSrsBaseSnapshot(currentQuestion.state);
      const replaceLogId = isAdjustment
        ? (existingFeedback?.reviewLogId ?? undefined)
        : undefined;
      const fallbackPreviews =
        existingFeedback?.ratingPreviews ??
        (currentQuestion.ratingPreviews && currentQuestion.ratingPreviews.length > 0
          ? currentQuestion.ratingPreviews
          : DEFAULT_RATING_PREVIEWS);

      setSubmitting(true);
      try {
        const res = await rateQuestionMemory({
          sessionId: session.id,
          questionId: currentQuestion.id,
          sourceMode: session.mode,
          rating,
          overrideAsCorrect,
          baseSnapshot: isAdjustment ? preRateSnapshot : undefined,
          replaceLogId,
        });
        if (res.ok && res.data) {
          patchQuestion(currentQuestion.id, (q) => ({
            ...q,
            state: res.data!.state,
          }));
          setFeedbackMap((prev) => {
            const old = prev[slotKeyAtRate];
            const nextPreviews =
              res.data!.ratingPreviews && res.data!.ratingPreviews.length > 0
                ? res.data!.ratingPreviews
                : old?.ratingPreviews ?? fallbackPreviews;
            return {
              ...prev,
              [slotKeyAtRate]: {
                submitted: true,
                isCorrect: overrideAsCorrect
                  ? true
                  : isObjective && !isMemorizeMode && old?.isCorrect != null
                    ? old.isCorrect
                    : rating >= 3,
                canOverrideCorrect: false,
                nextReviewHint: res.data!.nextReviewHint,
                ratedValue: rating,
                ratingPreviews: nextPreviews,
                preRateSnapshot: old?.preRateSnapshot ?? preRateSnapshot,
                reviewLogId:
                  res.data!.reviewLogId ?? old?.reviewLogId ?? null,
              },
            };
          });
          onDataMutated();
          if (rating === 1) {
            enqueueInSessionRetry(currentQuestion.id, indexAtRate);
          }
          if (overrideAsCorrect) {
            onNotice("已按「我答对了」纠偏并更新记忆曲线", "info");
          } else if (
            !isAdjustment &&
            (!isObjective || isMemorizeMode) &&
            prefs.autoNextOnRate
          ) {
            const totalAfter =
              rating === 1 &&
              prefs.requeueWrongInSession &&
              (session.mode === "ebbinghaus" || session.mode === "wrong")
                ? slots.length + 1
                : slots.length;
            if (indexAtRate + 1 < totalAfter) {
              clearAutoNext();
              autoNextTimerRef.current = window.setTimeout(() => {
                autoNextTimerRef.current = null;
                setCurrentIndex((cur) =>
                  cur === indexAtRate ? cur + 1 : cur
                );
              }, 220);
            } else {
              onNotice("已记录最后一题记忆自评，可点击下方「完成结算」", "info");
            }
          }
        } else {
          onNotice(res.message || "记录记忆反馈失败", "error");
        }
      } finally {
        setSubmitting(false);
      }
    },
    [
      currentQuestion,
      currentSlot,
      currentIndex,
      feedbackMap,
      slots.length,
      isObjective,
      isMemorizeMode,
      prefs.autoNextOnRate,
      prefs.requeueWrongInSession,
      submitting,
      clearAutoNext,
      session.id,
      session.mode,
      patchQuestion,
      onDataMutated,
      onNotice,
      enqueueInSessionRetry,
    ]
  );

  const handleToggleFavorite = useCallback(async () => {
    if (!currentQuestion) return;
    const res = await toggleQuestionFavorite(currentQuestion.id);
    if (res.ok && res.data) {
      patchQuestion(currentQuestion.id, (q) => ({
        ...q,
        state: res.data!,
      }));
      onDataMutated();
      onNotice(res.message || "已更新收藏", "info");
    }
  }, [currentQuestion, patchQuestion, onDataMutated, onNotice]);

  const handleRemoveFromWrong = useCallback(async () => {
    if (!currentQuestion) return;
    const res = await removeQuestionFromWrong(currentQuestion.id);
    if (res.ok && res.data) {
      patchQuestion(currentQuestion.id, (q) => ({
        ...q,
        state: res.data!,
      }));
      onDataMutated();
      onNotice("已从错题本移出", "info");
    }
  }, [currentQuestion, patchQuestion, onDataMutated, onNotice]);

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

  const handleCompleteRound = useCallback(() => {
    clearAutoNext();
    const originIdx = resolveOriginCursorIndex(
      slots,
      currentIndex,
      session.questions.length - 1
    );
    void updatePracticeCursor(session.id, originIdx, true);
    setSummaryOpen(true);
  }, [clearAutoNext, session.id, session.questions.length, slots, currentIndex]);

  const handleRestartWrongFromSummary = () => {
    const wrongIds = sessionStats.wrongQuestionIds.filter(
      (id) => Boolean(questionMap[id])
    );
    if (wrongIds.length === 0) return;
    setSlots(
      wrongIds.map((id, idx) => ({
        slotKey: `${id}::round2`,
        questionId: id,
        originIndex: idx,
        isRetry: true,
      }))
    );
    setDraftAnswers({});
    setFeedbackMap({});
    setRevealedSlotKeys({});
    setCurrentIndex(0);
    setSummaryOpen(false);
    onNotice(`已生成 ${wrongIds.length} 道本轮错题强化队列`, "info");
  };

  // 移动端左右手势滑动切题（末题左滑不直接触发结算，与键盘 → 行为一致防误触）
  const swipeHandlers = useSwipeNavigation({
    enabled: !summaryOpen && !sheetOpen && !editModalOpen && !moreMenuOpen,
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
      editModalOpen ||
      summaryOpen ||
      !currentQuestion ||
      !currentSlot
    ) {
      return;
    }
    const onKeyDown = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.isContentEditable)
      ) {
        return;
      }

      if (event.key === "ArrowLeft") {
        event.preventDefault();
        handleGoIndex(currentIndex - 1);
        return;
      }
      if (event.key === "ArrowRight") {
        event.preventDefault();
        if (currentIndex + 1 < slots.length) {
          handleGoIndex(currentIndex + 1);
        }
        return;
      }
      if (event.key === "f" || event.key === "F") {
        event.preventDefault();
        void handleToggleFavorite();
        return;
      }
      if (event.key === " ") {
        if (isMemorizeMode || !isObjective) {
          event.preventDefault();
          setRevealedSlotKeys((prev) => ({
            ...prev,
            [currentSlot.slotKey]: !prev[currentSlot.slotKey],
          }));
        }
        return;
      }
      if (event.key === "Enter") {
        event.preventDefault();
        if (isMemorizeMode || currentFeedback?.submitted) {
          if (currentIndex + 1 < slots.length) {
            handleGoIndex(currentIndex + 1);
          } else {
            handleCompleteRound();
          }
        } else if (isObjective) {
          void handleSubmitObjective();
        } else {
          setRevealedSlotKeys((prev) => ({
            ...prev,
            [currentSlot.slotKey]: true,
          }));
        }
        return;
      }

      const upper = event.key.toUpperCase();

      // 答案已展开后，按 1-3 直达 3 档记忆自评（忘了 / 模糊 / 记住）
      if (isAnswerRevealed && ["1", "2", "3"].includes(event.key)) {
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
      if (optIdx >= 0 && !currentFeedback?.submitted && !isMemorizeMode) {
        if (
          currentQuestion.questionType === "single_choice" &&
          displayedOptions[optIdx]
        ) {
          event.preventDefault();
          handleSelectSingle(displayedOptions[optIdx].originalKey);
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
          handleSelectTf(optIdx === 0);
        }
      }
    };

    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    viewport,
    sheetOpen,
    editModalOpen,
    summaryOpen,
    currentQuestion,
    currentSlot,
    currentIndex,
    slots.length,
    isMemorizeMode,
    isObjective,
    isAnswerRevealed,
    currentFeedback?.submitted,
    displayedOptions,
    handleGoIndex,
    handleCompleteRound,
    handleToggleFavorite,
    handleSubmitObjective,
    handleRateMemory,
    handleSelectSingle,
    handleToggleMulti,
    handleSelectTf,
  ]);

  // =========================================================================
  // 本轮完成结算页
  // =========================================================================
  if (summaryOpen) {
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
            {sessionStats.answered > 0 ? `${sessionStats.accuracy}%` : "已完成"}
          </div>
          <div className="qb-score-hero__sub">
            {PRACTICE_MODE_LABELS[session.mode]} · 已判分 {sessionStats.answered} 题 · 答对{" "}
            {sessionStats.correct} 题 · 答错 {sessionStats.wrong} 题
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
              <span className="qb-kpi-card__label">错题</span>
              <span className="qb-kpi-card__val">
                {sessionStats.wrongQuestionIds.length}
              </span>
            </div>
          </div>

          <div className="qb-summary-actions">
            {sessionStats.wrongQuestionIds.length > 0 && (
              <button
                type="button"
                className="qb-light-btn qb-light-btn--strong"
                onClick={handleRestartWrongFromSummary}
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
              <h2 className="qb-section-title">本轮错题速览（已收入错题本）</h2>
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
                      {item.chapter && <span>{item.chapter}</span>}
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

  const progressPct = Math.round(((currentIndex + 1) / slots.length) * 100);
  const expectedText = formatQuestionAnswerText(currentQuestion.answer);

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
  const ratingButtons =
    currentFeedback?.ratingPreviews ??
    (currentQuestion.ratingPreviews && currentQuestion.ratingPreviews.length > 0
      ? currentQuestion.ratingPreviews
      : DEFAULT_RATING_PREVIEWS);
  const showSrsBarDirectly =
    !isObjective ||
    (isMemorizeMode && memorizeMaskEnabled) ||
    srsAdjustExpanded;

  const renderPrefsToggles = () => (
    <div className="qb-side-toggles">
      {!isMemorizeMode && (
        <>
          <label className="qb-mini-toggle">
            <span>单选 / 判断点选即判</span>
            <input
              type="checkbox"
              className="qb-checkbox"
              checked={prefs.instantJudgeSingle}
              onChange={(e) =>
                updatePref("instantJudgeSingle", e.target.checked)
              }
              data-testid="qb-pref-instant-judge"
            />
          </label>
          <label className="qb-mini-toggle">
            <span>答对自动跳下一题</span>
            <input
              type="checkbox"
              className="qb-checkbox"
              checked={prefs.autoNextOnCorrect}
              onChange={(e) =>
                updatePref("autoNextOnCorrect", e.target.checked)
              }
              data-testid="qb-pref-auto-next"
            />
          </label>
        </>
      )}
      <label className="qb-mini-toggle">
        <span>主观 / 背题自评后自动下一题</span>
        <input
          type="checkbox"
          className="qb-checkbox"
          checked={prefs.autoNextOnRate}
          onChange={(e) => updatePref("autoNextOnRate", e.target.checked)}
          data-testid="qb-pref-auto-next-rate"
        />
      </label>
      {!isMemorizeMode &&
        (session.mode === "ebbinghaus" || session.mode === "wrong") && (
          <label className="qb-mini-toggle">
            <span>错题本轮再现巩固</span>
            <input
              type="checkbox"
              className="qb-checkbox"
              checked={prefs.requeueWrongInSession}
              onChange={(e) =>
                updatePref("requeueWrongInSession", e.target.checked)
              }
              data-testid="qb-pref-requeue-wrong"
            />
          </label>
        )}
    </div>
  );

  const renderSheetCells = (closeDrawerOnSelect: boolean) => (
    <div className="qb-sheet-grid tabular">
      {slots.map((slot, idx) => {
        const fb = feedbackMap[slot.slotKey];
        const cls = [
          "qb-sheet-cell",
          idx === currentIndex ? "is-current" : "",
          fb?.submitted && fb.isCorrect === true ? "is-correct" : "",
          fb?.submitted && fb.isCorrect === false ? "is-wrong" : "",
          fb?.submitted && fb.isCorrect === null ? "is-answered" : "",
        ]
          .filter(Boolean)
          .join(" ");
        return (
          <button
            key={slot.slotKey}
            type="button"
            className={cls}
            title={slot.isRetry ? "本轮错题巩固复测" : undefined}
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
          onClick={() => {
            clearAutoNext();
            const originIdx = resolveOriginCursorIndex(
              slots,
              currentIndex,
              session.questions.length - 1
            );
            void updatePracticeCursor(session.id, originIdx, false);
            onExit();
          }}
          data-testid="qb-practice-back-btn"
        >
          <ChevronLeft size={18} strokeWidth={2} aria-hidden="true" />
          <span>{session.bankName}</span>
        </button>

        <h1 className="subpage-topbar__title tabular">
          {PRACTICE_MODE_LABELS[session.mode]} · {currentIndex + 1}/
          {slots.length}
        </h1>

        <div className="subpage-topbar__right">
          <button
            type="button"
            className={`qb-light-btn${currentQuestion.state.isFavorite ? " is-active" : ""}`}
            onClick={() => void handleToggleFavorite()}
            aria-label={
              currentQuestion.state.isFavorite ? "取消收藏" : "加入收藏"
            }
            data-testid="qb-favorite-toggle-btn"
          >
            <Star
              size={15}
              strokeWidth={1.9}
              fill={currentQuestion.state.isFavorite ? "currentColor" : "none"}
              aria-hidden="true"
            />
          </button>

          <div className="qb-more-menu-wrap" ref={moreMenuRef}>
            <button
              type="button"
              className="qb-light-btn"
              onClick={() => setMoreMenuOpen((v) => !v)}
              aria-haspopup="menu"
              aria-expanded={moreMenuOpen}
              aria-label="更多题目操作"
              data-testid="qb-session-more-btn"
            >
              <MoreHorizontal size={15} strokeWidth={2} aria-hidden="true" />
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
          style={{ width: `${progressPct}%` }}
        />
      </div>

      <div className="qb-session-layout">
        <div className="qb-session-main">
          <article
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
                  <span className="qb-pill qb-pill--notice">本轮巩固复测</span>
                )}
                {currentQuestion.chapter && (
                  <span className="qb-pill">{currentQuestion.chapter}</span>
                )}
                {currentQuestion.section && (
                  <span className="qb-pill">{currentQuestion.section}</span>
                )}
              </div>
              {currentQuestion.state.isWrong && (
                <span className="qb-pill">错题本</span>
              )}
            </div>

            <p className="qb-question-stem" data-testid="qb-question-stem">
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
                      disabled={
                        Boolean(currentFeedback?.submitted) ||
                        isMemorizeMode ||
                        submitting
                      }
                      onClick={() => {
                        if (currentQuestion.questionType === "single_choice") {
                          handleSelectSingle(opt.originalKey);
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
                      disabled={
                        Boolean(currentFeedback?.submitted) ||
                        isMemorizeMode ||
                        submitting
                      }
                      onClick={() => handleSelectTf(item.val)}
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
                        disabled={Boolean(currentFeedback?.submitted)}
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
                onChange={(e) =>
                  setDraftAnswers((prev) => ({
                    ...prev,
                    [currentSlot.slotKey]: {
                      kind: "text",
                      text: e.target.value,
                    },
                  }))
                }
              />
            )}

            {/* 遮罩背题 / 主观题展开按钮 */}
            {!isAnswerRevealed && (isMemorizeMode || !isObjective) && (
              <button
                type="button"
                className="qb-mask-reveal"
                onClick={() =>
                  setRevealedSlotKeys((prev) => ({
                    ...prev,
                    [currentSlot.slotKey]: true,
                  }))
                }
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
                {currentFeedback?.submitted && (
                  <div className="qb-answer-box__status">
                    <span
                      className={`qb-answer-box__verdict${currentFeedback.isCorrect === false ? " is-wrong" : ""}`}
                    >
                      {currentFeedback.isCorrect === true
                        ? "回答正确"
                        : currentFeedback.isCorrect === false
                          ? "回答有误"
                          : "已记录自评"}
                    </span>
                    {currentFeedback.nextReviewHint && (
                      <span className="qb-answer-box__hint tabular">
                        {currentFeedback.nextReviewHint}
                      </span>
                    )}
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
                  {currentFeedback?.canOverrideCorrect && (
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
                  {currentQuestion.state.isWrong && (
                    <button
                      type="button"
                      className="qb-light-btn"
                      onClick={() => void handleRemoveFromWrong()}
                    >
                      <span>移出错题本</span>
                    </button>
                  )}
                </div>

                {showSrsBarDirectly ? (
                  <div className="qb-answer-box__block">
                    <span className="qb-answer-box__label">
                      {!isObjective || isMemorizeMode
                        ? "艾宾浩斯记忆自评（自动排入复习计划）"
                        : "微调艾宾浩斯记忆难度"}
                    </span>
                    <div className="qb-srs-bar">
                      {ratingButtons.map((item) => {
                        const active = currentFeedback?.ratedValue === item.rating;
                        return (
                          <button
                            key={item.rating}
                            type="button"
                            disabled={submitting}
                            className={`qb-srs-btn${item.rating === 1 ? " qb-srs-btn--forgot" : ""}${active ? " is-active" : ""}`}
                            onClick={() =>
                              void handleRateMemory(item.rating as 1 | 2 | 3 | 4)
                            }
                            data-testid={`qb-srs-rate-${item.rating}`}
                          >
                            <span className="qb-srs-btn__title">
                              {item.label}
                            </span>
                            <span className="qb-srs-btn__sub tabular">
                              {item.intervalText.replace(
                                "（考前冲刺压缩）",
                                "·考前"
                              )}
                            </span>
                          </button>
                        );
                      })}
                    </div>
                  </div>
                ) : (
                  <div className="qb-srs-collapsed-row">
                    <span className="qb-srs-collapsed-row__hint">
                      {isMemorizeMode
                        ? "速览模式 · 未自动排入复习"
                        : "已按判定自动排入复习曲线"}
                    </span>
                    <button
                      type="button"
                      className="btn-ghost"
                      onClick={() => setSrsAdjustExpanded(true)}
                      data-testid="qb-srs-adjust-toggle"
                    >
                      <span>
                        {isMemorizeMode ? "记录掌握度" : "调整记忆难度"}
                      </span>
                      <ChevronRight
                        size={13}
                        strokeWidth={2}
                        aria-hidden="true"
                      />
                    </button>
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
            快捷键：1-4 / A-D 选答 · 展开后 1-3 记忆自评 · Enter 提交或下一题 · Space 展开答案 · F 收藏 · ← → 切题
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
                {sessionStats.answered > 0 ? `${sessionStats.accuracy}%` : "--"}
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
            disabled={currentIndex <= 0}
            onClick={() => handleGoIndex(currentIndex - 1)}
            data-testid="qb-prev-btn"
          >
            <ChevronLeft size={16} strokeWidth={2} aria-hidden="true" />
            <span>上一题</span>
          </button>

          <button
            type="button"
            className="qb-dock-btn qb-dock-sheet-trigger tabular"
            onClick={() => setSheetOpen(true)}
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
              <span className="qb-dock-btn__label">即将下一题（点此停留）</span>
            </button>
          ) : !isMemorizeMode &&
          isObjective &&
          !currentFeedback?.submitted &&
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
              onClick={() => {
                if (isLast) {
                  handleCompleteRound();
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
              {sessionStats.answered > 0 ? `${sessionStats.accuracy}%` : "--"}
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
          const remaining = slots.filter((s) => s.questionId !== deletedId);
          if (remaining.length === 0) {
            onNotice("已删除本题，本轮已无剩余题目", "info");
            onExit();
            return;
          }
          setSlots(remaining);
          setCurrentIndex((prev) => Math.min(prev, remaining.length - 1));
          onNotice("已从题库删除本题", "info");
        }}
      />
    </div>
  );
}
