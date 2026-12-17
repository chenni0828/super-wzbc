import { useCallback, useEffect, useRef, useState } from "react";
import {
  AlertCircle,
  BookOpen,
  Brain,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  ClipboardList,
  Eye,
  ListOrdered,
  Plus,
  Settings,
  SlidersHorizontal,
  Star,
  X,
} from "lucide-react";
import { registerBackLayer } from "../../shared/backStack";
import { EmptyStateCard } from "../../shared/EmptyStateCard";
import { getBankMemoryAnalytics } from "./api";
import { BankMemoryChart } from "./BankMemoryChart";
import { BankQuestionsPanel } from "./BankQuestionsPanel";
import { BankSettingsModal } from "./BankSettingsModal";
import { ExamConfigModal } from "./ExamConfigModal";
import { PracticeConfigModal } from "./PracticeConfigModal";
import {
  PRACTICE_MODE_LABELS,
  type BankDetailResponse,
  type BankMemoryAnalytics,
  type ExamConfigInput,
  type PracticeFilter,
  type PracticeMode,
} from "./types";

type WorkspaceTab = "study" | "curve" | "questions";

interface BankWorkspaceViewProps {
  detail: BankDetailResponse | null;
  loading: boolean;
  loadError: string | null;
  onReload: () => void;
  onBack: () => void;
  onOpenImportAppend: () => void;
  onStartPractice: (
    mode: PracticeMode,
    filter?: PracticeFilter,
    forceNew?: boolean,
    resumeSessionId?: string
  ) => void;
  onAbandonSession: (sessionId: string) => void;
  onStartExam: (config: ExamConfigInput) => Promise<void>;
  onOpenExamHistoryItem: (examId: string) => void;
  onBankUpdated: (message: string) => void;
  onBankDeleted: (message: string) => void;
}

