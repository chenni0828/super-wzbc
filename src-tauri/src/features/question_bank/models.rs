use serde::{Deserialize, Serialize};

/// 底层通用答题交互内核（5 类正交交互模型，与具体学科展示题型名 `type_label` 解耦）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum QuestionType {
    SingleChoice,
    MultipleChoice,
    TrueFalse,
    FillBlank,
    OpenEnded,
}

impl QuestionType {
    pub fn as_db_str(self) -> &'static str {
        match self {
            Self::SingleChoice => "single_choice",
            Self::MultipleChoice => "multiple_choice",
            Self::TrueFalse => "true_false",
            Self::FillBlank => "fill_blank",
            Self::OpenEnded => "open_ended",
        }
    }

    pub fn from_db_str(raw: &str) -> Option<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "single_choice" | "single" | "choice" | "sc" => Some(Self::SingleChoice),
            "multiple_choice" | "multi" | "multiple" | "mc" => Some(Self::MultipleChoice),
            "true_false" | "judge" | "boolean" | "tf" => Some(Self::TrueFalse),
            "fill_blank" | "blank" | "fill" | "fb" => Some(Self::FillBlank),
            "open_ended" | "open" | "subjective" | "essay" | "text" | "qa" => Some(Self::OpenEnded),
            _ => None,
        }
    }

    pub fn default_label_cn(self) -> &'static str {
        match self {
            Self::SingleChoice => "单选题",
            Self::MultipleChoice => "多选题",
            Self::TrueFalse => "判断题",
            Self::FillBlank => "填空题",
            Self::OpenEnded => "主观题",
        }
    }

    pub fn sort_rank(self) -> u8 {
        match self {
            Self::SingleChoice => 0,
            Self::MultipleChoice => 1,
            Self::TrueFalse => 2,
            Self::FillBlank => 3,
            Self::OpenEnded => 4,
        }
    }

    pub fn is_objective(self) -> bool {
        matches!(
            self,
            Self::SingleChoice | Self::MultipleChoice | Self::TrueFalse | Self::FillBlank
        )
    }

    pub fn all() -> &'static [QuestionType] {
        &[
            Self::SingleChoice,
            Self::MultipleChoice,
            Self::TrueFalse,
            Self::FillBlank,
            Self::OpenEnded,
        ]
    }
}

/// 规范化业务展示题型名称（留空时回退至底层交互内核的默认中文名）。
pub fn resolve_type_label(question_type: QuestionType, raw_label: Option<&str>) -> String {
    let cleaned = raw_label
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| s.chars().take(24).collect::<String>());
    cleaned.unwrap_or_else(|| question_type.default_label_cn().to_string())
}

/// 题目选项项（如 key = "A", text = "B200"）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuestionOption {
    pub key: String,
    pub text: String,
}

/// 结构化标准答案。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum QuestionAnswer {
    Single {
        choice: String,
    },
    Multiple {
        choices: Vec<String>,
    },
    TrueFalse {
        value: bool,
    },
    /// 填空题按空分组，每一空允许多个同义可接受答案（如 `["X+A", "PC值加形式地址"]`）。
    FillBlank {
        blanks: Vec<Vec<String>>,
    },
    /// 简答题与计算综合题参考答案。
    Text {
        text: String,
    },
}

/// 用户作答载荷。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum UserAnswer {
    Single { choice: String },
    Multiple { choices: Vec<String> },
    TrueFalse { value: bool },
    FillBlank { values: Vec<String> },
    Text { text: String },
}

/// 单题学习进度、错题/收藏与艾宾浩斯记忆曲线状态。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuestionStateView {
    pub attempts_count: u32,
    pub correct_count: u32,
    pub wrong_count: u32,
    pub consecutive_correct: u32,
    pub is_wrong: bool,
    #[serde(default)]
    pub wrong_reason: Option<WrongReason>,
    pub is_favorite: bool,
    pub last_result: Option<String>,
    pub last_answered_at: Option<String>,
    pub srs_stage: u32,
    pub srs_ease: f64,
    pub srs_interval_minutes: i64,
    pub srs_due_at: Option<String>,
    pub is_due: bool,
}

