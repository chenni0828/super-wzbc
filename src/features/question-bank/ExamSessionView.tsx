import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Check,
  ChevronLeft,
  ChevronRight,
  Clock,
  Flag,
  LayoutGrid,
  RotateCcw,
  X,
} from "lucide-react";
import { useViewportMode } from "../../platform/viewport";
import { registerBackLayer } from "../../shared/backStack";
import { ModalSheet } from "../../shared/ModalSheet";
import { Scratchpad } from "./scratchpad/Scratchpad";
import { useScratchpadBook } from "./scratchpad/useScratchpadBook";
import {
  gradeMockExamSubjective,
  saveMockExamAnswer,
  submitMockExam,
} from "./api";
import {
  formatQuestionAnswerText,
  formatUserAnswerText,
  getQuestionTypeDisplayLabel,
  isObjectiveType,
  type ExamItemDetail,
  type ExamSessionDetail,
  type SaveExamAnswerInput,
  type UserAnswer,
} from "./types";
import { useSwipeNavigation } from "./useSwipeNavigation";

interface ExamSessionViewProps {
  initialExam: ExamSessionDetail;
  onExit: () => void;
  onRetryWrong: (questionIds: string[]) => void;
  onNotice: (message: string, tone: "info" | "error") => void;
  onDataMutated: () => void;
}

