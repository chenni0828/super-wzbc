use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ScheduleViewMode {
    Day,
    Week,
    Month,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PeriodTimeSlot {
    pub section: u8,
    pub start_time: String,
    pub end_time: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CourseItem {
    pub id: String,
    pub name: String,
    pub teacher: Option<String>,
    pub location: Option<String>,
    /// 校区名称（kbList[].xqmc）
    pub campus: Option<String>,
    /// 课程号（kbList[].kch）
    pub course_code: Option<String>,
    /// 课程标记符号（kbList[].xslxbj，如 ★/☆/〇/■/◆）
    pub course_mark: Option<String>,
    /// 课程标记名称（xsbjList 映射，如 讲课/实验/上机）
    pub course_mark_label: Option<String>,
    /// 学分（kbList[].xf）
    pub credits: Option<String>,
    /// 课程性质（kbList[].kcxz，如 专必/专选）
    pub course_nature: Option<String>,
    /// 教学班名称（kbList[].jxbmc）
    pub teaching_class: Option<String>,
    /// 1 = 周一 ... 7 = 周日
    pub weekday: u8,
    /// 起始节次 (1..=20)
    pub start_section: u8,
    /// 结束节次 (1..=20)
    pub end_section: u8,
    /// 生效周次列表，如 [2, 3, 4]
    pub weeks: Vec<u8>,
    /// 原始周数表达式（kbList[].zcd）
    pub weeks_text: Option<String>,
    pub note: Option<String>,
}

/// 教务 sjkList 未排课 / 实践课程条目（无固定星期节次）
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UnscheduledCourseItem {
    pub id: String,
    pub name: String,
    pub teacher: Option<String>,
    pub weeks_text: Option<String>,
    pub credits: Option<String>,
    pub campus: Option<String>,
    pub category: Option<String>,
    pub description: Option<String>,
}

/// 用户维护的课程表与学期配置（教务接口不返回开学日期与当前周）
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScheduleSettings {
    /// 学年起始年份 xnm，如 "2026" 表示 2026-2027 学年
    pub academic_year: Option<String>,
    /// 学期代码 xqm："3"=第1学期，"12"=第2学期，"16"=第3学期
    pub term_code: Option<String>,
    pub semester_label: Option<String>,
    /// 开始上课时间（第 1 周起始参考日期，YYYY-MM-DD）
    pub semester_start_date: Option<String>,
    pub total_weeks: u8,
    /// 手动覆盖当前周（为空时由 semester_start_date 自动计算）
    pub current_week_override: Option<u8>,
    /// 是否显示周末（关闭时周视图仅展示周一至周五）
    pub show_weekend: bool,
    /// 是否显示非本周课程（开启后单双周/非本周课程以弱化样式一同展示）
    pub show_non_current_week: bool,
    /// 上午节数（默认 4）
    pub morning_sections: u8,
    /// 下午节数（默认 4）
    pub afternoon_sections: u8,
    /// 晚上节数（默认 4）
    pub evening_sections: u8,
    /// 每周起始日：1 = 周一，7 = 周日
    pub week_start_day: u8,
    /// 每节课时长是否相同（开启后改开始时间可一键顺推结束时间）
    pub uniform_period_duration: bool,
    /// 每节课统一时长（分钟，默认 45）
    pub period_duration_minutes: u16,
    pub period_times: Vec<PeriodTimeSlot>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScheduleQuery {
    pub academic_year: Option<String>,
    pub term_code: Option<String>,
    pub view: ScheduleViewMode,
    /// ISO 日期字符串，如 "2026-12-07"
    pub anchor_date: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScheduleSyncInput {
    pub academic_year: Option<String>,
    pub term_code: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScheduleSnapshot {
    pub status: Option<String>,
    pub academic_year: Option<String>,
    pub term_code: Option<String>,
    pub semester_label: Option<String>,
    pub semester_start_date: Option<String>,
    pub current_week: Option<u8>,
    pub total_weeks: Option<u8>,
    pub max_sections: u8,
    pub show_weekend: bool,
    pub show_non_current_week: bool,
    pub morning_sections: u8,
    pub afternoon_sections: u8,
    pub evening_sections: u8,
    pub week_start_day: u8,
    pub courses: Vec<CourseItem>,
    pub unscheduled_courses: Vec<UnscheduledCourseItem>,
    pub period_times: Vec<PeriodTimeSlot>,
    pub last_synced_at: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CourseMutationInput {
    pub id: Option<String>,
    pub name: String,
    pub teacher: Option<String>,
    pub location: Option<String>,
    pub campus: Option<String>,
    pub course_mark: Option<String>,
    pub weekday: u8,
    pub start_section: u8,
    pub end_section: u8,
    pub weeks: Vec<u8>,
    pub note: Option<String>,
}
