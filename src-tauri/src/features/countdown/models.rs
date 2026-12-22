use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CountdownCategory {
    Study,
    Holiday,
    Life,
    Anniversary,
}

impl CountdownCategory {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Study => "study",
            Self::Holiday => "holiday",
            Self::Life => "life",
            Self::Anniversary => "anniversary",
        }
    }

    pub fn from_db_str(raw: &str) -> Self {
        match raw {
            "study" => Self::Study,
            "holiday" => Self::Holiday,
            "anniversary" => Self::Anniversary,
            _ => Self::Life,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CountdownRepeatRule {
    None,
    Weekly,
    Monthly,
    Yearly,
}

impl CountdownRepeatRule {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::None => "none",
            Self::Weekly => "weekly",
            Self::Monthly => "monthly",
            Self::Yearly => "yearly",
        }
    }

    pub fn from_db_str(raw: &str) -> Self {
        match raw {
            "weekly" => Self::Weekly,
            "monthly" => Self::Monthly,
            "yearly" => Self::Yearly,
            _ => Self::None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CountdownItem {
    pub id: String,
    pub title: String,
    pub target_date: String,
    pub category: CountdownCategory,
    pub repeat_rule: CountdownRepeatRule,
    pub start_date: Option<String>,
    pub include_start_day: bool,
    pub is_pinned: bool,
    pub note: Option<String>,
    pub source_exam_ref: Option<String>,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CountdownUpsertInput {
    pub id: Option<String>,
    pub title: String,
    pub target_date: String,
    pub category: CountdownCategory,
    pub repeat_rule: CountdownRepeatRule,
    pub start_date: Option<String>,
    pub include_start_day: bool,
    pub is_pinned: bool,
    pub note: Option<String>,
    pub source_exam_ref: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CountdownIdInput {
    pub id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CountdownTogglePinInput {
    pub id: String,
    pub is_pinned: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CountdownExamCandidate {
    pub ref_key: String,
    pub course_name: String,
    pub exam_name: String,
    pub exam_date: String,
    pub starts_at: String,
    pub location: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CountdownOverviewSummary {
    pub total_count: u32,
    pub upcoming_count: u32,
    pub featured_item: Option<CountdownItem>,
    pub featured_effective_date: Option<String>,
    pub featured_days_diff: Option<i64>,
}
