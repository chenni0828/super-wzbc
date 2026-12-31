import { useEffect, useRef, useState } from "react";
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
  Plus,
  RefreshCw,
  Settings,
  SlidersHorizontal,
  Star,
  X,
} from "lucide-react";
import { registerBackLayer } from "../../shared/backStack";
import { EmptyStateCard } from "../../shared/EmptyStateCard";
import { BankQuestionsPanel } from "./BankQuestionsPanel";
import { BankSettingsModal } from "./BankSettingsModal";
import { ExamConfigModal } from "./ExamConfigModal";
import { PracticeConfigModal } from "./PracticeConfigModal";
import {
  PRACTICE_MODE_LABELS,
  type BankDetailResponse,
  type ExamConfigInput,
  type PracticeFilter,
  type PracticeMode,
} from "./types";

type WorkspaceTab = "study" | "questions";

interface BankWorkspaceViewProps {
  detail: BankDetailResponse | null;
  loading: boolean;
  loadError: string | null;
  officialUpdate?: {
    version: number;
    questionCount: number | null;
    busy: boolean;
  } | null;
  onRequestOfficialUpdate?: () => void;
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
  onAbandonExam: (examId: string) => void;
  onStartExam: (config: ExamConfigInput) => Promise<void>;
  onOpenExamHistoryItem: (examId: string) => void;
  onBankUpdated: (message: string) => void;
  onBankDeleted: (message: string) => void;
}

