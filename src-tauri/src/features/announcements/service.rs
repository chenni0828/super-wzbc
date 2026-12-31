use crate::features::announcements::models::{
    AnnouncementRuntimeScope, PublicAnnouncement, PublicAnnouncementFeed,
};
use crate::features::cloud::service::load_runtime_config_on_conn;
use crate::shared::school::active_school_manifest;
use crate::shared::storage::AppState;
use crate::shared::ApiResponse;
use reqwest::header::ACCEPT;
use serde_json::Value;
use std::time::Duration;
use url::Url;

fn is_valid_school_id(school_id: &str) -> bool {
    let bytes = school_id.as_bytes();
    if bytes.len() < 2 || bytes.len() > 32 {
        return false;
    }
    bytes[0].is_ascii_alphanumeric()
        && bytes
            .iter()
            .all(|b| b.is_ascii_alphanumeric() || *b == b'_' || *b == b'-')
}

pub fn build_public_feed_url(core_api_url: &str, school_id: &str) -> Result<String, String> {
    let trimmed_base = core_api_url.trim().trim_end_matches('/');
    if trimmed_base.is_empty() {
        return Err("尚未配置公告服务地址".to_string());
    }
    let trimmed_school = school_id.trim();
    if !is_valid_school_id(trimmed_school) {
        return Err("学校标识无效".to_string());
    }
    let endpoint = format!("{}/announcements", trimmed_base);
    let mut url = Url::parse(&endpoint).map_err(|_| "公告服务地址格式无效".to_string())?;
    if url.scheme() != "https" && url.scheme() != "http" {
        return Err("公告服务地址协议不受支持".to_string());
    }
    url.query_pairs_mut().append_pair("schoolId", trimmed_school);
    Ok(url.into())
}

pub fn parse_public_feed_response(
    status: u16,
    body_text: &str,
    expected_school_id: &str,
) -> ApiResponse<PublicAnnouncementFeed> {
    let parsed: Value = match serde_json::from_str(body_text) {
        Ok(value) => value,
        Err(_) => {
            return ApiResponse::internal_error(format!(
                "公告服务返回异常响应（HTTP {}）",
                status
            ));
        }
    };

    let ok = parsed["ok"].as_bool().unwrap_or(false);
    if !ok || !(200..300).contains(&status) {
        let message = parsed["message"]
            .as_str()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or("获取公告失败，请稍后重试")
            .to_string();
        // 公开接口绝不返回 SESSION_EXPIRED / UNAUTHENTICATED，避免触发任何云账号清理逻辑
        if status == 400 || parsed["code"].as_str() == Some("VALIDATION_ERROR") {
            return ApiResponse::validation_error(message);
        }
        return ApiResponse::internal_error(message);
    }

    let data = &parsed["data"];
    let Some(school_id) = data["schoolId"].as_str() else {
        return ApiResponse::internal_error("公告响应缺少学校标识");
    };
    if school_id != expected_school_id {
        return ApiResponse::internal_error("公告响应学校不匹配");
    }
    let Some(raw_items) = data["items"].as_array() else {
        return ApiResponse::internal_error("公告响应列表格式无效");
    };

    let mut items = Vec::with_capacity(raw_items.len());
    for entry in raw_items {
        let Some(id) = entry["id"].as_str() else { continue };
        let Some(title) = entry["title"].as_str() else { continue };
        let Some(body) = entry["body"].as_str() else { continue };
        let Some(important) = entry["important"].as_bool() else { continue };
        let Some(published_at) = entry["publishedAt"].as_str() else { continue };
        let ends_at = match entry.get("endsAt") {
            Some(Value::String(s)) => Some(s.clone()),
            Some(Value::Null) | None => None,
            _ => continue,
        };
        items.push(PublicAnnouncement {
            id: id.to_string(),
            title: title.to_string(),
            body: body.to_string(),
            important,
            published_at: published_at.to_string(),
            ends_at,
        });
    }

    ApiResponse::ok(
        PublicAnnouncementFeed {
            school_id: school_id.to_string(),
            items,
        },
        "获取公告成功",
    )
}

/// 读取当前生效的公开公告配置范围（仅读本机偏好与 manifest，不读登录态、不发网络请求）。
pub async fn get_runtime_scope(state: &AppState) -> ApiResponse<AnnouncementRuntimeScope> {
    let manifest_school = active_school_manifest().school_id.clone();
    match state
        .db
        .read(move |conn| {
            let cfg = load_runtime_config_on_conn(conn);
            Ok(AnnouncementRuntimeScope {
                core_api_url: cfg.core_api_url,
                project_id: cfg.appwrite_project_id,
                school_id: manifest_school,
            })
        })
        .await
    {
        Ok(scope) => ApiResponse::ok(scope, "已读取公告服务范围"),
        Err(err) => ApiResponse::internal_error(err),
    }
}

/// 匿名只读获取本校公开公告：不附带任何鉴权头、Cookie 或会话，不检查登录态，失败不影响云账号。
pub async fn get_public_feed(
    state: &AppState,
    requested_school_id: Option<String>,
) -> ApiResponse<PublicAnnouncementFeed> {
    let school_id = requested_school_id
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| active_school_manifest().school_id.clone());

    let core_api_url = match state
        .db
        .read(|conn| Ok(load_runtime_config_on_conn(conn).core_api_url))
        .await
    {
        Ok(url) => url,
        Err(err) => return ApiResponse::internal_error(err),
    };

    let url = match build_public_feed_url(&core_api_url, &school_id) {
        Ok(u) => u,
        Err(msg) => return ApiResponse::validation_error(msg),
    };

    let http = match reqwest::Client::builder()
        .user_agent("SuperWZBC/0.3.11")
        .connect_timeout(Duration::from_secs(8))
        .timeout(Duration::from_secs(15))
        .build()
    {
        Ok(client) => client,
        Err(err) => return ApiResponse::internal_error(format!("初始化公告请求失败：{}", err)),
    };

    let resp = match http
        .get(&url)
        .header(ACCEPT, "application/json")
        .send()
        .await
    {
        Ok(resp) => resp,
        Err(_) => return ApiResponse::internal_error("连接公告服务失败，请稍后重试"),
    };

    let status = resp.status().as_u16();
    let body_text = match resp.text().await {
        Ok(text) => text,
        Err(_) => return ApiResponse::internal_error("读取公告响应失败，请稍后重试"),
    };

    parse_public_feed_response(status, &body_text, &school_id)
}
