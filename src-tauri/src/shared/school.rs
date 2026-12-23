use serde::{Deserialize, Serialize};
use std::sync::OnceLock;
use url::Url;

/// 跨校能力开关（与 `schools/<school_id>/school.manifest.json` 完全一致）。
/// 其他学校二次开发时只需在清单中关闭无对应接口的模块，前后端将自动裁剪入口与同步任务。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SchoolCapabilities {
    pub schedule: bool,
    pub exams: bool,
    pub tasks: bool,
    pub question_bank: bool,
    pub countdown: bool,
    pub electricity: bool,
    pub library_seat: bool,
    pub cloud_sync: bool,
    pub mcp: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PortalSubServiceManifest {
    pub service_id: String,
    pub label: String,
    pub host: String,
    pub sso_url: String,
    #[serde(default)]
    pub cookie_urls: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PortalProviderManifest {
    pub enabled: bool,
    pub name: String,
    pub scope_summary: String,
    pub login_url: String,
    #[serde(default)]
    pub fallback_url: Option<String>,
    pub auth_host: String,
    #[serde(default)]
    pub cas_hosts: Vec<String>,
    #[serde(default)]
    pub intercept_hosts: Vec<String>,
    #[serde(default)]
    pub auth_steps: Vec<String>,
    #[serde(default)]
    pub sub_services: Vec<PortalSubServiceManifest>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChaoxingProviderManifest {
    pub enabled: bool,
    pub name: String,
    pub scope_summary: String,
    pub login_url: String,
    #[serde(default)]
    pub auth_steps: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProvidersManifest {
    pub portal: PortalProviderManifest,
    pub chaoxing: ChaoxingProviderManifest,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JwxtManifest {
    /// "zfsoft" | "custom" | "none"
    pub adapter: String,
    pub base_url: String,
    #[serde(default)]
    pub schedule_index_path: Option<String>,
    #[serde(default)]
    pub schedule_query_path: Option<String>,
    #[serde(default)]
    pub exam_index_path: Option<String>,
    #[serde(default)]
    pub exam_query_path: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ElectricityManifest {
    #[serde(default)]
    pub adapter: String,
    #[serde(default)]
    pub main_url: Option<String>,
    #[serde(default)]
    pub api_url: Option<String>,
    #[serde(default)]
    pub source_label: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LibrarySeatManifest {
    #[serde(default)]
    pub adapter: String,
    #[serde(default)]
    pub sso_url: Option<String>,
    #[serde(default)]
    pub main_url: Option<String>,
    #[serde(default)]
    pub api_base_url: Option<String>,
    #[serde(default)]
    pub source_label: Option<String>,
    #[serde(default)]
    pub guide_title: Option<String>,
    #[serde(default)]
    pub support_email: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudManifest {
    #[serde(default)]
    pub appwrite_endpoint: String,
    #[serde(default)]
    pub appwrite_project_id: String,
    #[serde(default)]
    pub core_api_url: String,
    #[serde(default)]
    pub mcp_url: String,
    #[serde(default)]
    pub web_app_url: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdaterManifest {
    #[serde(default)]
    pub crabnebula_slug: String,
    #[serde(default)]
    pub endpoint: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FriendLinkManifest {
    pub id: String,
    pub name: String,
    pub description: String,
    pub url: String,
    #[serde(default)]
    pub tag: Option<String>,
}

/// 单一真相源的学校配置清单（由构建期 `SCHOOL_PROFILE` 注入，默认 `wzbc`）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SchoolManifest {
    pub schema_version: u32,
    pub school_id: String,
    pub app_name: String,
    pub school_name: String,
    pub brand_slug: String,
    #[serde(default)]
    pub support_email: Option<String>,
    pub capabilities: SchoolCapabilities,
    pub providers: ProvidersManifest,
    pub jwxt: JwxtManifest,
    #[serde(default)]
    pub electricity: ElectricityManifest,
    #[serde(default)]
    pub library_seat: LibrarySeatManifest,
    #[serde(default)]
    pub cloud: CloudManifest,
    #[serde(default)]
    pub updater: UpdaterManifest,
    #[serde(default)]
    pub friend_links: Vec<FriendLinkManifest>,
}

impl SchoolManifest {
    pub fn jwxt_schedule_index_url(&self) -> String {
        let base = self.jwxt.base_url.trim_end_matches('/');
        let path = self
            .jwxt
            .schedule_index_path
            .as_deref()
            .unwrap_or("/kbcx/xskbcx_cxXskbcxIndex.html?gnmkdm=N2151&layout=default");
        format!("{base}{path}")
    }

    pub fn jwxt_schedule_query_url(&self) -> String {
        let base = self.jwxt.base_url.trim_end_matches('/');
        let path = self
            .jwxt
            .schedule_query_path
            .as_deref()
            .unwrap_or("/kbcx/xskbcx_cxXsgrkb.html?gnmkdm=N2151");
        format!("{base}{path}")
    }

    pub fn jwxt_exam_index_url(&self) -> String {
        let base = self.jwxt.base_url.trim_end_matches('/');
        let path = self
            .jwxt
            .exam_index_path
            .as_deref()
            .unwrap_or("/kwgl/kscx_cxXsksxxIndex.html?gnmkdm=N358105&layout=default");
        format!("{base}{path}")
    }

    pub fn jwxt_exam_query_url(&self) -> String {
        let base = self.jwxt.base_url.trim_end_matches('/');
        let path = self
            .jwxt
            .exam_query_path
            .as_deref()
            .unwrap_or("/kwgl/kscx_cxXsksxxIndex.html?doType=query");
        format!("{base}{path}")
    }

    pub fn sub_service(&self, service_id: &str) -> Option<&PortalSubServiceManifest> {
        self.providers
            .portal
            .sub_services
            .iter()
            .find(|s| s.service_id == service_id)
    }

    /// 通用门户登录成功 URL 判定：命中本校 `auth_host` 且不在登录/登出/中转页。
    pub fn is_portal_authenticated_url(&self, raw_url: &str) -> bool {
        let Ok(parsed) = Url::parse(raw_url) else {
            return false;
        };
        let Some(host) = parsed.host_str() else {
            return false;
        };
        if !host.eq_ignore_ascii_case(&self.providers.portal.auth_host) {
            return false;
        }
        let path = parsed.path().to_ascii_lowercase();
        if path.contains("index.html")
            || path.contains("diversion")
            || path.contains("login")
            || path.contains("logout")
        {
            return false;
        }
        if path.ends_with("/main.html") || path == "/main.html" {
            let frag = parsed.fragment().unwrap_or("");
            return !frag.trim().is_empty();
        }
        !path.is_empty() && path != "/"
    }

    pub fn is_cas_redirect_url(&self, raw_url: &str) -> bool {
        let lower = raw_url.to_ascii_lowercase();
        self.providers
            .portal
            .cas_hosts
            .iter()
            .any(|h| lower.contains(&h.to_ascii_lowercase()))
            || lower.contains("/xtgl/login")
    }
}

/// 跨校适配器抽象：外校只需修改 `school.manifest.json`（正方教务免改代码），
/// 若本校使用非正方教务或自定义电费/座位系统，可实现自定义 Trait 挂载。
pub trait SchoolAdapter: Send + Sync {
    fn manifest(&self) -> &'static SchoolManifest;
}

struct DefaultManifestSchoolAdapter;

impl SchoolAdapter for DefaultManifestSchoolAdapter {
    fn manifest(&self) -> &'static SchoolManifest {
        active_school_manifest()
    }
}

const EMBEDDED_SCHOOL_MANIFEST_JSON: &str =
    include_str!(concat!(env!("OUT_DIR"), "/active_school_manifest.json"));

static ACTIVE_MANIFEST: OnceLock<SchoolManifest> = OnceLock::new();
static ACTIVE_ADAPTER: DefaultManifestSchoolAdapter = DefaultManifestSchoolAdapter;

pub fn active_school_manifest() -> &'static SchoolManifest {
    ACTIVE_MANIFEST.get_or_init(|| {
        serde_json::from_str::<SchoolManifest>(EMBEDDED_SCHOOL_MANIFEST_JSON)
            .expect("embedded active_school_manifest.json must be valid SchoolManifest JSON")
    })
}

pub fn active_school_adapter() -> &'static dyn SchoolAdapter {
    &ACTIVE_ADAPTER
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn embedded_manifest_loads_and_builds_urls() {
        let m = active_school_manifest();
        assert_eq!(m.schema_version, 1);
        assert!(!m.school_id.is_empty());
        assert!(m.jwxt_schedule_query_url().starts_with("http"));
        assert!(m.jwxt_exam_query_url().starts_with("http"));
    }

    #[test]
    fn demo_school_manifest_deserializes_with_disabled_capabilities() {
        let raw = include_str!("../../../schools/demo-zfsoft/school.manifest.json");
        let demo: SchoolManifest = serde_json::from_str(raw).expect("valid demo manifest");
        assert_eq!(demo.school_id, "demo_univ");
        assert!(demo.capabilities.schedule);
        assert!(demo.capabilities.question_bank);
        assert!(!demo.capabilities.electricity);
        assert!(!demo.capabilities.library_seat);
    }
}
