// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BankLearningAnalysisView } from "./BankLearningAnalysisView";
import { BankSettingsModal } from "./BankSettingsModal";
import { BankWorkspaceView } from "./BankWorkspaceView";
import { ExamSessionView } from "./ExamSessionView";
import { PracticeConfigModal } from "./PracticeConfigModal";
import { PracticeSessionView } from "./PracticeSessionView";
import { QuestionBankMetricCard } from "./QuestionBankMetricCard";
import type {
  BankDetailResponse,
  BankMemoryAnalytics,
  ExamSessionDetail,
  PracticeSessionDetail,
  QuestionBankSummary,
  QuestionItem,
} from "./types";
import { BankNoticeContext } from "./useBankNotice";

const {
  getAnalyticsMock,
  updateBankMock,
  updateCursorMock,
  saveSlotMock,
} = vi.hoisted(() => ({
  getAnalyticsMock: vi.fn(),
  updateBankMock: vi.fn(),
  updateCursorMock: vi.fn(),
  saveSlotMock: vi.fn(),
}));

vi.mock("./api", async (original) => ({
  ...(await original<typeof import("./api")>()),
  getBankMemoryAnalytics: getAnalyticsMock,
  updateQuestionBank: updateBankMock,
  updatePracticeCursor: updateCursorMock,
  savePracticeSlot: saveSlotMock,
}));

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  if (typeof window.localStorage?.clear === "function") {
    window.localStorage.clear();
  }
});

function makeBank(overrides: Partial<QuestionBankSummary> = {}): QuestionBankSummary {
  return {
    id: "bank_1",
    name: "计算机网络",
    description: null,
    courseName: "计算机网络",
    targetExamDate: "2099-06-20",
    daysUntilExam: 10,
    shuffleOptionsDefault: false,
    wrongAutoResolveStreak: 2,
    dailyNewLimit: 20,
    dailyPlanMode: "auto",
    examFinishBufferDays: 1,
    totalQuestions: 100,
    answeredCount: 20,
    masteredCount: 12,
    dueCount: 0,
    todayNewRemaining: 0,
    wrongCount: 2,
    favoriteCount: 1,
    createdAt: "2026-01-01T00:00:00+08:00",
    updatedAt: "2026-01-01T00:00:00+08:00",
    ...overrides,
  };
}

function makeDetail(overrides: Partial<BankDetailResponse> = {}): BankDetailResponse {
  const bank = makeBank();
  return {
    bank,
    typeCounts: [{ questionType: "single_choice", label: "单选题", count: 100 }],
    chapters: [{ chapter: "第1章", totalCount: 100, answeredCount: 20, wrongCount: 2, sections: [] }],
    activeSessions: [],
    recentExams: [],
    linkedExamCandidates: [],
    examLink: null,
    dailyStudyPlan: {
      reviewDue: 0,
      overdue: 0,
      newRemaining: 0,
      newTarget: 20,
      newCompleted: 20,
      unseen: 80,
      tomorrowReviewDue: 15,
      tomorrowNewTarget: 10,
      dailyNewLimit: 20,
      dailyPlanMode: "auto",
      examFinishBufferDays: 1,
      recommendedDailyNew: 10,
      extraBatchSize: 20,
    },
    ...overrides,
  };
}

function makeQuestion(id: string): QuestionItem {
  return {
    id,
    bankId: "bank_1",
    bankName: "计算机网络",
    questionType: "single_choice",
    typeLabel: "单选题",
    chapter: "第1章",
    section: "概述",
    orderInBank: 1,
    stem: `题干 ${id}`,
    options: [
      { key: "A", text: "选项A" },
      { key: "B", text: "选项B" },
    ],
    answer: { kind: "single", choice: "A" },
    explanation: "解析内容",
    userNote: null,
    createdAt: "2026-01-01T00:00:00+08:00",
    updatedAt: "2026-01-01T00:00:00+08:00",
    state: {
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
    },
  };
}