function formatClock(totalSeconds: number): string {
  const safe = Math.max(0, Math.floor(totalSeconds));
  const mins = Math.floor(safe / 60);
  const secs = safe % 60;
  return `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
}

function isAnswered(ans: UserAnswer | null): boolean {
  if (!ans) return false;
  switch (ans.kind) {
    case "single":
      return ans.choice.trim().length > 0;
    case "multiple":
      return ans.choices.length > 0;
    case "true_false":
      return true;
    case "fill_blank":
      return ans.values.some((v) => v.trim().length > 0);
    case "text":
      return ans.text.trim().length > 0;
  }
}

export function ExamSessionView({
  initialExam,
  onExit,
  onRetryWrong,
  onNotice,
  onDataMutated,
}: ExamSessionViewProps) {
  const viewport = useViewportMode();
  const [exam, setExam] = useState<ExamSessionDetail>(initialExam);
  const [currentIndex, setCurrentIndex] = useState(() => {
    if (initialExam.summary.status !== "in_progress") return 0;
    const firstUnanswered = initialExam.items.findIndex(
      (item) => !isAnswered(item.userAnswer)
    );
    return firstUnanswered >= 0 ? firstUnanswered : 0;
  });
  const [elapsedSeconds, setElapsedSeconds] = useState(
    initialExam.summary.elapsedSeconds
  );
  const [sheetOpen, setSheetOpen] = useState(false);
  const [scratchpadOpen, setScratchpadOpen] = useState(false);
  const { book: scratchpads, pause: pauseScratchpads } = useScratchpadBook(
    exam.summary.bankId, `exam:${exam.summary.id}`
  );
  const [confirmSubmitOpen, setConfirmSubmitOpen] = useState(false);
  const [timeUpOpen, setTimeUpOpen] = useState(false);
  const [overtimeAllowed, setOvertimeAllowed] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [reviewWrongOnly, setReviewWrongOnly] = useState(false);

  // 主观题自评表单状态
  const [subjectiveGrades, setSubjectiveGrades] = useState<
    Record<string, { score: number; addToWrong: boolean }>
  >({});

  const status = exam.summary.status;
  const totalLimitSeconds = exam.summary.durationMinutes * 60;
  const remainingSeconds = Math.max(0, totalLimitSeconds - elapsedSeconds);
  const isOvertime = elapsedSeconds > totalLimitSeconds;

  const writes = useRef(Promise.resolve());
  const queued = useRef(new Map<string, SaveExamAnswerInput>());
  const failed = useRef(new Map<string, SaveExamAnswerInput>());
  const noticeRef = useRef(onNotice);
  noticeRef.current = onNotice;
  const enqueueSave = useCallback((input: SaveExamAnswerInput) => {
    const key = input.questionId;
    const previous = queued.current.get(key);
    // 正在落库的请求保持不变，等待中的同题修改合并，保留标记及用时。
    queued.current.set(key, { ...previous, ...input });
    if (previous) return;
    writes.current = writes.current.then(async () => {
      const next = queued.current.get(key);
      queued.current.delete(key);
      if (!next) return;
      const payload = { ...failed.current.get(key), ...next };
      const result = await saveMockExamAnswer(payload).catch(() => ({ ok: false }));
      if (result.ok) {
        failed.current.delete(key);
      } else if (statusRef.current === "in_progress") {
        failed.current.set(key, payload);
        noticeRef.current("暂存失败，交卷时会重新提交所有答案", "error");
      }
    });
  }, []);

  const elapsedRef = useRef(elapsedSeconds);
  elapsedRef.current = elapsedSeconds;
  const lastSavedElapsedRef = useRef(initialExam.summary.elapsedSeconds);
  const statusRef = useRef(status);
  statusRef.current = status;
  const firstQuestionIdRef = useRef(exam.items[0]?.question.id ?? "");
  firstQuestionIdRef.current = exam.items[0]?.question.id ?? "";

  const persistElapsedIfNeeded = useCallback(() => {
    if (statusRef.current !== "in_progress") return;
    const qid = firstQuestionIdRef.current;
    if (!qid) return;
    const curElapsed = elapsedRef.current;
    if (curElapsed <= lastSavedElapsedRef.current) return;
    lastSavedElapsedRef.current = curElapsed;
    enqueueSave({
      examId: exam.summary.id,
      questionId: qid,
      elapsedSeconds: curElapsed,
    });
  }, [exam.summary.id, enqueueSave]);

  // 倒计时器（仅作答中生效；到点弹出提醒框，允许用户选择交卷或继续补完）
  useEffect(() => {
    if (status !== "in_progress" || timeUpOpen) return;
    const timer = window.setInterval(() => {
      setElapsedSeconds((prev) => {
        const next = prev + 1;
        if (!overtimeAllowed && next >= totalLimitSeconds) {
          setScratchpadOpen(false);
          setTimeUpOpen(true);
        }
        return next;
      });
    }, 1000);
    return () => window.clearInterval(timer);
  }, [status, timeUpOpen, overtimeAllowed, totalLimitSeconds]);

  // 组件卸载时自动落盘最新已用时长
  useEffect(() => {
    return () => {
      persistElapsedIfNeeded();
    };
  }, [persistElapsedIfNeeded]);

  // 初始化主观题自评默认值（未作答默认 0 分并勾选收入错题本）
  useEffect(() => {
    if (status !== "pending_self_grade") return;
    const next: Record<string, { score: number; addToWrong: boolean }> = {};
    for (const item of exam.items) {
      if (!isObjectiveType(item.question.questionType)) {
        const answered = isAnswered(item.userAnswer);
        const defaultScore = answered ? Math.round(item.maxScore * 0.6) : 0;
        next[item.question.id] = {
          score: item.earnedScore ?? defaultScore,
          addToWrong: !answered,
        };
      }
    }
    setSubjectiveGrades(next);
  }, [status, exam.items]);

  // 接入 Android 物理返回栈（退出前落盘已用时长）
  const onExitRef = useRef(onExit);
  onExitRef.current = onExit;
  const exiting = useRef(false);
  const handleExitWithSave = useCallback(async () => {
    if (exiting.current || submitting) return;
    exiting.current = true;
    try {
      if (statusRef.current === "in_progress") {
        persistElapsedIfNeeded();
        await writes.current;
        for (const input of failed.current.values()) enqueueSave(input);
        await writes.current;
        if (failed.current.size > 0) {
          noticeRef.current("暂存失败，请重试或直接交卷，当前答案仍保留在页面中", "error");
          return;
        }
        pauseScratchpads();
      }
      onExitRef.current();
    } finally {
      exiting.current = false;
    }
  }, [enqueueSave, persistElapsedIfNeeded, pauseScratchpads, submitting]);

  useEffect(() => {
    const layer = registerBackLayer(() => { void handleExitWithSave(); });
    return () => layer.unregister();
  }, [handleExitWithSave]);

  const currentItem: ExamItemDetail | undefined = exam.items[currentIndex];
  const answeredCount = useMemo(
    () => exam.items.filter((i) => isAnswered(i.userAnswer)).length,
    [exam.items]
  );
  const flaggedCount = useMemo(
    () => exam.items.filter((i) => i.isFlagged).length,
    [exam.items]
  );

  const swipeHandlers = useSwipeNavigation({
    enabled:
      status === "in_progress" &&
      !sheetOpen &&
      !scratchpadOpen &&
      !confirmSubmitOpen &&
      !timeUpOpen,
    onPrev: () => setCurrentIndex((i) => Math.max(0, i - 1)),
    onNext: () =>
      setCurrentIndex((i) => Math.min(exam.items.length - 1, i + 1)),
  });

  const updateLocalAnswer = useCallback(
    (questionId: string, userAnswer: UserAnswer, persist = true) => {
      setExam((prev) => ({
        ...prev,
        items: prev.items.map((item) =>
          item.question.id === questionId ? { ...item, userAnswer } : item
        ),
      }));
      if (persist) {
        const curElapsed = elapsedRef.current;
        lastSavedElapsedRef.current = Math.max(
          lastSavedElapsedRef.current,
          curElapsed
        );
        enqueueSave({
          examId: exam.summary.id,
          questionId,
          userAnswer,
          elapsedSeconds: curElapsed,
        });
      }
    },
    [exam.summary.id, enqueueSave]
  );

  const handleToggleFlag = useCallback(() => {
    if (!currentItem || status !== "in_progress") return;
    const nextFlag = !currentItem.isFlagged;
    setExam((prev) => ({
      ...prev,
      items: prev.items.map((item) =>
        item.question.id === currentItem.question.id
          ? { ...item, isFlagged: nextFlag }
          : item
      ),
    }));
    const curElapsed = elapsedRef.current;
    lastSavedElapsedRef.current = Math.max(
      lastSavedElapsedRef.current,
      curElapsed
    );
    enqueueSave({
      examId: exam.summary.id,
      questionId: currentItem.question.id,
      isFlagged: nextFlag,
      elapsedSeconds: curElapsed,
    });
  }, [currentItem, exam.summary.id, status, enqueueSave]);

  // 桌面端模拟考试快捷键（1-4 / A-D 选答 · ← → 切题 · F 标记疑难）
  useEffect(() => {
    if (
      viewport !== "desktop" ||
      status !== "in_progress" ||
      sheetOpen ||
      scratchpadOpen ||
      confirmSubmitOpen ||
      timeUpOpen ||
      !currentItem
    ) {
      return;
    }
    const q = currentItem.question;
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
        setCurrentIndex((i) => Math.max(0, i - 1));
        return;
      }
      if (event.key === "ArrowRight") {
        event.preventDefault();
        setCurrentIndex((i) => Math.min(exam.items.length - 1, i + 1));
        return;
      }
      if (event.key === "f" || event.key === "F") {
        event.preventDefault();
        handleToggleFlag();
        return;
      }
      const upper = event.key.toUpperCase();
      let optIdx = -1;
      if (["1", "2", "3", "4", "5", "6"].includes(event.key)) {
        optIdx = Number(event.key) - 1;
      } else if (["A", "B", "C", "D", "E", "F"].includes(upper)) {
        optIdx = upper.charCodeAt(0) - "A".charCodeAt(0);
      }
      if (optIdx < 0) return;

      if (q.questionType === "single_choice" && q.options[optIdx]) {
        event.preventDefault();
        updateLocalAnswer(q.id, {
          kind: "single",
          choice: q.options[optIdx].key,
        });
      } else if (q.questionType === "multiple_choice" && q.options[optIdx]) {
        event.preventDefault();
        const optKey = q.options[optIdx].key;
        const prevList =
          currentItem.userAnswer?.kind === "multiple"
            ? currentItem.userAnswer.choices
            : [];
        const next = prevList.includes(optKey)
          ? prevList.filter((x) => x !== optKey)
          : [...prevList, optKey].sort();
        updateLocalAnswer(q.id, { kind: "multiple", choices: next });
      } else if (q.questionType === "true_false" && (optIdx === 0 || optIdx === 1)) {
        event.preventDefault();
        updateLocalAnswer(q.id, { kind: "true_false", value: optIdx === 0 });
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    viewport,
    status,
    sheetOpen,
    scratchpadOpen,
    confirmSubmitOpen,
    timeUpOpen,
    currentItem,
    exam.items.length,
    handleToggleFlag,
    updateLocalAnswer,
  ]);

  const handleSubmitPaper = async () => {
    if (submitting) return;
    setSubmitting(true);
    try {
      await writes.current;
      const res = await submitMockExam(exam.summary.id, elapsedRef.current,
        exam.items.map(item => ({
          questionId: item.question.id,
          userAnswer: item.userAnswer ?? null,
          isFlagged: item.isFlagged,
        }))
      );
      if (res.ok && res.data) {
        setExam(res.data);
        setConfirmSubmitOpen(false);
        setTimeUpOpen(false);
        onDataMutated();
        onNotice(res.message || "交卷完成", "info");
      } else {
        onNotice(res.message || "交卷失败", "error");
      }
    } finally {
      setSubmitting(false);
    }
  };

  const handleFinishSubjectiveGrading = async () => {
    if (submitting) return;
    const subjectiveItems = exam.items.filter(
      (i) => !isObjectiveType(i.question.questionType)
    );
    const grades = subjectiveItems.map((item) => {
      const entry = subjectiveGrades[item.question.id];
      const earnedScore = Math.max(
        0,
        Math.min(item.maxScore, entry?.score ?? 0)
      );
      return {
        questionId: item.question.id,
        earnedScore,
        addToWrong: entry?.addToWrong ?? earnedScore < item.maxScore * 0.6,
      };
    });

    setSubmitting(true);
    try {
      const res = await gradeMockExamSubjective({
        examId: exam.summary.id,
        grades,
      });
      if (res.ok && res.data) {
        setExam(res.data);
        onDataMutated();
        onNotice(res.message || "成绩单已生成", "info");
      } else {
        onNotice(res.message || "提交自评失败", "error");
      }
    } finally {
      setSubmitting(false);
    }
  };

  // =========================================================================
  // 状态 1：主观题逐题自评页
  // =========================================================================
  if (status === "pending_self_grade") {
    const subjectiveItems = exam.items.filter(
      (i) => !isObjectiveType(i.question.questionType)
    );
    return (
      <div className="qb-page" data-testid="qb-exam-self-grade">
        <header className="subpage-topbar">
          <button
            type="button"
            className="subpage-topbar__back"
            onClick={onExit}
          >
            <ChevronLeft size={18} strokeWidth={2} aria-hidden="true" />
            <span>{exam.bankName}</span>
          </button>
          <h1 className="subpage-topbar__title">主观题对照自评</h1>
          <div className="subpage-topbar__right">
            <button
              type="button"
              className="subpage-topbar__action"
              disabled={submitting}
              onClick={() => void handleFinishSubjectiveGrading()}
              data-testid="qb-exam-finish-grade-btn"
            >
              <span>{submitting ? "生成中" : "完成评分"}</span>
            </button>
          </div>
        </header>

        <div className="qb-score-hero tabular">
          <div className="qb-score-hero__sub">
            客观题已自动判分：{exam.objectiveEarned} / {exam.objectiveTotal} 分
          </div>
          <div className="qb-score-hero__sub">
            请对照参考答案完成下方 {subjectiveItems.length} 道主观题自评，低于 60% 或勾选「收入错题本」将自动加入艾宾浩斯复习计划。
          </div>
        </div>

        {subjectiveItems.map((item, idx) => {
          const entry = subjectiveGrades[item.question.id] ?? {
            score: 0,
            addToWrong: false,
          };
          const half = Math.round(item.maxScore * 5) / 10;
          return (
            <section key={item.question.id} className="qb-self-grade-card">
              <div className="qb-question-head">
                <div className="qb-question-badges">
                  <span className="qb-pill qb-pill--notice">
                    主观题 {idx + 1} · {getQuestionTypeDisplayLabel(item.question)}
                  </span>
                  <span className="qb-pill tabular">满分 {item.maxScore} 分</span>
                </div>
              </div>

              <p className="qb-question-stem">{item.question.stem}</p>

              <div className="qb-compare-grid">
                <div className="qb-compare-pane">
                  <span className="qb-answer-box__label">你的作答</span>
                  <div className="qb-answer-box__body">
                    {formatUserAnswerText(item.userAnswer)}
                  </div>
                </div>
                <div className="qb-compare-pane">
                  <span className="qb-answer-box__label">参考答案与解析</span>
                  <div className="qb-answer-box__body">
                    {formatQuestionAnswerText(item.question.answer)}
                    {item.question.explanation
                      ? `\n\n解析：${item.question.explanation}`
                      : ""}
                  </div>
                </div>
              </div>

              <div className="qb-inline-actions">
                {[
                  { label: "0 分", val: 0, wrong: true },
                  { label: `一半 (${half})`, val: half, wrong: true },
                  { label: `满分 (${item.maxScore})`, val: item.maxScore, wrong: false },
                ].map((preset) => (
                  <button
                    key={preset.label}
                    type="button"
                    className={`qb-chip-btn tabular${entry.score === preset.val ? " is-active" : ""}`}
                    onClick={() =>
                      setSubjectiveGrades((prev) => ({
                        ...prev,
                        [item.question.id]: {
                          score: preset.val,
                          addToWrong: preset.wrong,
                        },
                      }))
                    }
                  >
                    {preset.label}
                  </button>
                ))}
                <input
                  type="number"
                  min={0}
                  max={item.maxScore}
                  step={0.5}
                  className="qb-input tabular"
                  style={{ width: 84, height: 34 }}
                  aria-label="自定义得分"
                  value={entry.score}
                  onChange={(e) => {
                    const score = Math.max(
                      0,
                      Math.min(item.maxScore, Number(e.target.value) || 0)
                    );
                    setSubjectiveGrades((prev) => ({
                      ...prev,
                      [item.question.id]: {
                        score,
                        addToWrong: score < item.maxScore * 0.6,
                      },
                    }));
                  }}
                />
                <label
                  style={{
                    display: "inline-flex",
                    alignItems: "center",
                    gap: 6,
                    fontSize: 13,
                  }}
                >
                  <input
                    type="checkbox"
                    className="qb-checkbox"
                    checked={entry.addToWrong}
                    onChange={(e) =>
                      setSubjectiveGrades((prev) => ({
                        ...prev,
                        [item.question.id]: {
                          ...entry,
                          addToWrong: e.target.checked,
                        },
                      }))
                    }
                  />
                  <span>收入错题本</span>
                </label>
              </div>
            </section>
          );
        })}
      </div>
    );
  }

  // =========================================================================
  // 状态 2：成绩单与解析复盘页
  // =========================================================================
  if (status === "completed") {
    const earned = exam.summary.earnedScore ?? 0;
    const pct =
      exam.summary.totalScore > 0
        ? Math.round((earned / exam.summary.totalScore) * 100)
        : 0;
    const filteredItems = reviewWrongOnly
      ? exam.items.filter((i) => i.isCorrect === false)
      : exam.items;

    return (
      <div className="qb-page" data-testid="qb-exam-report">
        <header className="subpage-topbar">
          <button
            type="button"
            className="subpage-topbar__back"
            onClick={onExit}
          >
            <ChevronLeft size={18} strokeWidth={2} aria-hidden="true" />
            <span>{exam.bankName}</span>
          </button>
          <h1 className="subpage-topbar__title">模拟考成绩单</h1>
          <div className="subpage-topbar__right">
            {exam.wrongQuestionIds.length > 0 && (
              <button
                type="button"
                className="subpage-topbar__action"
                onClick={() => onRetryWrong(exam.wrongQuestionIds)}
                data-testid="qb-exam-retry-wrong-btn"
              >
                <RotateCcw size={14} strokeWidth={1.9} aria-hidden="true" />
                <span>重练错题</span>
              </button>
            )}
          </div>
        </header>

        <section className="qb-score-hero tabular">
          <div className="qb-score-hero__val">
            {earned}{" "}
            <span className="qb-score-hero__total">
              / {exam.summary.totalScore} 分
            </span>
          </div>
          <div className="qb-score-hero__sub">
            得分率 {pct}% · 用时 {formatClock(exam.summary.elapsedSeconds)} · 错题 {exam.wrongQuestionIds.length} 道（已自动收录至错题本）
          </div>
          <div className="qb-inline-actions">
            <button
              type="button"
              className={`qb-chip-btn${!reviewWrongOnly ? " is-active" : ""}`}
              onClick={() => setReviewWrongOnly(false)}
            >
              全部解析（{exam.items.length}）
            </button>
            <button
              type="button"
              className={`qb-chip-btn${reviewWrongOnly ? " is-active" : ""}`}
              onClick={() => setReviewWrongOnly(true)}
            >
              仅看错题（{exam.wrongQuestionIds.length}）
            </button>
          </div>
        </section>

        <div className="qb-modal-stack">
          {filteredItems.map((item) => (
            <article
              key={item.question.id}
              className="qb-question-card"
            >
              <div className="qb-question-head">
                <div className="qb-question-badges">
                  <span className="qb-pill qb-pill--notice tabular">
                    第 {item.itemOrder + 1} 题 ·{" "}
                    {getQuestionTypeDisplayLabel(item.question)}
                  </span>
                  <span className="qb-pill tabular">
                    得分 {item.earnedScore ?? 0} / {item.maxScore}
                  </span>
                </div>
                {item.isCorrect === false && (
                  <span className="qb-answer-box__verdict is-wrong">答错</span>
                )}
              </div>

              <p className="qb-question-stem">{item.question.stem}</p>

              <div className="qb-answer-box">
                <div className="qb-answer-box__block">
                  <span className="qb-answer-box__label">你的作答</span>
                  <div className="qb-answer-box__body">
                    {formatUserAnswerText(item.userAnswer)}
                  </div>
                </div>
                <div className="qb-answer-box__block">
                  <span className="qb-answer-box__label">参考答案</span>
                  <div className="qb-answer-box__body">
                    {formatQuestionAnswerText(item.question.answer)}
                  </div>
                </div>
                {item.question.explanation && (
                  <div className="qb-answer-box__block">
                    <span className="qb-answer-box__label">解析</span>
                    <div className="qb-answer-box__body">
                      {item.question.explanation}
                    </div>
                  </div>
                )}
              </div>
            </article>
          ))}
        </div>
      </div>
    );
  }

  // =========================================================================
  // 状态 3：模拟考试作答进行中
  // =========================================================================
  if (!currentItem) return null;
  const q = currentItem.question;
  const isNearEnd = remainingSeconds <= 300;
  const blankCount =
    q.answer.kind === "fill_blank" ? Math.max(1, q.answer.blanks.length) : 1;
  const blankVals =
    currentItem.userAnswer?.kind === "fill_blank"
      ? currentItem.userAnswer.values
      : Array.from({ length: blankCount }, () => "");

  return (
    <div className="qb-session" data-testid="qb-exam-taking">
      <header className="subpage-topbar">
        <button
          type="button"
          className="subpage-topbar__back"
          onClick={handleExitWithSave}
          data-testid="qb-exam-pause-btn"
        >
          <ChevronLeft size={18} strokeWidth={2} aria-hidden="true" />
          <span>暂离</span>
        </button>

        {/* 倒计时严格遵守 §2.1.1：绝不用红，临近结束改反色胶囊 */}
        <h1 className="subpage-topbar__title tabular">
          <span className={`qb-pill${isNearEnd ? " qb-pill--notice" : ""}`}>
            <Clock size={12} strokeWidth={2} aria-hidden="true" />
            <span>
              {isOvertime
                ? `已超时 ${formatClock(elapsedSeconds - totalLimitSeconds)}`
                : formatClock(remainingSeconds)}
            </span>
          </span>
        </h1>

        <div className="subpage-topbar__right">
          <button
            type="button"
            className="subpage-topbar__action"
            onClick={() => setConfirmSubmitOpen(true)}
            data-testid="qb-exam-submit-open-btn"
          >
            <span>交卷</span>
          </button>
        </div>
      </header>

      <div className="qb-session-layout">
        <div className="qb-session-main">
          <article
            key={q.id}
            className="qb-question-card"
            onTouchStart={swipeHandlers.onTouchStart}
            onTouchEnd={swipeHandlers.onTouchEnd}
          >
        <div className="qb-question-head">
          <div className="qb-question-badges">
            <span className="qb-pill qb-pill--notice tabular">
              第 {currentIndex + 1}/{exam.items.length} 题 ·{" "}
              {getQuestionTypeDisplayLabel(q)}
            </span>
            <span className="qb-pill tabular">{currentItem.maxScore} 分</span>
          </div>
          <div className="qb-question-tools">
            <button
              type="button"
              className={`qb-chip-btn qb-exam-flag${currentItem.isFlagged ? " is-active" : ""}`}
              aria-pressed={currentItem.isFlagged}
              aria-label={currentItem.isFlagged ? "已标疑难" : "标记疑难"}
              title={currentItem.isFlagged ? "取消疑难标记" : "标记疑难"}
              onClick={handleToggleFlag}
            >
              <Flag size={14} strokeWidth={1.9} aria-hidden="true" />
              <span>{currentItem.isFlagged ? "已标疑难" : "标记疑难"}</span>
            </button>
            <Scratchpad
              book={scratchpads}
              pageId={`${currentItem.itemOrder}:${q.id}`}
              open={scratchpadOpen}
              disabled={submitting}
              onOpen={() => setScratchpadOpen(true)}
              onClose={() => setScratchpadOpen(false)}
            />
          </div>
        </div>

        <p className="qb-question-stem">{q.stem}</p>

        {(q.questionType === "single_choice" ||
          q.questionType === "multiple_choice") && (
          <div className="qb-options-list">
            {q.options.map((opt) => {
              const selected =
                q.questionType === "single_choice"
                  ? currentItem.userAnswer?.kind === "single" &&
                    currentItem.userAnswer.choice === opt.key
                  : currentItem.userAnswer?.kind === "multiple" &&
                    currentItem.userAnswer.choices.includes(opt.key);
              return (
                <button
                  key={opt.key}
                  type="button"
                  className={`qb-option-btn${selected ? " is-selected" : ""}`}
                  onClick={() => {
                    if (q.questionType === "single_choice") {
                      updateLocalAnswer(q.id, { kind: "single", choice: opt.key });
                    } else {
                      const prevList =
                        currentItem.userAnswer?.kind === "multiple"
                          ? currentItem.userAnswer.choices
                          : [];
                      const next = prevList.includes(opt.key)
                        ? prevList.filter((x) => x !== opt.key)
                        : [...prevList, opt.key].sort();
                      updateLocalAnswer(q.id, { kind: "multiple", choices: next });
                    }
                  }}
                >
                  <span className="qb-option-key">
                    {selected ? (
                      <Check size={14} strokeWidth={2.3} aria-hidden="true" />
                    ) : (
                      opt.key
                    )}
                  </span>
                  <span className="qb-option-text">{opt.text}</span>
                </button>
              );
            })}
          </div>
        )}

        {q.questionType === "true_false" && (
          <div className="qb-tf-grid">
            {[
              { label: "正确", val: true, key: "T" },
              { label: "错误", val: false, key: "F" },
            ].map((item) => {
              const selected =
                currentItem.userAnswer?.kind === "true_false" &&
                currentItem.userAnswer.value === item.val;
              return (
                <button
                  key={item.key}
                  type="button"
                  className={`qb-option-btn${selected ? " is-selected" : ""}`}
                  onClick={() =>
                    updateLocalAnswer(q.id, {
                      kind: "true_false",
                      value: item.val,
                    })
                  }
                >
                  <span className="qb-option-key">{item.key}</span>
                  <span className="qb-option-text">{item.label}</span>
                </button>
              );
            })}
          </div>
        )}

        {q.questionType === "fill_blank" && (
          <div className="qb-blank-list">
            {Array.from({ length: blankCount }, (_, idx) => (
              <div key={idx} className="qb-blank-item">
                {blankCount > 1 && (
                  <label className="qb-blank-label">第 {idx + 1} 空</label>
                )}
                <input
                  type="text"
                  className="qb-input"
                  placeholder={`输入第 ${idx + 1} 空答案`}
                  value={blankVals[idx] ?? ""}
                  onChange={(e) => {
                    const next = [...blankVals];
                    while (next.length < blankCount) next.push("");
                    next[idx] = e.target.value;
                    updateLocalAnswer(q.id, { kind: "fill_blank", values: next });
                  }}
                />
              </div>
            ))}
          </div>
        )}

        {!isObjectiveType(q.questionType) && (
          <textarea
            className="qb-textarea"
            placeholder="在此作答要点或计算过程，交卷后可对照参考答案自评给分"
            value={
              currentItem.userAnswer?.kind === "text"
                ? currentItem.userAnswer.text
                : ""
            }
            onChange={(e) =>
              updateLocalAnswer(q.id, { kind: "text", text: e.target.value })
            }
          />
        )}
          </article>
          <p className="qb-kbd-hint">
            快捷键：1-4 / A-D 选答 · F 标记疑难 · ← → 切题
          </p>
        </div>

        {/* 桌面宽屏常驻考试答题卡面板（去除重复重黑交卷按钮，统一使用顶栏「交卷」与末题 dock） */}
        <aside className="qb-side-panel" aria-label="考试答题卡">
          <div className="qb-side-stats tabular">
            <div className="qb-side-stat">
              <span className="qb-side-stat__val">{answeredCount}</span>
              <span className="qb-side-stat__label">已答</span>
            </div>
            <div className="qb-side-stat">
              <span className="qb-side-stat__val">
                {exam.items.length - answeredCount}
              </span>
              <span className="qb-side-stat__label">未答</span>
            </div>
            <div className="qb-side-stat">
              <span className="qb-side-stat__val">{flaggedCount}</span>
              <span className="qb-side-stat__label">疑难</span>
            </div>
          </div>
          <div className="qb-side-sheet-wrap">
            <span className="qb-section-title">考试答题卡（右上圆点为疑难）</span>
            <div className="qb-sheet-grid tabular">
              {exam.items.map((item, idx) => (
                <button
                  key={item.question.id}
                  type="button"
                  className={[
                    "qb-sheet-cell",
                    idx === currentIndex ? "is-current" : "",
                    isAnswered(item.userAnswer) ? "is-answered" : "",
                  ]
                    .filter(Boolean)
                    .join(" ")}
                  onClick={() => setCurrentIndex(idx)}
                >
                  {idx + 1}
                  {item.isFlagged && (
                    <span className="qb-sheet-cell__flag" aria-hidden="true" />
                  )}
                </button>
              ))}
            </div>
          </div>
        </aside>
      </div>

      <div className="qb-bottom-dock">
        <div className="qb-bottom-dock__inner">
          <button
            type="button"
            className="qb-dock-btn"
            disabled={currentIndex <= 0}
            onClick={() => setCurrentIndex((i) => Math.max(0, i - 1))}
          >
            <ChevronLeft size={16} strokeWidth={2} aria-hidden="true" />
            <span>上一题</span>
          </button>

          <button
            type="button"
            className="qb-dock-btn qb-dock-sheet-trigger tabular"
            onClick={() => setSheetOpen(true)}
          >
            <LayoutGrid size={15} strokeWidth={1.9} aria-hidden="true" />
            <span>
              已答 {answeredCount}/{exam.items.length}
            </span>
          </button>

          {currentIndex + 1 < exam.items.length ? (
            <button
              type="button"
              className="qb-dock-btn qb-dock-btn--primary"
              onClick={() =>
                setCurrentIndex((i) => Math.min(exam.items.length - 1, i + 1))
              }
            >
              <span>下一题</span>
              <ChevronRight size={16} strokeWidth={2} aria-hidden="true" />
            </button>
          ) : (
            <button
              type="button"
              className="qb-dock-btn qb-dock-btn--primary"
              onClick={() => setConfirmSubmitOpen(true)}
            >
              <span>提交试卷</span>
            </button>
          )}
        </div>
      </div>

      {/* 考试答题卡 */}
      <ModalSheet
        open={sheetOpen}
        onClose={() => setSheetOpen(false)}
        labelledBy="qb-exam-sheet-title"
        variant={viewport === "mobile" ? "sheet" : "dialog"}
      >
        <div className="shared-modal__head">
          <div className="shared-modal__head-text">
            <h2 id="qb-exam-sheet-title" className="shared-modal__title">
              考试答题卡
            </h2>
            <p className="shared-modal__subtitle tabular">
              已答 {answeredCount} / {exam.items.length} 题 · 右上圆点为疑难标记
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
          <div className="qb-sheet-grid tabular">
            {exam.items.map((item, idx) => (
              <button
                key={item.question.id}
                type="button"
                className={[
                  "qb-sheet-cell",
                  idx === currentIndex ? "is-current" : "",
                  isAnswered(item.userAnswer) ? "is-answered" : "",
                ]
                  .filter(Boolean)
                  .join(" ")}
                onClick={() => {
                  setCurrentIndex(idx);
                  setSheetOpen(false);
                }}
              >
                {idx + 1}
                {item.isFlagged && (
                  <span className="qb-sheet-cell__flag" aria-hidden="true" />
                )}
              </button>
            ))}
          </div>
        </div>
      </ModalSheet>

      {/* 考试时间到提醒弹窗 */}
      <ModalSheet
        open={timeUpOpen}
        onClose={() => {
          if (!submitting) {
            setOvertimeAllowed(true);
            setTimeUpOpen(false);
          }
        }}
        disableDismiss={submitting}
        labelledBy="qb-exam-timeup-title"
        panelTestId="qb-exam-timeup-modal"
        variant={viewport === "mobile" ? "sheet" : "dialog"}
      >
        <div className="shared-modal__head">
          <div className="shared-modal__head-text">
            <h2 id="qb-exam-timeup-title" className="shared-modal__title">
              考试时间已到
            </h2>
            <p className="shared-modal__subtitle tabular">
              已完成 {answeredCount}/{exam.items.length} 题。可立即交卷判分，或继续补完未作答题目（将记录超时用时）。
            </p>
          </div>
        </div>
        <div className="qb-modal-footer">
          <button
            type="button"
            className="btn-secondary"
            disabled={submitting}
            onClick={() => {
              setOvertimeAllowed(true);
              setTimeUpOpen(false);
            }}
            data-testid="qb-exam-continue-overtime-btn"
          >
            继续补完
          </button>
          <button
            type="button"
            className="btn-primary"
            disabled={submitting}
            onClick={() => void handleSubmitPaper()}
            data-testid="qb-exam-timeup-submit-btn"
          >
            {submitting ? "判分中..." : "立即交卷"}
          </button>
        </div>
      </ModalSheet>

      {/* 交卷确认弹窗 */}
      <ModalSheet
        open={confirmSubmitOpen}
        onClose={() => {
          if (!submitting) setConfirmSubmitOpen(false);
        }}
        disableDismiss={submitting}
        labelledBy="qb-exam-submit-confirm-title"
        variant={viewport === "mobile" ? "sheet" : "dialog"}
      >
        <div className="shared-modal__head">
          <div className="shared-modal__head-text">
            <h2
              id="qb-exam-submit-confirm-title"
              className="shared-modal__title"
            >
              确认交卷？
            </h2>
            <p className="shared-modal__subtitle tabular">
              当前已答 {answeredCount} / {exam.items.length} 题，用时{" "}
              {formatClock(elapsedSeconds)}。交卷后客观题即时判分，错题将自动收入错题本。
            </p>
          </div>
        </div>

        <div className="qb-modal-footer">
          <button
            type="button"
            className="btn-secondary"
            disabled={submitting}
            onClick={() => setConfirmSubmitOpen(false)}
          >
            继续检查
          </button>
          <button
            type="button"
            className="btn-primary"
            disabled={submitting}
            onClick={() => void handleSubmitPaper()}
            data-testid="qb-exam-submit-confirm-btn"
          >
            {submitting ? "判分中..." : "确认交卷"}
          </button>
        </div>
      </ModalSheet>
    </div>
  );
}
