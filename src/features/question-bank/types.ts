export type QuestionType =
  | "single_choice"
  | "multiple_choice"
  | "true_false"
  | "fill_blank"
  | "open_ended";

export const QUESTION_TYPE_LABELS: Record<QuestionType, string> = {
  single_choice: "单选题",
  multiple_choice: "多选题",
  true_false: "判断题",
  fill_blank: "填空题",
  open_ended: "主观题",
};

export const QUESTION_TYPE_INTERACTION_LABELS: Record<QuestionType, string> = {
  single_choice: "单选",
  multiple_choice: "多选 / 不定项",
  true_false: "判断 / 是非",
  fill_blank: "填空 / 数值短答",
  open_ended: "主观 / 开放作答",
};

export const TYPE_LABEL_SUGGESTIONS: Record<QuestionType, readonly string[]> = {
  single_choice: ["单选题", "最佳选择题"],
  multiple_choice: ["多选题", "不定项选择"],
  true_false: ["判断题", "是非题"],
  fill_blank: ["填空题", "选词填空", "单词拼写"],
  open_ended: [
    "简答题",
    "名词解释",
    "论述题",
    "辨析题",
    "计算题",
    "案例分析",
    "翻译题",
    "代码阅读",
  ],
};

export const QUESTION_TYPE_ORDER: readonly QuestionType[] = [
  "single_choice",
  "multiple_choice",
  "true_false",
  "fill_blank",
  "open_ended",
];

export function getQuestionTypeDisplayLabel(item: {
  questionType: QuestionType;
  typeLabel?: string | null;
}): string {
  const custom = item.typeLabel?.trim();
  return custom ? custom : QUESTION_TYPE_LABELS[item.questionType];
}

export function isObjectiveType(qt: QuestionType): boolean {
  return (
    qt === "single_choice" ||
    qt === "multiple_choice" ||
    qt === "true_false" ||
    qt === "fill_blank"
  );
}

export interface QuestionOption {
  key: string;
  text: string;
}

export type QuestionAnswer =
  | { kind: "single"; choice: string }
  | { kind: "multiple"; choices: string[] }
  | { kind: "true_false"; value: boolean }
  | { kind: "fill_blank"; blanks: string[][] }
  | { kind: "text"; text: string };

export type UserAnswer =
  | { kind: "single"; choice: string }
  | { kind: "multiple"; choices: string[] }
  | { kind: "true_false"; value: boolean }
  | { kind: "fill_blank"; values: string[] }
  | { kind: "text"; text: string };

export interface QuestionStateView {
  attemptsCount: number;
  correctCount: number;
  wrongCount: number;
  consecutiveCorrect: number;
  isWrong: boolean;
  wrongReason: "wrong" | "unknown" | null;
  isFavorite: boolean;
  lastResult: string | null;
  lastAnsweredAt: string | null;
  srsStage: number;
  srsEase: number;
  srsIntervalMinutes: number;
  srsDueAt: string | null;
  isDue: boolean;
}

export interface QuestionItem {
  id: string;
  bankId: string;
  bankName: string | null;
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
  createdAt: string;
  updatedAt: string;
  state: QuestionStateView;
}