export function BankWorkspaceView({
  detail,
  loading,
  loadError,
  officialUpdate = null,
  onRequestOfficialUpdate,
  onReload,
  onBack,
  onOpenImportAppend,
  onStartPractice,
  onAbandonSession,
  onAbandonExam,
  onStartExam,
  onOpenExamHistoryItem,
  onBankUpdated,
  onBankDeleted,
}: BankWorkspaceViewProps) {
  const [activeTab, setActiveTab] = useState<WorkspaceTab>("study");
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [topicModalOpen, setTopicModalOpen] = useState(false);
  const [examModalOpen, setExamModalOpen] = useState(false);
  const [confirmAbandonExamId, setConfirmAbandonExamId] = useState<
    string | null
  >(null);
  const [expandedChapters, setExpandedChapters] = useState<
    Record<string, boolean>
  >({});
  const onBackRef = useRef(onBack);
  onBackRef.current = onBack;
  useEffect(() => {
    const layer = registerBackLayer(() => onBackRef.current());
    return () => layer.unregister();
  }, []);

  const bank = detail?.bank;
  const plan = detail?.dailyStudyPlan;
  const dailyActions = plan && (["study", "review"] as const).map((dailyKind) => {
    const study = dailyKind === "study";
    const saved = detail?.activeSessions.find(s =>
      s.mode === "ebbinghaus" && s.filter?.dailyKind === dailyKind &&
      (s.answeredCount < s.totalCount || (s.pendingRetryCount ?? 0) > 0)
    );
    const retries = saved?.pendingRetryCount ?? 0;
    const extra = study && plan.newRemaining === 0 && saved?.filter?.extraNewCount;
    const remaining = study
      ? extra && saved ? Math.min(plan.unseen, saved.totalCount - saved.answeredCount) : plan.newRemaining
      : plan.reviewDue;
    const addNew = study && !remaining && !retries && plan.extraBatchSize > 0;
    const available = remaining > 0 || retries > 0 || addNew;
    const label = study ? "学习" : "复习";
    const count = addNew ? `加练 ${plan.extraBatchSize} 题`
      : remaining ? `${remaining} 道${study ? "新题" : "到期题"}`
      : retries ? `复测 ${retries} 题`
      : study ? "暂无新题" : "今日已完成";
    const hint = retries && remaining ? `另有 ${retries} 题待复测`
      : study ? `今日已学 ${plan.newCompleted} 题`
      : plan.overdue ? `含逾期 ${plan.overdue} 题`
      : available ? "仅复习到期题" : "暂无到期题";
    return {
      dailyKind, label: saved && available && !addNew ? `继续${extra ? "加练" : label}` : label,
      icon: study ? BookOpen : Brain, count, hint, available,
      start: () => onStartPractice("ebbinghaus",
        addNew ? { dailyKind, extraNewCount: plan.extraBatchSize } : { dailyKind },
        addNew, addNew ? undefined : saved?.id),
    };
  });
  const inProgressExam =
    detail?.recentExams.find((ex) => ex.status === "in_progress") ?? null;
  const latestResume = detail?.activeSessions.find(
    (s) => s.mode !== "ebbinghaus"
  );

  useEffect(() => {
    setConfirmAbandonExamId(null);
  }, [inProgressExam?.id]);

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
              {officialUpdate && onRequestOfficialUpdate && (
                <div className="qb-resume-bar" data-testid="qb-workspace-official-update-bar">
                  <div className="qb-resume-bar__text">
                    <span className="qb-resume-bar__title tabular">
                      官方题库有新版本 v{officialUpdate.version}
                    </span>
                    <span className="qb-resume-bar__meta tabular">
                      {officialUpdate.questionCount != null
                        ? `新版共 ${officialUpdate.questionCount} 题 · 更新保留进度与笔记`
                        : "更新将保留个人进度与笔记"}
                    </span>
                  </div>
                  <div className="qb-resume-bar__actions">
                    <button
                      type="button"
                      className="qb-light-btn qb-light-btn--strong"
                      disabled={officialUpdate.busy}
                      onClick={onRequestOfficialUpdate}
                      data-testid="qb-workspace-official-update-btn"
                    >
                      <RefreshCw
                        size={13}
                        strokeWidth={2}
                        className={officialUpdate.busy ? "qb-spin" : undefined}
                        aria-hidden="true"
                      />
                      <span>{officialUpdate.busy ? "更新中…" : "更新题库"}</span>
                    </button>
                  </div>
                </div>
              )}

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
                    {confirmAbandonExamId === inProgressExam.id ? (
                      <>
                        <button
                          type="button"
                          className="qb-light-btn qb-light-btn--danger"
                          onClick={() => {
                            setConfirmAbandonExamId(null);
                            onAbandonExam(inProgressExam.id);
                          }}
                          data-testid="qb-abandon-exam-confirm-btn"
                        >
                          <span>确认放弃</span>
                        </button>
                        <button
                          type="button"
                          className="qb-light-btn"
                          onClick={() => setConfirmAbandonExamId(null)}
                        >
                          <span>取消</span>
                        </button>
                      </>
                    ) : (
                      <>
                        <button
                          type="button"
                          className="qb-light-btn"
                          onClick={() =>
                            onOpenExamHistoryItem(inProgressExam.id)
                          }
                          data-testid="qb-resume-exam-btn"
                        >
                          <span>继续考试</span>
                          <ChevronRight
                            size={14}
                            strokeWidth={2}
                            aria-hidden="true"
                          />
                        </button>
                        <button
                          type="button"
                          className="qb-icon-btn"
                          onClick={() =>
                            setConfirmAbandonExamId(inProgressExam.id)
                          }
                          aria-label="放弃该未完成模拟考"
                          title="放弃未完成模拟考（不计入错题本）"
                          data-testid="qb-abandon-exam-btn"
                        >
                          <X size={14} strokeWidth={2} aria-hidden="true" />
                        </button>
                      </>
                    )}
                  </div>
                </div>
              ) : latestResume ? (
                <div
                  className="qb-resume-bar"
                  data-testid="qb-resume-session-bar"
                >
                  <div className="qb-resume-bar__text">
                    <span className="qb-resume-bar__title">
                      {PRACTICE_MODE_LABELS[latestResume.mode]}
                      {latestResume.filterSummary
                        ? ` · ${latestResume.filterSummary}`
                        : ""}
                    </span>
                    <span className="qb-resume-bar__meta tabular">
                      已答 {latestResume.answeredCount}/{latestResume.totalCount} · 第 {latestResume.currentIndex + 1} 题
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

              {plan && dailyActions && (
                <section className="qb-daily tabular" aria-label="今日学习与复习">
                  <div className="qb-daily__actions">
                    {dailyActions.map(({ dailyKind, label, icon: Icon, count, hint, available, start }) => (
                      <button
                        key={dailyKind}
                        type="button"
                        className="qb-daily__start"
                        disabled={!available}
                        onClick={start}
                        data-testid={`qb-mode-${dailyKind}`}
                      >
                        <span className="qb-daily__title">
                          <Icon size={16} aria-hidden="true" />
                          {label}
                          {available && <ChevronRight size={15} aria-hidden="true" />}
                        </span>
                        <strong className="qb-daily__count">{count}</strong>
                        <span className="qb-daily__hint">{hint}</span>
                      </button>
                    ))}
                  </div>
                  <div className="qb-daily__footer">
                    <span>
                      明日复习 {plan.tomorrowReviewDue} · 预计新学{" "}
                      {plan.tomorrowNewTarget}
                    </span>
                    <button
                      type="button"
                      className="qb-field-switch"
                      onClick={() => setSettingsOpen(true)}
                    >
                      {detail.examLink?.needsReview
                        ? "核对考期"
                        : bank.targetExamDate &&
                            bank.daysUntilExam != null &&
                            bank.daysUntilExam >= 0
                          ? `${bank.targetExamDate.slice(5)}${detail.examLink ? " " + detail.examLink.startsAt.slice(11, 16) : ""} 开考`
                          : "设置考期"}
                      <ChevronRight size={14} aria-hidden="true" />
                    </button>
                  </div>
                </section>
              )}

              {/* 3 格精简辅助入口（背题 / 自由组合含顺序与随机 / 模拟考试） */}
              <section className="qb-quick-grid" aria-label="刷题模式">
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
                  <span className="qb-quick-tile__meta">只预习，不计进度</span>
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
                  <span className="qb-quick-tile__meta">顺序 · 章节 · 随机</span>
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
                                      false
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
                                      false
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
                                        false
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
                                          false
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
            examLink={detail.examLink}
            plan={detail.dailyStudyPlan}
            onSynced={onReload}
            onClose={() => setSettingsOpen(false)}
            onUpdated={onBankUpdated}
            onDeleted={onBankDeleted}
          />

          <PracticeConfigModal
            open={topicModalOpen}
            bankId={bank.id}
            chapters={detail.chapters}
            typeCounts={detail.typeCounts}
            activeSessions={detail.activeSessions}
            defaultShuffleOptions={bank.shuffleOptionsDefault}
            onClose={() => setTopicModalOpen(false)}
            onStart={(mode, filter, forceNew, resumeSessionId) =>
              onStartPractice(mode, filter, forceNew, resumeSessionId)
            }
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
