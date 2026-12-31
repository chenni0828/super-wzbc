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
    Single { choice: String },
    Multiple { choices: Vec<String> },
    TrueFalse { value: bool },
    FillBlank { blanks: Vec<Vec<String>> },
    Text { text: String },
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
    /// 预计回忆率降至 80% 的分钟数，不受考期影响。
    pub srs_interval_minutes: i64,
    /// 持久化日常日期，考前调整只用于展示及选题。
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
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub official_item_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub official_version: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub official_content_sha256: Option<String>,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TypeCountItem {
    pub question_type: QuestionType,
    pub label: String,
    pub count: u32,
}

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

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ImportFormat {
    Auto,
    Json,
    Jsonl,
    StructuredText,
    Csv,
}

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
pub struct ForgettingCurvePoint {
    pub key: String,
    pub label: String,
    pub interval_minutes: i64,
    pub standard_retention: f64,
    pub estimated_retention: Option<f64>,
    pub observed_recall: Option<f64>,
    pub sample_count: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GlobalCalibrationStats {
    pub interval_scale: f64,
    pub sample_count: u32,
    pub observed_recall_pct: Option<u32>,
    pub confidence_pct: u32,
    pub active: bool,
}

// ============================================================================
// v0.3.0 Append-Only Learning Event Model & MCP Precomputed Study Snapshot
// ============================================================================

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LearningEventType {
    /// 正式判分事件，按最终正误计入学习历史。
    Attempt,
    /// 撤销指定历史事件（通过 target_event_id 引用）
    Revoke,
    /// 收藏 / 取消收藏状态切换
    FavoriteSet,
    /// 手动移出错题本
    WrongDismiss,
    /// 重置某题库学习进度（清空该题库在该时间点之前的作答投影）
    BankProgressReset,
}

impl LearningEventType {
    pub fn as_db_str(self) -> &'static str {
        match self {
            Self::Attempt => "attempt",
            Self::Revoke => "revoke",
            Self::FavoriteSet => "favorite_set",
            Self::WrongDismiss => "wrong_dismiss",
            Self::BankProgressReset => "bank_progress_reset",
        }
    }

    pub fn from_db_str(raw: &str) -> Option<Self> {
        match raw {
            "attempt" => Some(Self::Attempt),
            "revoke" => Some(Self::Revoke),
            "favorite_set" => Some(Self::FavoriteSet),
            "wrong_dismiss" => Some(Self::WrongDismiss),
            "bank_progress_reset" => Some(Self::BankProgressReset),
            _ => None,
        }
    }
}

/// 不可变追加式学习事件（跨 Windows / Android / Web 三端无冲突合并的唯一事实源）。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LearningEvent {
    pub event_id: String,
    pub bank_id: String,
    pub question_id: Option<String>,
    pub event_type: LearningEventType,
    pub target_event_id: Option<String>,
    pub source_mode: Option<String>,
    pub rating: Option<u8>,
    pub result: Option<PracticeResult>,
    pub is_correct: Option<bool>,
    pub is_in_session_retry: bool,
    pub favorite_value: Option<bool>,
    /// 重置范围："all" | "wrong_only"
    pub reset_scope: Option<String>,
    pub device_id: String,
    pub client_ts: String,
    pub server_seq: Option<i64>,
}

/// 供事件重放使用的题库级轻量配置。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BankReplayConfig {
    pub bank_id: String,
    pub bank_name: String,
    pub wrong_auto_resolve_streak: u32,
    pub target_exam_date: Option<String>,
}

/// 供 MCP 摘要投影使用的题目元信息。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuestionMetaLite {
    pub question_id: String,
    pub bank_id: String,
    pub chapter: String,
    pub section: String,
    pub question_type: QuestionType,
    pub type_label: String,
    pub stem_preview: String,
    pub user_note: Option<String>,
}

/// 供 Appwrite Function 2 (MCP Server) 秒级只读查询的预计算学习摘要（零重算、零敏感信息）。
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpStudySnapshot {
    pub generated_at: String,
    pub total_banks: u32,
    pub total_questions: u32,
    pub due_today_count: u32,
    pub wrong_total_count: u32,
    pub favorite_total_count: u32,
    pub review_plan: Vec<McpReviewBankItem>,
    pub weak_topics: Vec<McpWeakTopicItem>,
    pub wrong_questions: Vec<McpWrongQuestionItem>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpReviewBankItem {
    pub bank_id: String,
    pub bank_name: String,
    pub target_exam_date: Option<String>,
    pub due_count: u32,
    pub wrong_count: u32,
    pub total_questions: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpWeakTopicItem {
    pub bank_id: String,
    pub bank_name: String,
    pub chapter: String,
    pub total_attempts: u32,
    pub wrong_count: u32,
    pub accuracy_pct: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpWrongQuestionItem {
    pub question_id: String,
    pub bank_id: String,
    pub bank_name: String,
    pub chapter: String,
    pub type_label: String,
    pub stem_preview: String,
    pub wrong_count: u32,
    pub wrong_reason: Option<WrongReason>,
    pub user_note: Option<String>,
    pub last_answered_at: Option<String>,
}
