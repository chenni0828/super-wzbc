use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum TaskStatus {
    Pending,
    Overdue,
    Completed,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum TaskEventType {
    Work,
    Exam,
    Other,
}

/// 同步口径："near"=学习通规划助手4小时缓存子集；"full"=遍历课程作业/考试实时全量
#[derive(Debug, Clone, Serialize, Deserialize)]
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
    pub source_provider: String,
    /// 权威截止时间（ISO 8601 +08:00，由 endTime / onclick 第4参数 / 详情作答时间转换）
    pub due_at: Option<String>,
    /// 展示用起止时间文本
    pub time_range: Option<String>,
    /// 题目数量（作业常见）
    pub question_num: Option<u32>,
    /// 去完成跳转 URL
    pub action_url: Option<String>,
    pub status: TaskStatus,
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
    /// 仅当 sync_scope = "near" 时有效：学习通服务端 4 小时缓存生成时间（YYYY-MM-DD HH:mm）
    pub cache_generate_time: Option<String>,
    pub last_synced_at: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TasksQuery {
    /// "all" | "pending" | "overdue" | "completed"
    pub filter: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TasksRefreshInput {
    pub mode: TaskSyncScope,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TasksListResponse {
    pub sync_scope: Option<TaskSyncScope>,
    pub items: Vec<TaskItem>,
    pub pending_count: Option<u32>,
    pub overdue_count: Option<u32>,
    pub cache_generate_time: Option<String>,
    pub last_synced_at: Option<String>,
}