impl Default for QuestionStateView {
    fn default() -> Self {
        Self {
            attempts_count: 0,
            correct_count: 0,
            wrong_count: 0,
            consecutive_correct: 0,
            is_wrong: false,
            wrong_reason: None,
            is_favorite: false,
            last_result: None,
            last_answered_at: None,
            srs_stage: 0,
            srs_ease: 2.5,
            srs_interval_minutes: 0,
            srs_due_at: None,
            is_due: false,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WrongReason {
    Wrong,
    Unknown,
}

impl WrongReason {
    pub fn from_db(value: Option<&str>, is_wrong: bool) -> Option<Self> {
        if !is_wrong {
            return None;
        }
        Some(match value {
            Some("unknown") => Self::Unknown,
            _ => Self::Wrong,
        })
    }

    pub fn as_db_str(self) -> &'static str {
        match self {
            Self::Wrong => "wrong",
            Self::Unknown => "unknown",
        }
    }
}

/// 完整题目条目（包含状态与可选所属题库名称）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuestionItem {
    pub id: String,
    pub bank_id: String,
    pub bank_name: Option<String>,
    pub question_type: QuestionType,
    pub type_label: String,
    pub chapter: String,
    pub section: String,
    pub order_in_bank: i64,
    pub stem: String,
    pub options: Vec<QuestionOption>,
    pub answer: QuestionAnswer,
    pub explanation: Option<String>,
    pub user_note: Option<String>,
    pub created_at: String,
    pub updated_at: String,
    pub state: QuestionStateView,
}

/// 解析阶段的标准草稿题目（尚未入库）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DraftQuestion {
    pub question_type: QuestionType,
    pub type_label: String,
    pub chapter: String,
    pub section: String,
    pub stem: String,
    pub options: Vec<QuestionOption>,
    pub answer: QuestionAnswer,
    pub explanation: Option<String>,
    pub fingerprint: String,
}

/// 题库列表概要。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuestionBankSummary {
    pub id: String,
    pub name: String,
    pub description: Option<String>,
    pub course_name: Option<String>,
    pub target_exam_date: Option<String>,
    pub days_until_exam: Option<i64>,
    pub shuffle_options_default: bool,
    pub wrong_auto_resolve_streak: u32,
    pub daily_new_limit: u32,
    pub daily_plan_mode: String,
    pub exam_finish_buffer_days: u32,
    pub total_questions: u32,
    pub answered_count: u32,
    pub mastered_count: u32,
    pub due_count: u32,
    pub today_new_remaining: u32,
    pub wrong_count: u32,
    pub favorite_count: u32,
    pub created_at: String,
    pub updated_at: String,
}

/// 首页指标卡与功能箱状态行使用的聚合摘要。
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuestionBankOverviewSummary {
    pub bank_count: u32,
    pub total_questions: u32,
    pub due_count: u32,
    pub today_new_remaining: u32,
    pub today_total_remaining: u32,
    pub wrong_count: u32,
    pub favorite_count: u32,
    pub answered_today: u32,
    pub primary_bank_id: Option<String>,
    pub primary_bank_name: Option<String>,
    pub nearest_exam_days: Option<i64>,
}

/// 题型计数统计（按题库中实际存在的展示题型名 `label` 聚合，并附代表交互内核 `question_type`）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TypeCountItem {
    pub question_type: QuestionType,
    pub label: String,
    pub count: u32,
}

/// 小节统计。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SectionStats {
    pub section: String,
    pub total_count: u32,
    pub answered_count: u32,
    pub wrong_count: u32,
}

/// 章节统计。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChapterStats {
    pub chapter: String,
    pub total_count: u32,
    pub answered_count: u32,
    pub wrong_count: u32,
    pub sections: Vec<SectionStats>,
    #[serde(default)]
    pub type_counts: Vec<TypeCountItem>,
}

/// 来自教务考试表的可关联考试候选。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LinkedExamCandidate {
    pub reference: crate::features::exams::models::ExamReference,
    pub course_name: String,
    pub exam_name: String,
    pub exam_date: String,
    pub starts_at: String,
    pub ends_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BankExamLink {
    pub reference: crate::features::exams::models::ExamReference,
    pub course_name: String,
    pub exam_name: String,
    pub starts_at: String,
    pub ends_at: String,
    pub confirmed_at: String,
    pub needs_review: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BankDailyStudyPlan {
    pub review_due: u32,
    pub overdue: u32,
    pub new_remaining: u32,
    pub new_target: u32,
    pub new_completed: u32,
    pub unseen: u32,
    pub tomorrow_review_due: u32,
    pub tomorrow_new_target: u32,
    pub daily_new_limit: u32,
    pub daily_plan_mode: String,
    pub exam_finish_buffer_days: u32,
    pub recommended_daily_new: Option<u32>,
    pub extra_batch_size: u32,
}

/// 活跃练习会话摘要（用于工作台显示「继续上次进度」）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ActiveSessionBrief {
    pub id: String,
    pub mode: PracticeMode,
    pub current_index: usize,
    pub total_count: usize,
    pub answered_count: usize,
    pub updated_at: String,
    pub filter_summary: Option<String>,
    pub filter: Option<PracticeFilter>,
}

