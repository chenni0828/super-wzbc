use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum TaskStatus {
    Pending,
    Overdue,
    Completed,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum TaskEventType {
    Work,
    Exam,
    Other,
}

/// 同步口径："near"=学习通规划助手4小时缓存子集；"full"=遍历本学期在修课程实时全量
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum TaskSyncScope {
    Near,
    Full,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskItem {
    pub id: String,
    pub event_type: TaskEventType,
    pub title: String,
    pub course_name: Option<String>,
    /// 可选所属课程 ID，用于部分课程失败时精准保留旧缓存与防跨课冲突
    #[serde(default)]
    pub course_id: Option<String>,
    pub source_provider: String,
    /// 权威截止时间（ISO 8601 +08:00，由 endTime / onclick 第4参数 / 详情作答时间转换）
    pub due_at: Option<String>,
    /// 展示用起止时间文本
    pub time_range: Option<String>,
    /// 纯展示用剩余时间参考文本（来自列表页 `.time`，仅当 due_at 为空时提示，绝不参与逾期判断）
    #[serde(default)]
    pub remain_hint: Option<String>,
    /// 题目数量（作业常见）
    pub question_num: Option<u32>,
    /// 去完成跳转 URL
    pub action_url: Option<String>,
    pub status: TaskStatus,
    /// 当前是否已被用户忽略（单条忽略或整门课程忽略）
    #[serde(default)]
    pub ignored: bool,
    /// 是否由“整门课程忽略”规则命中
    #[serde(default)]
    pub ignored_by_course: bool,
}

/// 已忽略的整门课程规则（优先按 courseId 匹配，缺省按 courseName 兜底）
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IgnoredCourseRule {
    pub key: String,
    #[serde(default)]
    pub course_id: Option<String>,
    pub course_name: String,
    pub ignored_at: String,
}

/// 已忽略的单条任务规则（保留标题、课程及可选语义元数据，便于跨源 ID 变化或缓存缺失时仍可识别恢复）
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IgnoredTaskRule {
    pub task_id: String,
    /// 仅无官方 workId 的聚合条目需要跨来源匹配。旧规则缺省时按旧 ID 格式识别。
    #[serde(default)]
    pub aggregate_id: Option<bool>,
    pub title: String,
    #[serde(default)]
    pub course_name: Option<String>,
    #[serde(default)]
    pub course_id: Option<String>,
    #[serde(default)]
    pub event_type: Option<TaskEventType>,
    #[serde(default)]
    pub due_at: Option<String>,
    pub ignored_at: String,
}

/// 持久化于本地的双粒度任务忽略配置
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskIgnoreRules {
    #[serde(default)]
    pub ignored_tasks: Vec<IgnoredTaskRule>,
    #[serde(default)]
    pub ignored_courses: Vec<IgnoredCourseRule>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum TaskIgnoreAction {
    IgnoreTask,
    RestoreTask,
    IgnoreCourse,
    RestoreCourse,
    IgnoreTasksBatch,
    RestoreTasksBatch,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateTaskIgnoreInput {
    pub action: TaskIgnoreAction,
    #[serde(default)]
    pub task_id: Option<String>,
    #[serde(default)]
    pub task_ids: Vec<String>,
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub course_id: Option<String>,
    #[serde(default)]
    pub course_name: Option<String>,
    #[serde(default)]
    pub course_key: Option<String>,
}

/// 首页待办摘要：严格拆分 pendingCount（待完成）与 overdueCount（已逾期），避免混合口径歧义
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TasksSummary {
    pub sync_scope: Option<TaskSyncScope>,
    pub pending_count: Option<u32>,
    pub overdue_count: Option<u32>,
    pub nearest_pending_title: Option<String>,
    pub nearest_pending_due_at: Option<String>,
    pub nearest_overdue_title: Option<String>,
    pub nearest_overdue_due_at: Option<String>,
    /// 学习通服务端 4 小时缓存生成时间（YYYY-MM-DD HH:mm）
    pub cache_generate_time: Option<String>,
    pub last_synced_at: Option<String>,
    /// 最近一次完整同步失败的课程数
    #[serde(default)]
    pub failed_courses: Option<u32>,
    /// 同步降级或部分失败提示
    #[serde(default)]
    pub sync_warning: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TasksQuery {
    /// "all" | "pending" | "overdue" | "completed" | "ignored" | "all_including_ignored"
    pub filter: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TasksRefreshInput {
    pub mode: TaskSyncScope,
}

/// 学习通手动同步实时进度事件负载（透传逐门课程同步进度）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TasksSyncProgress {
    pub mode: TaskSyncScope,
    /// "running" | "completed" | "failed"
    pub phase: String,
    pub current: Option<u32>,
    pub total: Option<u32>,
    pub percent: Option<u8>,
    pub message: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenTaskActionInput {
    pub url: String,
    pub title: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TasksListResponse {
    pub sync_scope: Option<TaskSyncScope>,
    pub items: Vec<TaskItem>,
    pub pending_count: Option<u32>,
    pub overdue_count: Option<u32>,
    #[serde(default)]
    pub completed_count: Option<u32>,
    #[serde(default)]
    pub ignored_count: Option<u32>,
    #[serde(default)]
    pub ignored_courses: Vec<IgnoredCourseRule>,
    #[serde(default)]
    pub ignored_tasks: Vec<IgnoredTaskRule>,
    pub cache_generate_time: Option<String>,
    pub last_synced_at: Option<String>,
    /// 最近一次完整同步失败的课程数
    #[serde(default)]
    pub failed_courses: Option<u32>,
    /// 同步降级或部分失败提示
    #[serde(default)]
    pub sync_warning: Option<String>,
}
