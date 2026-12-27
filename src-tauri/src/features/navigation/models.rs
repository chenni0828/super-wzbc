use serde::{Deserialize, Serialize};

pub const NAV_MOBILE_PREF_KEY: &str = "navigationMobileV1";
pub const NAV_DESKTOP_PREF_KEY: &str = "navigationDesktopV1";
pub const MOBILE_PINNED_LIMIT: usize = 2;
pub const NAVIGATION_LAYOUT_SCHEMA_VERSION: i64 = 1;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct StoredNavigationSlotState {
    /// "unset" | "valid" | "unsupported" | "corrupt"
    pub state: String,
    pub pinned: Vec<String>,
    pub revision: i64,
    pub updated_at: Option<String>,
    pub unsupported_version: Option<i64>,
}

impl StoredNavigationSlotState {
    pub fn unset() -> Self {
        Self {
            state: "unset".to_string(),
            pinned: Vec::new(),
            revision: 0,
            updated_at: None,
            unsupported_version: None,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct NavigationPreferencesSnapshot {
    pub owner_space_id: String,
    pub mobile: StoredNavigationSlotState,
    pub desktop: StoredNavigationSlotState,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveNavigationLayoutInput {
    /// "mobile" | "desktop"
    pub layout: String,
    pub pinned: Vec<String>,
    pub expected_owner_space_id: Option<String>,
    pub expected_revision: Option<i64>,
}
