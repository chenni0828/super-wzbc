use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PublicAnnouncement {
    pub id: String,
    pub title: String,
    pub body: String,
    pub important: bool,
    pub published_at: String,
    pub ends_at: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PublicAnnouncementFeed {
    pub school_id: String,
    pub items: Vec<PublicAnnouncement>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AnnouncementRuntimeScope {
    pub core_api_url: String,
    pub project_id: String,
    pub school_id: String,
}