export interface QuestionBankSummary {
  id: string;
  name: string;
  description: string | null;
  targetExamDate: string | null;
  daysUntilExam: number | null;
  shuffleOptionsDefault: boolean;
  wrongAutoResolveStreak: number;
  dailyNewLimit: number;
  dailyPlanMode: "auto" | "custom";
  examFinishBufferDays: number;
  totalQuestions: number;
  answeredCount: number;
  masteredCount: number;
  dueCount: number;
  todayNewRemaining: number;
  wrongCount: number;
  favoriteCount: number;
  officialItemId?: string | null;
  officialVersion?: number | null;
  officialContentSha256?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface PublicOfficialBankItem {
  itemId: string;
  schoolId: string;
  version: number;
  title: string;
  summary: string;
  fileId: string | null;
  contentSha256: string | null;
  questionCount: number | null;
  byteLength: number | null;
  externalUrl: string | null;
  updatedAt: string;
}

export interface OfficialBankCatalogResponse {
  schoolId: string;
  revision: number;
  updatedAt: string;
  fetchedAt: string;
  fromCache: boolean;
  items: PublicOfficialBankItem[];
}

export interface DownloadOfficialBankInput {
  itemId: string;
  fileId: string;
  expectedSha256?: string | null;
  externalUrl?: string | null;
}

export interface OfficialBankDownloadPayload {
  itemId: string;
  contentSha256: string;
  content: string;
}

export interface QuestionBankOverviewSummary {
  bankCount: number;
  totalQuestions: number;
  dueCount: number;
  todayNewRemaining: number;
  todayTotalRemaining: number;
  wrongCount: number;
  favoriteCount: number;
  answeredToday: number;
  primaryBankId?: string | null;
  primaryBankName: string | null;
  nearestExamDays: number | null;
}

export interface TypeCountItem {
  questionType: QuestionType;
  label: string;
  count: number;
}

export interface SectionStats {
  section: string;
  totalCount: number;
  answeredCount: number;
  wrongCount: number;
}

export interface ChapterStats {
  chapter: string;
  totalCount: number;
  answeredCount: number;
  wrongCount: number;
  sections: SectionStats[];
  typeCounts?: TypeCountItem[];
}

export interface ExamReference {
  academicYear: string;
  termCode: string;
  examTypeId: string;
  examId: string;
}

export interface LinkedExamCandidate {
  reference: ExamReference;
  courseName: string;
  examName: string;
  examDate: string;
  startsAt: string;
  endsAt: string;
}

export interface BankExamLink {
  reference: ExamReference;
  courseName: string;
  examName: string;
  startsAt: string;
  endsAt: string;
  confirmedAt: string;
  needsReview: boolean;
}

export interface BankDailyStudyPlan {
  reviewDue: number;
  overdue: number;
  newRemaining: number;
  newTarget: number;
  newCompleted: number;
  unseen: number;
  tomorrowReviewDue: number;
  tomorrowNewTarget: number;
  dailyNewLimit: number;
  dailyPlanMode: "auto" | "custom";
  examFinishBufferDays: number;
  recommendedDailyNew: number | null;
  extraBatchSize: number;
}

export type PracticeMode =
  | "sequential"
  | "random"
  | "topic"
  | "memorize"
  | "wrong"
  | "favorite"
  | "ebbinghaus";

export const PRACTICE_MODE_LABELS: Record<PracticeMode, string> = {
  ebbinghaus: "每日练习",
  sequential: "顺序刷题",
  random: "随机刷题",
  topic: "专项刷题",
  memorize: "背题模式",
  wrong: "错题本",
  favorite: "收藏夹",
};

export interface ActiveSessionBrief {
  id: string;
  mode: PracticeMode;
  currentIndex: number;
  totalCount: number;
  answeredCount: number;
  pendingRetryCount?: number;
  updatedAt: string;
  filterSummary?: string | null;
  filter?: PracticeFilter | null;
}

export interface BankDetailResponse {
  bank: QuestionBankSummary;
  typeCounts: TypeCountItem[];
  chapters: ChapterStats[];
  activeSessions: ActiveSessionBrief[];
  recentExams: ExamSessionSummary[];
  linkedExamCandidates: LinkedExamCandidate[];
  examLink: BankExamLink | null;
  dailyStudyPlan: BankDailyStudyPlan;
}

export interface UpdateBankInput {
  bankId: string;
  name?: string;
  description?: string;
  targetExamDate?: string;
  linkedExam?: ExamReference;
  dailyNewLimit?: number;
  dailyPlanMode?: "auto" | "custom";
  examFinishBufferDays?: number;
  shuffleOptionsDefault?: boolean;
  wrongAutoResolveStreak?: number;
  officialItemId?: string;
  officialVersion?: number;
  officialContentSha256?: string;
}

export interface AiPromptTemplate {
  id: string;
  title: string;
  subtitle: string;
  scenario: string;
  prompt: string;
  sampleOutput: string;
}

export type ImportFormat =
  | "auto"
  | "json"
  | "jsonl"
  | "structured_text"
  | "csv";

export const IMPORT_FORMAT_LABELS: Record<ImportFormat, string> = {
  auto: "自动识别",
  jsonl: "JSONL（每行一题）",
  json: "标准 JSON 题库包",
  structured_text: "规范中文题库文本",
  csv: "CSV 表格",
};

export type DuplicateStrategy = "skip" | "overwrite_meta" | "official_update";

export interface ImportPreviewInput {
  rawText: string;
  formatHint?: ImportFormat;
  targetBankId?: string;
}

export interface ImportSampleItem {
  questionType: QuestionType;
  typeLabel: string;
  chapter: string;
  section: string;
  stem: string;
  optionCount: number;
  hasExplanation: boolean;
}

export interface OfficialUpdatePreview {
  added: number;
  modified: number;
  moved: number;
  unchanged: number;
  obsolete: number;
  protected: number;
  missingSourceIds: number;
  adoptedSourceIds: number;
  checkpoint: string;
}

export interface ImportPreviewResult {
  officialUpdate?: OfficialUpdatePreview | null;
  detectedFormat: ImportFormat;
  suggestedBankName: string | null;
  totalParsed: number;
  validCount: number;
  duplicateInPayload: number;
  duplicateInTargetBank: number;
  truncatedTailIgnored: boolean;
  warnings: string[];
  typeCounts: TypeCountItem[];
  chapters: string[];
  sampleQuestions: ImportSampleItem[];
}

export interface ImportCommitInput {
  linkedExam?: ExamReference;
  examAccountKey?: string;
  bankId?: string;
  officialBankId?: string;
  officialItemId?: string;
  officialVersion?: number;
  officialContentSha256?: string;
  removeObsoleteOfficial?: boolean;
  expectedOfficialCheckpoint?: string;
  expectedQuestionCount?: number;
  newBankName?: string;
  description?: string;
  targetExamDate?: string;
  rawText: string;
  formatHint?: ImportFormat;
  duplicateStrategy?: DuplicateStrategy;
}

export interface ImportCommitResult {
  bankId: string;
  bankName: string;
  insertedCount: number;
  updatedCount: number;
  skippedCount: number;
  removedCount?: number;
  truncatedTailIgnored: boolean;
  warningCount: number;
}

export interface UpsertQuestionInput {
  id?: string;
  bankId?: string;
  newBankName?: string;
  questionType: QuestionType;
  typeLabel?: string;
  chapter?: string;
  section?: string;
  stem: string;
  options?: QuestionOption[];
  answer: QuestionAnswer;
  explanation?: string;
  userNote?: string;
}

export interface SearchQuestionsInput {
  query: string;
  bankId?: string;
  chapter?: string;
  questionType?: QuestionType;
  typeLabel?: string;
  onlyWrong?: boolean;
  onlyFavorite?: boolean;
  limit?: number;
  offset?: number;
}

export interface SearchQuestionsResult {
  items: QuestionItem[];
  totalMatched: number;
  usedFts: boolean;
}

export interface PracticeFilter {
  chapters?: string[];
  sections?: string[];
  questionTypes?: QuestionType[];
  typeLabels?: string[];
  onlyUnanswered?: boolean;
  onlyWrong?: boolean;
  shuffleOptions?: boolean;
  shuffleQuestions?: boolean;
  limit?: number;
  customQuestionIds?: string[];
  extraNewCount?: number;
  dailyKind?: "study" | "review";
}

export interface StartPracticeInput {
  bankId: string;
  mode: PracticeMode;
  filter?: PracticeFilter;
  forceNew?: boolean;
  resumeSessionId?: string;
}

export type PracticeSlotResult = "correct" | "wrong" | "unknown" | "partial";

export interface PracticeSessionSlot {
  id: string;
  questionId: string;
  isRetry: boolean;
  retryOf?: string;
  userAnswer: UserAnswer | null;
  result: PracticeSlotResult | null;
  ratedValue: number | null;
  canOverrideCorrect: boolean;
  reviewLogId: number | null;
  revealed: boolean;
  priorState?: QuestionStateView | null;
  appliedState?: QuestionStateView | null;
  learningEventId?: string | null;
}

export interface PracticeSessionDetail {
  studyDay?: string;
  /** 本轮暂时移出队列的草稿，恢复题位时原样取回。仅网页端本机保存。 */
  suspendedSlots?: PracticeSessionSlot[];
  filter?: PracticeFilter;
  id: string;
  bankId: string;
  bankName: string;
  targetExamDate: string | null;
  mode: PracticeMode;
  shuffleOptions: boolean;
  currentIndex: number;
  currentSlotId: string | null;
  answeredCount: number;
  correctCount: number;
  unknownCount: number;
  status: string;
  resumed: boolean;
  bankUnseenCount: number;
  extraBatchSize: number;
  questions: QuestionItem[];
  slots: PracticeSessionSlot[];
}

export interface SubmitAnswerInput {
  sessionId: string;
  slotId: string;
  enqueueRetry?: boolean;
  questionId: string;
  sourceMode: PracticeMode;
  userAnswer: UserAnswer;
}

export interface SubmitAnswerResult {
  questionId: string;
  isCorrect: boolean;
  canOverrideCorrect: boolean;
  expectedAnswer: QuestionAnswer;
  explanation: string | null;
  state: QuestionStateView;
  reviewLogId: number;
  slots: PracticeSessionSlot[];
}

export interface RateMemoryInput {
  sessionId: string;
  slotId: string;
  enqueueRetry?: boolean;
  questionId: string;
  sourceMode: PracticeMode;
  rating: 1 | 3;
  overrideAsCorrect?: boolean;
  replaceLogId?: number | null;
}

export interface RateMemoryResult {
  questionId: string;
  rating: number;
  state: QuestionStateView;
  reviewLogId: number;
  slots: PracticeSessionSlot[];
}

export interface SavePracticeSlotInput {
  sessionId: string;
  slotId: string;
  userAnswer?: UserAnswer | null;
  revealed?: boolean;
}

export interface PracticeAnswerChangeResult {
  state: QuestionStateView;
  slots: PracticeSessionSlot[];
}

export interface ReviewForecastPoint {
  date: string;
  label: string;
  dueCount: number;
  overdueCount: number;
  dueNowCount: number;
  isExamDay: boolean;
}

export interface DailyReviewTrendPoint {
  date: string;
  label: string;
  totalCount: number;
  newCount: number;
  reviewCount: number;
  passCount: number;
  accuracyPct: number | null;
}

export interface ForgettingCurvePoint {
  key: string;
  label: string;
  intervalMinutes: number;
  standardRetention: number;
  estimatedRetention: number | null;
  observedRecall: number | null;
  sampleCount: number;
}

export interface MemoryStageDistribution {
  unseen: number;
  shortTerm: number;
  mediumTerm: number;
  longTerm: number;
}

export interface GlobalCalibrationStats {
  intervalScale: number;
  sampleCount: number;
  observedRecallPct: number | null;
  confidencePct: number;
  active: boolean;
}

export interface BankMemoryAnalytics {
  bankId: string | null;
  totalQuestions: number;
  learnedCount: number;
  masteredCount: number;
  dueNowCount: number;
  dueTodayCount: number;
  overdueCount: number;
  currentRetentionPct: number | null;
  targetExamDate: string | null;
  daysUntilExam: number | null;
  forecast14d: ReviewForecastPoint[];
  dailyTrend30d: DailyReviewTrendPoint[];
  forgettingCurve: ForgettingCurvePoint[];
  stageDistribution: MemoryStageDistribution;
  totalReviewPairs: number;
  intervalScale: number;
  calibration: GlobalCalibrationStats;
}

export interface ExamTypeRule {
  typeLabel: string;
  count: number;
  scorePerQuestion: number;
}

export interface ExamConfigInput {
  bankId: string;
  title?: string;
  durationMinutes: number;
  chapters?: string[];
  typeRules: ExamTypeRule[];
}

export interface ExamSessionSummary {
  id: string;
  bankId: string;
  title: string;
  durationMinutes: number;
  totalScore: number;
  earnedScore: number | null;
  status: "in_progress" | "pending_self_grade" | "completed" | string;
  questionCount: number;
  startedAt: string;
  submittedAt: string | null;
  elapsedSeconds: number;
}

export interface ExamItemDetail {
  itemOrder: number;
  maxScore: number;
  gradingRevision?: number;
  userAnswer: UserAnswer | null;
  isFlagged: boolean;
  isCorrect: boolean | null;
  earnedScore: number | null;
  question: QuestionItem;
}

export interface ExamSessionDetail {
  summary: ExamSessionSummary;
  bankName: string;
  objectiveEarned: number;
  objectiveTotal: number;
  subjectiveTotal: number;
  pendingSubjectiveCount: number;
  wrongQuestionIds: string[];
  items: ExamItemDetail[];
}

export interface FinalExamAnswer {
  questionId: string;
  userAnswer: UserAnswer | null;
  isFlagged: boolean;
}

export interface SaveExamAnswerInput {
  examId: string;
  questionId: string;
  userAnswer?: UserAnswer;
  isFlagged?: boolean;
  elapsedSeconds?: number;
}

export interface SubjectiveGradeItem {
  questionId: string;
  earnedScore: number;
  addToWrong?: boolean;
}

export interface GradeExamSubjectiveInput {
  examId: string;
  grades: SubjectiveGradeItem[];
}

export type ExportFormat = "jsonl" | "json" | "markdown_wrong";

export interface ExportBankInput {
  bankId: string;
  format?: ExportFormat;
  shareOnMobile?: boolean;
}

export interface ExportBankResult {
  bankName: string;
  fileName: string;
  filePath: string;
  bytes: number;
  questionCount: number;
  openedLocation: boolean;
  sharedViaSystem: boolean;
  exportedAt: string;
  content: string;
}

/** 将结构化答案格式化为面向用户的清晰可读文本。 */
export function formatQuestionAnswerText(answer: QuestionAnswer): string {
  switch (answer.kind) {
    case "single":
      return answer.choice;
    case "multiple":
      return answer.choices.join("、");
    case "true_false":
      return answer.value ? "正确" : "错误";
    case "fill_blank":
      return answer.blanks
        .map((slot, idx) => {
          const primary = slot[0] ?? "";
          const alts = slot.slice(1).filter((s) => s !== primary);
          const merged =
            alts.length > 0 ? `${primary}（或 ${alts.join(" / ")}）` : primary;
          return answer.blanks.length > 1 ? `(${idx + 1}) ${merged}` : merged;
        })
        .join("；");
    case "text":
      return answer.text;
  }
}

export function formatUserAnswerText(answer: UserAnswer | null): string {
  if (!answer) return "未作答";
  switch (answer.kind) {
    case "single":
      return answer.choice || "未作答";
    case "multiple":
      return answer.choices.length > 0 ? answer.choices.join("、") : "未作答";
    case "true_false":
      return answer.value ? "正确" : "错误";
    case "fill_blank":
      return answer.values.some((v) => v.trim())
        ? answer.values
            .map((v, idx) =>
              answer.values.length > 1 ? `(${idx + 1}) ${v || "未填"}` : v || "未填"
            )
            .join("；")
        : "未作答";
    case "text":
      return answer.text.trim() || "未作答";
  }
}