export function BankWorkspaceView({
  detail,
  loading,
  loadError,
  onReload,
  onBack,
  onOpenImportAppend,
  onStartPractice,
  onAbandonSession,
  onStartExam,
  onOpenExamHistoryItem,
  onBankUpdated,
  onBankDeleted,
}: BankWorkspaceViewProps) {
  const [activeTab, setActiveTab] = useState<WorkspaceTab>("study");
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [topicModalOpen, setTopicModalOpen] = useState(false);
  const [examModalOpen, setExamModalOpen] = useState(false);
  const [expandedChapters, setExpandedChapters] = useState<
    Record<string, boolean>
  >({});
  const [analytics, setAnalytics] = useState<BankMemoryAnalytics | null>(null);
  const [analyticsLoading, setAnalyticsLoading] = useState(false);
  const [analyticsError, setAnalyticsError] = useState<string | null>(null);
  const analyticsSeqRef = useRef(0);

  const onBackRef = useRef(onBack);
  onBackRef.current = onBack;
  useEffect(() => {
    const layer = registerBackLayer(() => onBackRef.current());
    return () => layer.unregister();
  }, []);

  const bank = detail?.bank;
  const bankId = bank?.id ?? null;

  const loadAnalytics = useCallback(async (targetBankId: string) => {
    const seq = ++analyticsSeqRef.current;
    setAnalyticsLoading(true);
    setAnalyticsError(null);
    const res = await getBankMemoryAnalytics(targetBankId);
    if (seq !== analyticsSeqRef.current) return;
    setAnalyticsLoading(false);
    if (!res.ok || !res.data) {
      setAnalyticsError(res.message || "加载记忆曲线失败");
      return;
    }
    setAnalytics(res.data);
  }, []);

  // 切换题库或题库详情刷新时，同步失效/重载曲线分析，保证展示数据与最新刷题进度一致
  useEffect(() => {
    if (!bankId) {
      setAnalytics(null);
      setAnalyticsError(null);
      return;
    }
    if (activeTab === "curve") {
      void loadAnalytics(bankId);
    } else {
      setAnalytics((prev) => (prev?.bankId === bankId ? null : prev));
    }
  }, [bankId, detail, activeTab, loadAnalytics]);
  const inProgressExam =
    detail?.recentExams.find((ex) => ex.status === "in_progress") ?? null;
  const latestResume = detail?.activeSessions[0] ?? null;

  return (
    <div className="qb-page" data-testid="qb-bank-workspace">
      <header className="subpage-topbar">
        <button
          type="button"
          className="subpage-topbar__back"
          onClick={onBack}
          data-testid="qb-workspace-back-btn"
        >
          <ChevronLeft size={18} strokeWidth={2} aria-hidden="true" />
          <span>题库</span>
        </button>

        <h1 className="subpage-topbar__title">{bank?.name ?? "题库详情"}</h1>

        <div className="subpage-topbar__right">
          {bank &&
            (activeTab === "questions" ? (
              <button
                type="button"
                className="subpage-topbar__action"
                onClick={onOpenImportAppend}
                data-testid="qb-workspace-append-btn"
              >
                <Plus size={14} strokeWidth={2} aria-hidden="true" />
                <span>追加</span>
              </button>
            ) : (
              <button
                type="button"
                className="subpage-topbar__action"
                onClick={() => setSettingsOpen(true)}
                data-testid="qb-workspace-settings-btn"
              >
                <Settings size={14} strokeWidth={1.9} aria-hidden="true" />
                <span>设置</span>
              </button>
            ))}
        </div>
      </header>

      {loading && !detail ? (
        <EmptyStateCard
          busy
          icon={<BookOpen size={17} strokeWidth={1.8} />}
          title="正在加载题库工作台"
          description="正在统计章节进度与今日待复习队列"
        />
      ) : loadError && !detail ? (
        <EmptyStateCard
          tone="error"
          role="alert"
          icon={<AlertCircle size={17} strokeWidth={1.9} />}
          title="题库加载失败"
          description={loadError}
          actions={[
            { label: "重试", onClick: onReload, showChevron: false },
          ]}
        />
      ) : detail && bank ? (
        <>
          <div className="qb-subhead">
            <p className="subpage-subtitle tabular">
              已刷 {bank.answeredCount}/{bank.totalQuestions} · 已掌握{" "}
              {bank.masteredCount}
              {bank.daysUntilExam !== null && bank.daysUntilExam >= 0
                ? bank.daysUntilExam === 0
                  ? " · 今日考试"
                  : ` · ${bank.daysUntilExam} 天后考`
                : ""}
            </p>
            <div
              className="qb-segmented"
              role="tablist"
              aria-label="题库工作台视图切换"
            >
              <button
                type="button"
                role="tab"
                aria-selected={activeTab === "study"}
                className={`qb-segmented__btn${activeTab === "study" ? " is-active" : ""}`}
                onClick={() => setActiveTab("study")}
                data-testid="qb-workspace-tab-study"
              >
                学习
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={activeTab === "curve"}
                className={`qb-segmented__btn${activeTab === "curve" ? " is-active" : ""}`}
                onClick={() => setActiveTab("curve")}
                data-testid="qb-workspace-tab-curve"
              >
                曲线
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={activeTab === "questions"}
                className={`qb-segmented__btn tabular${activeTab === "questions" ? " is-active" : ""}`}
                onClick={() => setActiveTab("questions")}
                data-testid="qb-workspace-tab-questions"
              >
                题目 ({bank.totalQuestions})
              </button>
            </div>
          </div>

          {activeTab === "questions" ? (
            <BankQuestionsPanel
              bankId={bank.id}
              totalQuestions={bank.totalQuestions}
              chapters={detail.chapters}
              typeCounts={detail.typeCounts}
              onOpenAppend={onOpenImportAppend}
              onQuestionsChanged={onBankUpdated}
            />
          ) : activeTab === "curve" ? (
            <div key="curve" className="qb-pane" data-testid="qb-workspace-curve-pane">
              <BankMemoryChart
                analytics={analytics?.bankId === bank.id ? analytics : null}
                loading={analyticsLoading}
                error={analyticsError}
                onReload={() => void loadAnalytics(bank.id)}
                onStartReview={() => onStartPractice("ebbinghaus")}
              />
            </div>
          ) : bank.totalQuestions === 0 ? (
            <div className="qb-pane">
              <EmptyStateCard
                icon={<BookOpen size={17} strokeWidth={1.8} />}
                testId="qb-workspace-empty"
                title="本题库还没有题目"
                description="导入题库文本或手动录题后即可开始刷题与复习"
                actions={[
                  {
                    label: "追加题目",
                    variant: "primary",
                    onClick: onOpenImportAppend,
                  },
                ]}
              />
            </div>
          ) : (
            <div key="study" className="qb-pane">
              {/* 条件轻续做条：优先未完模拟考，其次可精确续接的练习断点 */}
              {inProgressExam ? (
                <div className="qb-resume-bar" data-testid="qb-resume-exam-bar">
                  <div className="qb-resume-bar__text">
                    <span className="qb-resume-bar__title">
                      未完成模拟考 · {inProgressExam.title}
                    </span>
                    <span className="qb-resume-bar__meta tabular">
                      共 {inProgressExam.questionCount} 题 · 已作答中
                    </span>
                  </div>
                  <div className="qb-resume-bar__actions">
                    <button
                      type="button"
                      className="qb-light-btn"
                      onClick={() => onOpenExamHistoryItem(inProgressExam.id)}
                      data-testid="qb-resume-exam-btn"
                    >
                      <span>继续考试</span>
                      <ChevronRight
                        size={14}
                        strokeWidth={2}
                        aria-hidden="true"
                      />
                    </button>
                  </div>
                </div>
              ) : latestResume ? (
                <div
                  className="qb-resume-bar"
                  data-testid="qb-resume-session-bar"
                >
                  <div className="qb-resume-bar__text">
                    <span className="qb-resume-bar__title">
                      上次进度：{PRACTICE_MODE_LABELS[latestResume.mode]}
                      {latestResume.filterSummary
                        ? ` · ${latestResume.filterSummary}`
                        : ""}
                    </span>
                    <span className="qb-resume-bar__meta tabular">
                      停在第 {latestResume.currentIndex + 1} /{" "}
                      {latestResume.totalCount} 题
                    </span>
                  </div>
                  <div className="qb-resume-bar__actions">
                    <button
                      type="button"
                      className="qb-light-btn"
                      onClick={() =>
                        onStartPractice(
                          latestResume.mode,
                          undefined,
                          false,
                          latestResume.id
                        )
                      }
                      data-testid="qb-resume-session-btn"
                    >
                      <span>继续</span>
                      <ChevronRight
                        size={14}
                        strokeWidth={2}
                        aria-hidden="true"
                      />
                    </button>
                    <button
                      type="button"
                      className="qb-icon-btn"
                      onClick={() => onAbandonSession(latestResume.id)}
                      aria-label="放弃该断点进度"
                      title="放弃该断点"
                      data-testid="qb-abandon-session-btn"
                    >
                      <X size={14} strokeWidth={2} aria-hidden="true" />
                    </button>
                  </div>
                </div>
              ) : null}

              {/* 唯一固定视觉锚点：艾宾浩斯复习主行动卡 */}
              <button
                type="button"
                className="qb-hero-card"
                onClick={() => onStartPractice("ebbinghaus")}
                data-testid="qb-mode-ebbinghaus"
              >
                <div className="qb-hero-card__main">
                  <div className="qb-hero-card__kicker">
                    <Brain size={15} strokeWidth={2} aria-hidden="true" />
                    <span>艾宾浩斯复习</span>
                    {bank.dueCount > 0 && (
                      <span className="qb-pill qb-pill--notice tabular">
                        {bank.dueCount} 待复习
                      </span>
                    )}
                  </div>
                  <div className="qb-hero-card__headline tabular">
                    {bank.dueCount > 0
                      ? `今日待复习 ${bank.dueCount} 题`
                      : bank.answeredCount < bank.totalQuestions
                        ? "今日到期已清 · 学习新题"
                        : "今日复习已清零"}
                  </div>
                  <div className="qb-hero-card__sub tabular">
                    {bank.dueCount > 0
                      ? "按记忆曲线优先巩固薄弱题"
                      : bank.answeredCount < bank.totalQuestions
                        ? `剩余 ${bank.totalQuestions - bank.answeredCount} 题未学，抽取 ${Math.min(20, bank.totalQuestions - bank.answeredCount)} 题建曲线`
                        : `连对 ${bank.wrongAutoResolveStreak} 次自动消错`}
                  </div>
                </div>
                <span className="qb-hero-card__cta">
                  <span>
                    {bank.dueCount > 0
                      ? "开始复习"
                      : bank.answeredCount < bank.totalQuestions
                        ? "抽新题"
                        : "巩固练习"}
                  </span>
                  <ChevronRight size={15} strokeWidth={2} aria-hidden="true" />
                </span>
              </button>

              {/* 4 格精简高频入口（顺序 / 背题 / 自由组合含随机 / 模拟考试） */}
              <section className="qb-quick-grid" aria-label="刷题模式">
                <button
                  type="button"
                  className="qb-quick-tile"
                  onClick={() => onStartPractice("sequential")}
                  data-testid="qb-mode-sequential"
                >
                  <span className="qb-quick-tile__icon">
                    <ListOrdered size={16} strokeWidth={1.9} aria-hidden="true" />
                  </span>
                  <span className="qb-quick-tile__title">顺序刷题</span>
                  <span className="qb-quick-tile__meta tabular">
                    {bank.answeredCount}/{bank.totalQuestions}
                  </span>
                </button>

                <button
                  type="button"
                  className="qb-quick-tile"
                  onClick={() => onStartPractice("memorize")}
                  data-testid="qb-mode-memorize"
                >
                  <span className="qb-quick-tile__icon">
                    <Eye size={16} strokeWidth={1.9} aria-hidden="true" />
                  </span>
                  <span className="qb-quick-tile__title">背题模式</span>
                  <span className="qb-quick-tile__meta">遮罩 / 展开</span>
                </button>

                <button
                  type="button"
                  className="qb-quick-tile"
                  onClick={() => setTopicModalOpen(true)}
                  data-testid="qb-mode-topic"
                >
                  <span className="qb-quick-tile__icon">
                    <SlidersHorizontal
                      size={16}
                      strokeWidth={1.9}
                      aria-hidden="true"
                    />
                  </span>
                  <span className="qb-quick-tile__title">自由组合</span>
                  <span className="qb-quick-tile__meta">章节 · 随机</span>
                </button>

                <button
                  type="button"
                  className="qb-quick-tile"
                  onClick={() => setExamModalOpen(true)}
                  data-testid="qb-mode-exam"
                >
                  <span className="qb-quick-tile__icon">
                    <ClipboardList
                      size={16}
                      strokeWidth={1.9}
                      aria-hidden="true"
                    />
                  </span>
                  <span className="qb-quick-tile__title">模拟考试</span>
                  <span className="qb-quick-tile__meta">计时组卷</span>
                </button>
              </section>

              {/* 2 行复盘资产（错题本 / 收藏夹） */}
              <section className="qb-list-surface" aria-label="错题本与收藏夹">
                <button
                  type="button"
                  className="qb-action-row"
                  disabled={bank.wrongCount === 0}
                  onClick={() => onStartPractice("wrong")}
                  data-testid="qb-mode-wrong"
                >
                  <div className="qb-action-row__lead">
                    <AlertCircle size={17} strokeWidth={1.8} aria-hidden="true" />
                    <span className="qb-action-row__title">错题本重练</span>
                  </div>
                  <div className="qb-action-row__tail tabular">
                    <span>
                      {bank.wrongCount > 0 ? `${bank.wrongCount} 题` : "暂无"}
                    </span>
                    <ChevronRight
                      size={15}
                      strokeWidth={1.8}
                      aria-hidden="true"
                    />
                  </div>
                </button>

                <button
                  type="button"
                  className="qb-action-row"
                  disabled={bank.favoriteCount === 0}
                  onClick={() => onStartPractice("favorite")}
                  data-testid="qb-mode-favorite"
                >
                  <div className="qb-action-row__lead">
                    <Star size={17} strokeWidth={1.8} aria-hidden="true" />
                    <span className="qb-action-row__title">收藏夹重刷</span>
                  </div>
                  <div className="qb-action-row__tail tabular">
                    <span>
                      {bank.favoriteCount > 0
                        ? `${bank.favoriteCount} 题`
                        : "暂无"}
                    </span>
                    <ChevronRight
                      size={15}
                      strokeWidth={1.8}
                      aria-hidden="true"
                    />
                  </div>
                </button>
              </section>

              {/* 章节进度：点整行展开章节操作与小节，防误触覆写专项断点 */}
              {detail.chapters.length > 0 && (
                <section className="qb-modal-stack" aria-label="章节进度">
                  <div className="qb-section-head">
                    <h2 className="qb-section-title">章节进度</h2>
                  </div>
                  <div className="qb-list-surface">
                    {detail.chapters.map((ch) => {
                      const isExpanded = Boolean(expandedChapters[ch.chapter]);
                      return (
                        <div key={ch.chapter} className="qb-chapter-group">
                          <button
                            type="button"
                            className="qb-chapter-trigger"
                            aria-expanded={isExpanded}
                            data-testid={`qb-chapter-expand-${ch.chapter}`}
                            onClick={() =>
                              setExpandedChapters((prev) => ({
                                ...prev,
                                [ch.chapter]: !prev[ch.chapter],
                              }))
                            }
                          >
                            <div className="qb-action-row__lead">
                              <div className="qb-ellipsis-wrap">
                                <div className="qb-action-row__title">
                                  {ch.chapter}
                                </div>
                                {ch.sections.length > 0 && (
                                  <div className="qb-action-row__sub tabular">
                                    {ch.sections.length} 个小节
                                  </div>
                                )}
                              </div>
                            </div>
                            <div className="qb-action-row__tail tabular">
                              <span>
                                {ch.answeredCount}/{ch.totalCount}
                              </span>
                              {ch.wrongCount > 0 && (
                                <span className="qb-pill">错 {ch.wrongCount}</span>
                              )}
                              {isExpanded ? (
                                <ChevronUp
                                  size={16}
                                  strokeWidth={1.9}
                                  aria-hidden="true"
                                />
                              ) : (
                                <ChevronDown
                                  size={16}
                                  strokeWidth={1.9}
                                  aria-hidden="true"
                                />
                              )}
                            </div>
                          </button>

                          {isExpanded && (
                            <div className="qb-chapter-panel">
                              <div className="qb-chapter-actions">
                                <button
                                  type="button"
                                  className="qb-light-btn"
                                  data-testid={`qb-chapter-practice-${ch.chapter}`}
                                  onClick={() =>
                                    onStartPractice(
                                      "topic",
                                      { chapters: [ch.chapter] },
                                      true
                                    )
                                  }
                                >
                                  <span>练本章</span>
                                </button>
                                <button
                                  type="button"
                                  className="qb-light-btn"
                                  data-testid={`qb-chapter-memorize-${ch.chapter}`}
                                  onClick={() =>
                                    onStartPractice(
                                      "memorize",
                                      { chapters: [ch.chapter] },
                                      true
                                    )
                                  }
                                >
                                  <span>背本章</span>
                                </button>
                                {ch.wrongCount > 0 && (
                                  <button
                                    type="button"
                                    className="qb-light-btn"
                                    data-testid={`qb-chapter-wrong-${ch.chapter}`}
                                    onClick={() =>
                                      onStartPractice(
                                        "topic",
                                        {
                                          chapters: [ch.chapter],
                                          onlyWrong: true,
                                        },
                                        true
                                      )
                                    }
                                  >
                                    <span>只刷错题 ({ch.wrongCount})</span>
                                  </button>
                                )}
                              </div>

                              {ch.sections.length > 0 && (
                                <div className="qb-section-sublist">
                                  {ch.sections.map((sec) => (
                                    <button
                                      key={sec.section}
                                      type="button"
                                      className="qb-section-subrow"
                                      data-testid={`qb-section-btn-${sec.section}`}
                                      onClick={() =>
                                        onStartPractice(
                                          "topic",
                                          {
                                            chapters: [ch.chapter],
                                            sections: [sec.section],
                                          },
                                          true
                                        )
                                      }
                                    >
                                      <span className="qb-section-subrow__name">
                                        {sec.section}
                                      </span>
                                      <span className="qb-action-row__tail tabular">
                                        <span>
                                          {sec.answeredCount}/{sec.totalCount}
                                        </span>
                                        {sec.wrongCount > 0 && (
                                          <span className="qb-pill">
                                            错 {sec.wrongCount}
                                          </span>
                                        )}
                                        <ChevronRight
                                          size={14}
                                          strokeWidth={1.8}
                                          aria-hidden="true"
                                        />
                                      </span>
                                    </button>
                                  ))}
                                </div>
                              )}
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </section>
              )}

              {/* 最近模拟考记录 */}
              {detail.recentExams.length > 0 && (
                <section className="qb-modal-stack" aria-label="模拟考历史">
                  <div className="qb-section-head">
                    <h2 className="qb-section-title">最近模拟考</h2>
                  </div>
                  <div className="qb-list-surface">
                    {detail.recentExams.map((ex) => (
                      <button
                        key={ex.id}
                        type="button"
                        className="qb-action-row"
                        onClick={() => onOpenExamHistoryItem(ex.id)}
                      >
                        <div className="qb-action-row__lead">
                          <div className="qb-ellipsis-wrap">
                            <div className="qb-action-row__title">
                              {ex.title}
                            </div>
                            <div className="qb-action-row__sub tabular">
                              {ex.startedAt.slice(0, 16).replace("T", " ")} ·{" "}
                              {ex.questionCount} 题
                            </div>
                          </div>
                        </div>
                        <div className="qb-action-row__tail tabular">
                          {ex.status === "completed" ? (
                            <span className="qb-pill qb-pill--notice">
                              {ex.earnedScore ?? 0}/{ex.totalScore} 分
                            </span>
                          ) : ex.status === "pending_self_grade" ? (
                            <span className="qb-pill">待自评</span>
                          ) : (
                            <span className="qb-pill">作答中</span>
                          )}
                          <ChevronRight
                            size={15}
                            strokeWidth={1.8}
                            aria-hidden="true"
                          />
                        </div>
                      </button>
                    ))}
                  </div>
                </section>
              )}
            </div>
          )}

          <BankSettingsModal
            open={settingsOpen}
            bank={bank}
            linkedExamCandidates={detail.linkedExamCandidates}
            onClose={() => setSettingsOpen(false)}
            onUpdated={onBankUpdated}
            onDeleted={onBankDeleted}
          />

          <PracticeConfigModal
            open={topicModalOpen}
            bankId={bank.id}
            chapters={detail.chapters}
            typeCounts={detail.typeCounts}
            defaultShuffleOptions={bank.shuffleOptionsDefault}
            onClose={() => setTopicModalOpen(false)}
            onStart={(mode, filter) => onStartPractice(mode, filter, true)}
          />

          <ExamConfigModal
            open={examModalOpen}
            bankId={bank.id}
            bankName={bank.name}
            chapters={detail.chapters}
            typeCounts={detail.typeCounts}
            onClose={() => setExamModalOpen(false)}
            onStartExam={onStartExam}
          />
        </>
      ) : null}
    </div>
  );
}
