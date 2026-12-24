use serde::{Deserialize, Serialize};

pub const EXAMS_PAGE_SIZE: usize = 50;

/// 教务系统期末/分散考试安排条目（来自 kscx_cxXsksxxIndex.html?doType=query）
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExamItem {
    pub id: String,
    /// 课程名称（kcmc）
    pub course_name: String,
    /// 考试名称（ksmc，如 期末集中考试 / 信工-分散）
    pub exam_name: String,
    /// 开始时间 ISO 8601 +08:00；教务尚未公布考试时间时为 None。
    pub starts_at: Option<String>,
    /// 结束时间 ISO 8601 +08:00；教务尚未公布考试时间时为 None。
    pub ends_at: Option<String>,
    /// 考试地点（cdmc）
    pub location: Option<String>,
    /// 校区（cdxqmc / xqmc）
    pub campus: Option<String>,
    /// 考试方式（ksfs，如 笔试/机考）
    pub exam_method: Option<String>,
    /// 重修标记（cxbj，如 是/否）
    pub retake_flag: Option<String>,
    /// 课程号（kch）
    pub course_code: Option<String>,
    /// 教学班名称（jxbmc）
    pub teaching_class: Option<String>,
    /// 开课学院（kkxy / jgmc）
    pub college: Option<String>,
    /// 补充说明（如 场地简称 cdjc / 考试编号 sjbh）
    pub note: Option<String>,
    #[serde(default, skip_serializing)]
    pub exam_number: Option<String>,
}

/// 考试缓存中的一条记录，学年、学期和类别属于其身份的一部分。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExamReference {
    pub academic_year: String,
    pub term_code: String,
    pub exam_type_id: String,
    pub exam_id: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExamsQuery {
    pub academic_year: Option<String>,
    pub term_code: Option<String>,
    pub exam_type_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExamsListResponse {
    pub semester_label: Option<String>,
    pub items: Vec<ExamItem>,
    pub last_synced_at: Option<String>,
    #[serde(default, skip_serializing)]
    pub can_match_rescheduled: bool,
}