/// 单题库工作台详情响应。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BankDetailResponse {
    pub bank: QuestionBankSummary,
    pub type_counts: Vec<TypeCountItem>,
    pub chapters: Vec<ChapterStats>,
    pub active_sessions: Vec<ActiveSessionBrief>,
    pub recent_exams: Vec<ExamSessionSummary>,
    pub linked_exam_candidates: Vec<LinkedExamCandidate>,
    pub exam_link: Option<BankExamLink>,
    pub daily_study_plan: BankDailyStudyPlan,
}

/// 题库元数据更新输入。
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateBankInput {
    pub bank_id: String,
    pub name: Option<String>,
    pub description: Option<String>,
    pub course_name: Option<String>,
    /// 传入 `Some("")` 表示清空考试日期；传入 `Some("YYYY-MM-DD")` 表示更新；`None` 表示不改。
    pub target_exam_date: Option<String>,
    pub linked_exam: Option<crate::features::exams::models::ExamReference>,
    pub daily_new_limit: Option<u32>,
    pub daily_plan_mode: Option<String>,
    pub exam_finish_buffer_days: Option<u32>,
    pub shuffle_options_default: Option<bool>,
    pub wrong_auto_resolve_streak: Option<u32>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BankIdInput {
    pub bank_id: String,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MemoryAnalyticsInput {
    pub bank_id: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResetBankProgressInput {
    pub bank_id: String,
    /// `all` 清空所有作答与艾宾浩斯进度；`wrong_only` 仅清空错题标记。
    pub scope: Option<String>,
}

/// AI 提示词工坊模板。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiPromptTemplate {
    pub id: String,
    pub title: String,
    pub subtitle: String,
    pub scenario: String,
    pub prompt: String,
    pub sample_output: String,
}

/// 导入解析格式。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ImportFormat {
    Auto,
    Json,
    Jsonl,
    StructuredText,
    Csv,
}

/// 重复题处理策略。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DuplicateStrategy {
    Skip,
    OverwriteMeta,
}