describe("QuestionBank Optimizations", () => {
  it("fuses daily study with sequential extra practice and allows abandoning in-progress exams", () => {
    const onStartPractice = vi.fn();
    const onAbandonExam = vi.fn();
    const detail = makeDetail({
      recentExams: [
        {
          id: "exam_wip",
          bankId: "bank_1",
          title: "期中模拟",
          durationMinutes: 60,
          totalScore: 100,
          earnedScore: null,
          status: "in_progress",
          questionCount: 20,
          startedAt: "2026-12-21T10:00:00+08:00",
          submittedAt: null,
          elapsedSeconds: 120,
        },
      ],
    });

    render(
      <BankNoticeContext.Provider value={vi.fn()}>
        <BankWorkspaceView
          detail={detail}
          loading={false}
          loadError={null}
          onReload={vi.fn()}
          onBack={vi.fn()}
          onOpenImportAppend={vi.fn()}
          onStartPractice={onStartPractice}
          onAbandonSession={vi.fn()}
          onAbandonExam={onAbandonExam}
          onStartExam={vi.fn()}
          onOpenExamHistoryItem={vi.fn()}
          onBankUpdated={vi.fn()}
          onBankDeleted={vi.fn()}
        />
      </BankNoticeContext.Provider>
    );

    // 移除重复的顺序刷题瓷砖，仅保留 3 格
    expect(screen.queryByTestId("qb-mode-sequential")).toBeNull();
    expect(screen.getByTestId("qb-mode-memorize")).toBeTruthy();
    expect(screen.getByTestId("qb-mode-topic")).toBeTruthy();
    expect(screen.getByTestId("qb-mode-exam")).toBeTruthy();

    // 今日计划已完成时不再禁用，点击触发顺序加练
    const dailyBtn = screen.getByTestId("qb-mode-ebbinghaus") as HTMLButtonElement;
    expect(dailyBtn.disabled).toBe(false);
    expect(dailyBtn.textContent).toContain("顺序加练 +20");
    fireEvent.click(dailyBtn);
    expect(onStartPractice).toHaveBeenCalledWith(
      "ebbinghaus",
      { extraNewCount: 20 },
      true
    );

    // 放弃未完成模拟考需二次确认
    fireEvent.click(screen.getByTestId("qb-abandon-exam-btn"));
    expect(onAbandonExam).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId("qb-abandon-exam-confirm-btn"));
    expect(onAbandonExam).toHaveBeenCalledWith("exam_wip");
  });

  it("removes duplicate learning-analysis entry from BankSettingsModal and supports custom daily limit with exam date", async () => {
    const detail = makeDetail();
    updateBankMock.mockResolvedValue({ ok: true, message: "已保存", data: detail.bank });

    render(
      <BankNoticeContext.Provider value={vi.fn()}>
        <BankSettingsModal
          open
          bank={detail.bank}
          linkedExamCandidates={[]}
          examLink={null}
          plan={detail.dailyStudyPlan}
          onSynced={vi.fn()}
          onClose={vi.fn()}
          onUpdated={vi.fn()}
          onDeleted={vi.fn()}
        />
      </BankNoticeContext.Provider>
    );

    expect(screen.queryByTestId("qb-analysis-link")).toBeNull();
    expect(screen.getByTestId("qb-buffer-days-input")).toBeTruthy();

    fireEvent.click(screen.getByTestId("qb-plan-mode-custom"));
    const limitInput = screen.getByTestId("qb-daily-limit-input");
    fireEvent.change(limitInput, { target: { value: "35" } });
    fireEvent.click(screen.getByTestId("qb-settings-save-btn"));

    await waitFor(() => expect(updateBankMock).toHaveBeenCalled());
    expect(updateBankMock.mock.calls[0][0]).toMatchObject({
      bankId: "bank_1",
      dailyNewLimit: 35,
      dailyPlanMode: "custom",
    });
  });

  it("opens BankLearningAnalysisView on global all-banks forgetting curve by default", async () => {
    const analytics: BankMemoryAnalytics = {
      bankId: null,
      totalQuestions: 100,
      learnedCount: 40,
      masteredCount: 18,
      dueNowCount: 5,
      dueTodayCount: 5,
      overdueCount: 1,
      currentRetentionPct: 86,
      targetExamDate: null,
      daysUntilExam: 10,
      forecast14d: [
        { date: "2026-12-21", label: "12-21", dueCount: 5, overdueCount: 1, dueNowCount: 5, isExamDay: false },
      ],
      dailyTrend30d: [
        { date: "2026-12-21", label: "12-21", totalCount: 10, newCount: 5, reviewCount: 5, passCount: 9, accuracyPct: 90 },
      ],
      forgettingCurve: [
        { key: "10m", label: "10分", intervalMinutes: 10, standardRetention: 65, estimatedRetention: 95, observedRecall: 92, sampleCount: 5 },
        { key: "12h", label: "12时", intervalMinutes: 720, standardRetention: 36, estimatedRetention: 88, observedRecall: 86, sampleCount: 4 },
        { key: "1d", label: "1天", intervalMinutes: 1440, standardRetention: 33.7, estimatedRetention: 84, observedRecall: 85, sampleCount: 10 },
        { key: "2d", label: "2天", intervalMinutes: 2880, standardRetention: 27.8, estimatedRetention: 78, observedRecall: null, sampleCount: 0 },
        { key: "4d", label: "4天", intervalMinutes: 5760, standardRetention: 25.4, estimatedRetention: 72, observedRecall: null, sampleCount: 0 },
        { key: "7d", label: "7天", intervalMinutes: 10080, standardRetention: 23, estimatedRetention: 66, observedRecall: null, sampleCount: 0 },
        { key: "15d", label: "15天", intervalMinutes: 21600, standardRetention: 21.1, estimatedRetention: 55, observedRecall: null, sampleCount: 0 },
        { key: "30d", label: "30天", intervalMinutes: 43200, standardRetention: 18.5, estimatedRetention: 45, observedRecall: null, sampleCount: 0 },
      ],
      stageDistribution: { unseen: 60, shortTerm: 22, mediumTerm: 12, longTerm: 6 },
      totalReviewPairs: 19,
      intervalScale: 1.12,
      calibration: {
        intervalScale: 1.12,
        sampleCount: 14,
        observedRecallPct: 89,
        confidencePct: 40,
        active: true,
      },
    };
    getAnalyticsMock.mockResolvedValue({ ok: true, data: analytics });

    render(
      <BankNoticeContext.Provider value={vi.fn()}>
        <BankLearningAnalysisView
          bankId=""
          banks={[makeBank()]}
          detail={null}
          loadError={null}
          onLoad={vi.fn()}
          onSelect={vi.fn()}
          onChanged={vi.fn()}
          onBack={vi.fn()}
        />
      </BankNoticeContext.Provider>
    );

    await waitFor(() => expect(getAnalyticsMock).toHaveBeenCalledWith(null));
    expect(screen.queryByTestId("qb-plan-settings")).toBeNull();
    expect(screen.getByTestId("qb-global-calibration-card").textContent).toContain("全局间隔+12%");
    expect(screen.getByTestId("qb-chart-tab-forgetting").getAttribute("aria-selected")).toBe("true");
    expect(screen.getByTestId("qb-curve-kpi-mastered").textContent).toBe("18");
  });

  it("offers resume vs restart in PracticeConfigModal when active session matches", () => {
    const onStart = vi.fn();
    render(
      <PracticeConfigModal
        open
        bankId="bank_1"
        chapters={[]}
        typeCounts={[]}
        activeSessions={[
          {
            id: "sess_random_20",
            mode: "topic",
            currentIndex: 3,
            totalCount: 20,
            answeredCount: 4,
            updatedAt: "2026-12-21T10:00:00+08:00",
            filter: {
              chapters: [],
              sections: [],
              typeLabels: [],
              onlyUnanswered: false,
              onlyWrong: false,
              shuffleOptions: false,
              shuffleQuestions: true,
              limit: 20,
            },
          },
        ]}
        defaultShuffleOptions={false}
        onClose={vi.fn()}
        onStart={onStart}
      />
    );

    expect(screen.getByTestId("qb-preset-sequential-all")).toBeTruthy();
    fireEvent.click(screen.getByTestId("qb-preset-random-20"));
    expect(screen.getByTestId("qb-topic-resume-hint")).toBeTruthy();

    fireEvent.click(screen.getByTestId("qb-topic-restart-btn"));
    expect(onStart).toHaveBeenCalledWith(
      "topic",
      expect.objectContaining({ shuffleQuestions: true, limit: 20 }),
      true,
      undefined
    );
  });

  it("uses answered-count progress bar and auto-completes session when exiting with all slots answered", async () => {
    updateCursorMock.mockResolvedValue({ ok: true, data: null });
    const onExit = vi.fn();
    const session: PracticeSessionDetail = {
      id: "prac_1",
      bankId: "bank_1",
      bankName: "计算机网络",
      targetExamDate: null,
      mode: "ebbinghaus",
      shuffleOptions: false,
      currentIndex: 1,
      currentSlotId: "q2",
      answeredCount: 2,
      correctCount: 2,
      unknownCount: 0,
      status: "active",
      resumed: false,
      bankUnseenCount: 10,
      extraBatchSize: 10,
      questions: [makeQuestion("q1"), makeQuestion("q2")],
      slots: [
        {
          id: "q1",
          questionId: "q1",
          isRetry: false,
          userAnswer: { kind: "single", choice: "A" },
          result: "correct",
          ratedValue: 3,
          canOverrideCorrect: false,
          reviewLogId: 1,
          revealed: true,
        },
        {
          id: "q2",
          questionId: "q2",
          isRetry: false,
          userAnswer: { kind: "single", choice: "A" },
          result: "correct",
          ratedValue: 3,
          canOverrideCorrect: false,
          reviewLogId: 2,
          revealed: true,
        },
      ],
    };

    const { container } = render(
      <PracticeSessionView
        session={session}
        onExit={onExit}
        onRetryWrong={vi.fn()}
        onNotice={vi.fn()}
        onDataMutated={vi.fn()}
      />
    );

    const fill = container.querySelector(".qb-session-progress__fill") as HTMLElement;
    expect(fill.style.width).toBe("100%");

    fireEvent.click(screen.getByTestId("qb-practice-back-btn"));
    await waitFor(() => expect(updateCursorMock).toHaveBeenCalledWith("prac_1", "q2", true));
    expect(onExit).toHaveBeenCalled();
  });

  it("resumes in-progress exam on first unanswered question and retries only exam wrong questions", () => {
    const q1 = makeQuestion("q1");
    const q2 = makeQuestion("q2");
    const inProgress: ExamSessionDetail = {
      summary: {
        id: "exam_1",
        bankId: "bank_1",
        title: "模拟卷",
        durationMinutes: 60,
        totalScore: 4,
        earnedScore: null,
        status: "in_progress",
        questionCount: 2,
        startedAt: "2026-12-21T10:00:00+08:00",
        submittedAt: null,
        elapsedSeconds: 30,
      },
      bankName: "计算机网络",
      objectiveEarned: 0,
      objectiveTotal: 4,
      subjectiveTotal: 0,
      pendingSubjectiveCount: 0,
      wrongQuestionIds: [],
      items: [
        { itemOrder: 0, maxScore: 2, userAnswer: { kind: "single", choice: "A" }, isFlagged: false, isCorrect: null, earnedScore: null, question: q1 },
        { itemOrder: 1, maxScore: 2, userAnswer: null, isFlagged: false, isCorrect: null, earnedScore: null, question: q2 },
      ],
    };

    render(
      <ExamSessionView
        initialExam={inProgress}
        onExit={vi.fn()}
        onRetryWrong={vi.fn()}
        onNotice={vi.fn()}
        onDataMutated={vi.fn()}
      />
    );
    expect(screen.getByText(/第 2\/2 题/)).toBeTruthy();

    cleanup();
    const onRetryWrong = vi.fn();
    const completed: ExamSessionDetail = {
      ...inProgress,
      summary: { ...inProgress.summary, status: "completed", earnedScore: 2 },
      wrongQuestionIds: ["q2"],
      items: [
        { ...inProgress.items[0], isCorrect: true, earnedScore: 2 },
        { ...inProgress.items[1], isCorrect: false, earnedScore: 0 },
      ],
    };
    render(
      <ExamSessionView
        initialExam={completed}
        onExit={vi.fn()}
        onRetryWrong={onRetryWrong}
        onNotice={vi.fn()}
        onDataMutated={vi.fn()}
      />
    );
    fireEvent.click(screen.getByTestId("qb-exam-retry-wrong-btn"));
    expect(onRetryWrong).toHaveBeenCalledWith(["q2"]);
  });

  it("shows today new study count on QuestionBankMetricCard even when dueCount is zero", () => {
    render(
      <QuestionBankMetricCard
        onOpenDetail={vi.fn()}
        dataOverride={{
          bankCount: 1,
          totalQuestions: 100,
          dueCount: 0,
          todayNewRemaining: 15,
          todayTotalRemaining: 15,
          wrongCount: 0,
          favoriteCount: 0,
          answeredToday: 0,
          primaryBankId: "bank_1",
          primaryBankName: "计算机网络",
          nearestExamDays: 10,
        }}
      />
    );
    expect(screen.getByText("今日待学")).toBeTruthy();
    expect(screen.getByTestId("qb-metric-value").textContent).toContain("15");
  });
});