impl Default for DuplicateStrategy {
    fn default() -> Self {
        Self::Skip
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportPreviewInput {
    pub raw_text: String,
    pub format_hint: Option<ImportFormat>,
    pub target_bank_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportSampleItem {
    pub question_type: QuestionType,
    pub type_label: String,
    pub chapter: String,
    pub section: String,
    pub stem: String,
    pub option_count: usize,
    pub has_explanation: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportPreviewResult {
    pub detected_format: ImportFormat,
    pub suggested_bank_name: Option<String>,
    pub total_parsed: usize,
    pub valid_count: usize,
    pub duplicate_in_payload: usize,
    pub duplicate_in_target_bank: usize,
    pub truncated_tail_ignored: bool,
    pub warnings: Vec<String>,
    pub type_counts: Vec<TypeCountItem>,
    pub chapters: Vec<String>,
    pub sample_questions: Vec<ImportSampleItem>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportCommitInput {
    pub linked_exam: Option<crate::features::exams::models::ExamReference>,
    pub exam_account_key: Option<String>,
    pub bank_id: Option<String>,
    pub new_bank_name: Option<String>,
    pub description: Option<String>,
    pub course_name: Option<String>,
    pub target_exam_date: Option<String>,
    pub raw_text: String,
    pub format_hint: Option<ImportFormat>,
    pub duplicate_strategy: Option<DuplicateStrategy>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportCommitResult {
    pub bank_id: String,
    pub bank_name: String,
    pub inserted_count: usize,
    pub updated_count: usize,
    pub skipped_count: usize,
    pub truncated_tail_ignored: bool,
    pub warning_count: usize,
}

/// 手动新增或编辑单题输入。
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpsertQuestionInput {
    pub id: Option<String>,
    pub bank_id: Option<String>,
    pub new_bank_name: Option<String>,
    pub question_type: QuestionType,
    pub type_label: Option<String>,
    pub chapter: Option<String>,
    pub section: Option<String>,
    pub stem: String,
    pub options: Option<Vec<QuestionOption>>,
    pub answer: QuestionAnswer,
    pub explanation: Option<String>,
    pub user_note: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuestionIdInput {
    pub question_id: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ToggleFavoriteInput {
    pub question_id: String,
    pub is_favorite: Option<bool>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateNoteInput {
    pub question_id: String,
    pub note: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchQuestionsInput {
    pub query: String,
    pub bank_id: Option<String>,
    pub chapter: Option<String>,
    pub question_type: Option<QuestionType>,
    pub type_label: Option<String>,
    pub only_wrong: Option<bool>,
    pub only_favorite: Option<bool>,
    pub limit: Option<usize>,
    pub offset: Option<usize>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchQuestionsResult {
    pub items: Vec<QuestionItem>,
    pub total_matched: usize,
    pub used_fts: bool,
}

/// 练习 / 背题 / 艾宾浩斯复习模式。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PracticeMode {
    Sequential,
    Random,
    Topic,
    Memorize,
    Wrong,
    Favorite,
    Ebbinghaus,
}

impl PracticeMode {
    pub fn as_db_str(self) -> &'static str {
        match self {
            Self::Sequential => "sequential",
            Self::Random => "random",
            Self::Topic => "topic",
            Self::Memorize => "memorize",
            Self::Wrong => "wrong",
            Self::Favorite => "favorite",
            Self::Ebbinghaus => "ebbinghaus",
        }
    }

    pub fn from_db_str(raw: &str) -> Option<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "sequential" => Some(Self::Sequential),
            "random" => Some(Self::Random),
            "topic" => Some(Self::Topic),
            "memorize" => Some(Self::Memorize),
            "wrong" => Some(Self::Wrong),
            "favorite" => Some(Self::Favorite),
            "ebbinghaus" => Some(Self::Ebbinghaus),
            _ => None,
        }
    }
}

/// 专项刷题与练习过滤条件。
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PracticeFilter {
    #[serde(default)]
    pub chapters: Vec<String>,
    #[serde(default)]
    pub sections: Vec<String>,
    #[serde(default)]
    pub question_types: Vec<QuestionType>,
    #[serde(default)]
    pub type_labels: Vec<String>,
    pub only_unanswered: Option<bool>,
    pub only_wrong: Option<bool>,
    pub shuffle_options: Option<bool>,
    pub shuffle_questions: Option<bool>,
    pub limit: Option<usize>,
    pub custom_question_ids: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub extra_new_count: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub advance_review_tomorrow: Option<bool>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StartPracticeInput {
    pub bank_id: String,
    pub mode: PracticeMode,
    pub filter: Option<PracticeFilter>,
    /// 为 true 时忽略旧断点，重新创建会话。
    pub force_new: Option<bool>,
    /// 若指定，优先按精确会话 ID 恢复未完成的练习断点（不会覆盖专项筛选）。
    pub resume_session_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PracticeSessionDetail {
    pub id: String,
    pub bank_id: String,
    pub bank_name: String,
    pub target_exam_date: Option<String>,
    pub mode: PracticeMode,
    pub shuffle_options: bool,
    pub current_index: usize,
    pub answered_count: usize,
    pub correct_count: usize,
    pub unknown_count: usize,
    pub current_slot_id: Option<String>,
    pub status: String,
    pub resumed: bool,
    pub bank_unseen_count: u32,
    pub extra_batch_size: u32,
    pub questions: Vec<QuestionItem>,
    pub slots: Vec<PracticeSessionSlot>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PracticeResult {
    Correct,
    Wrong,
    Unknown,
    Partial,
}

impl PracticeResult {
    pub fn from_db(value: &str) -> Option<Self> {
        match value {
            "correct" => Some(Self::Correct),
            "wrong" => Some(Self::Wrong),
            "unknown" => Some(Self::Unknown),
            "partial" => Some(Self::Partial),
            _ => None,
        }
    }

    pub fn as_db_str(self) -> &'static str {
        match self {
            Self::Correct => "correct",
            Self::Wrong => "wrong",
            Self::Unknown => "unknown",
            Self::Partial => "partial",
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PracticeSessionSlot {
    pub id: String,
    pub question_id: String,
    pub is_retry: bool,
    pub user_answer: Option<UserAnswer>,
    pub result: Option<PracticeResult>,
    pub rated_value: Option<u8>,
    pub can_override_correct: bool,
    pub revealed: bool,
    pub review_log_id: Option<i64>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SavePracticeSlotInput {
    pub session_id: String,
    pub slot_id: String,
    #[serde(default, deserialize_with = "deserialize_user_answer_patch")]
    pub user_answer: Option<Option<UserAnswer>>,
    pub revealed: Option<bool>,
}

fn deserialize_user_answer_patch<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<Option<UserAnswer>>, D::Error> {
    Option::<UserAnswer>::deserialize(deserializer).map(Some)
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MarkPracticeUnknownInput {
    pub replace_log_id: Option<i64>,
    pub session_id: String,
    pub slot_id: String,
    pub enqueue_retry: Option<bool>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UndoPracticeAnswerInput {
    pub session_id: String,
    pub slot_id: String,
    pub expected_review_log_id: i64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PracticeMutationResult {
    pub slots: Vec<PracticeSessionSlot>,
    pub state: QuestionStateView,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SubmitAnswerInput {
    pub session_id: String,
    pub slot_id: String,
    pub enqueue_retry: Option<bool>,
    pub question_id: String,
    pub source_mode: PracticeMode,
    pub user_answer: UserAnswer,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SubmitAnswerResult {
    pub question_id: String,
    pub is_correct: bool,
    pub can_override_correct: bool,
    pub expected_answer: QuestionAnswer,
    pub explanation: Option<String>,
    pub state: QuestionStateView,
    pub review_log_id: i64,
    pub slots: Vec<PracticeSessionSlot>,
}

/// 记忆曲线反馈（主观题自评 / 客观题微调 / 填空题手动纠偏「我答对了」）。
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RateMemoryInput {
    pub session_id: String,
    pub slot_id: String,
    pub enqueue_retry: Option<bool>,
    pub question_id: String,
    pub source_mode: PracticeMode,
    /// 1 = 忘了/答错，2 = 模糊，3 = 记住/已掌握
    pub rating: u8,
    /// 为 true 时表示对刚判错的填空题执行「我答对了」纠偏，修正正误计数。
    pub override_as_correct: Option<bool>,
    /// 同一槽位微调或改选档位时需就地覆写的 `qb_review_logs.id`，避免日志重复写入。
    #[serde(default)]
    pub replace_log_id: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RateMemoryResult {
    pub question_id: String,
    pub rating: u8,
    pub state: QuestionStateView,
    pub review_log_id: i64,
    pub slots: Vec<PracticeSessionSlot>,
}

/// 未来单日待复习规划点（用于「复习规划」折线图）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReviewForecastPoint {
    pub date: String,
    pub label: String,
    /// 该日计划到期题量（首日包含历史已逾期堆积题量）
    pub due_count: u32,
    /// 仅首日可能 > 0：其中属于今日之前已逾期的堆积题量
    pub overdue_count: u32,
    /// 仅首日有意义：当前时刻已到期、立即可复习的题量
    pub due_now_count: u32,
    pub is_exam_day: bool,
}

/// 历史单日学习与复习趋势点（用于「学习趋势」折线图）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DailyReviewTrendPoint {
    pub date: String,
    pub label: String,
    pub total_count: u32,
    pub new_count: u32,
    pub review_count: u32,
    pub pass_count: u32,
    pub accuracy_pct: Option<u32>,
}

/// 艾宾浩斯遗忘曲线刻度点（对比经典艾宾浩斯参考、本题库推演曲线与历史日志实测召回率）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ForgettingCurvePoint {
    pub key: String,
    pub label: String,
    pub interval_minutes: i64,
    pub standard_retention: f64,
    pub estimated_retention: Option<f64>,
    pub observed_recall: Option<f64>,
    pub sample_count: u32,
}

/// 记忆阶段分布汇总（用于曲线页底部 4 阶段掌握度进度条）。
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MemoryStageDistribution {
    pub unseen: u32,
    pub short_term: u32,
    pub medium_term: u32,
    pub long_term: u32,
}

/// 全库个性化记忆校准状态（跨所有题库与正式学习模式统一估算并应用）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GlobalCalibrationStats {
    pub interval_scale: f64,
    pub sample_count: u32,
    pub observed_recall_pct: Option<u32>,
    pub confidence_pct: u32,
    pub active: bool,
}

/// 艾宾浩斯记忆分析响应（`bank_id = None` 时为全部题库全局汇总，否则为指定单题库）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BankMemoryAnalytics {
    pub bank_id: Option<String>,
    pub total_questions: u32,
    pub learned_count: u32,
    pub mastered_count: u32,
    pub due_now_count: u32,
    pub due_today_count: u32,
    pub overdue_count: u32,
    pub current_retention_pct: Option<u32>,
    pub target_exam_date: Option<String>,
    pub days_until_exam: Option<i64>,
    pub forecast_14d: Vec<ReviewForecastPoint>,
    pub daily_trend_30d: Vec<DailyReviewTrendPoint>,
    pub forgetting_curve: Vec<ForgettingCurvePoint>,
    pub stage_distribution: MemoryStageDistribution,
    pub total_review_pairs: u32,
    pub interval_scale: f64,
    pub calibration: GlobalCalibrationStats,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateSessionCursorInput {
    pub session_id: String,
    pub slot_id: String,
    pub mark_completed: Option<bool>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionIdInput {
    pub session_id: String,
}

/// 模拟考试分题型出题规则（按题库真实展示题型名 `type_label` 抽题配分）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExamTypeRule {
    pub type_label: String,
    pub count: usize,
    pub score_per_question: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExamConfigInput {
    pub bank_id: String,
    pub title: Option<String>,
    pub duration_minutes: u32,
    #[serde(default)]
    pub chapters: Vec<String>,
    pub type_rules: Vec<ExamTypeRule>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExamSessionSummary {
    pub id: String,
    pub bank_id: String,
    pub title: String,
    pub duration_minutes: u32,
    pub total_score: f64,
    pub earned_score: Option<f64>,
    pub status: String,
    pub question_count: usize,
    pub started_at: String,
    pub submitted_at: Option<String>,
    pub elapsed_seconds: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExamItemDetail {
    pub item_order: usize,
    pub max_score: f64,
    pub user_answer: Option<UserAnswer>,
    pub is_flagged: bool,
    pub is_correct: Option<bool>,
    pub earned_score: Option<f64>,
    pub question: QuestionItem,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExamSessionDetail {
    pub summary: ExamSessionSummary,
    pub bank_name: String,
    pub objective_earned: f64,
    pub objective_total: f64,
    pub subjective_total: f64,
    pub pending_subjective_count: usize,
    pub wrong_question_ids: Vec<String>,
    pub items: Vec<ExamItemDetail>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveExamAnswerInput {
    pub exam_id: String,
    pub question_id: String,
    pub user_answer: Option<UserAnswer>,
    pub is_flagged: Option<bool>,
    pub elapsed_seconds: Option<i64>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FinalExamAnswer {
    pub question_id: String,
    // 显式 null 表示未作答，缺少该字段则拒绝交卷。
    #[serde(deserialize_with = "Deserialize::deserialize")]
    pub user_answer: Option<UserAnswer>,
    pub is_flagged: bool,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SubmitExamInput {
    pub answers: Vec<FinalExamAnswer>,
    pub exam_id: String,
    pub elapsed_seconds: i64,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SubjectiveGradeItem {
    pub question_id: String,
    pub earned_score: f64,
    pub add_to_wrong: Option<bool>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GradeExamSubjectiveInput {
    pub exam_id: String,
    pub grades: Vec<SubjectiveGradeItem>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExamIdInput {
    pub exam_id: String,
}

/// 题库导出参数与结果。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ExportFormat {
    Json,
    Jsonl,
    MarkdownWrong,
}

impl Default for ExportFormat {
    fn default() -> Self {
        Self::Jsonl
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportBankInput {
    pub bank_id: String,
    pub format: Option<ExportFormat>,
    pub share_on_mobile: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportBankResult {
    pub bank_name: String,
    pub file_name: String,
    pub file_path: String,
    pub bytes: usize,
    pub question_count: usize,
    pub opened_location: bool,
    pub shared_via_system: bool,
    pub exported_at: String,
    pub content: String,
}
