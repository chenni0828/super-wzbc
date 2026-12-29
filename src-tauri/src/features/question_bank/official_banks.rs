use crate::features::cloud::packager::hex_sha256;
use crate::features::cloud::service::load_runtime_config_on_conn;
use crate::features::question_bank::models::{
    DownloadOfficialBankInput, OfficialBankCatalogResponse, OfficialBankDownloadPayload,
    PublicOfficialBankItem,
};
use crate::shared::db::DEFAULT_OWNER_SPACE_ID;
use crate::shared::school::active_school_manifest;
use crate::shared::storage::AppState;
use crate::shared::time::{now_iso_shanghai, now_shanghai_ms};
use crate::shared::{ApiCode, ApiResponse};
use flate2::read::GzDecoder;
use reqwest::header::{ACCEPT, ETAG, IF_NONE_MATCH};
use rusqlite::{params, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::io::Read;
use std::net::IpAddr;
use std::time::Duration;
use url::Url;

const CATALOG_CACHE_PREF_KEY: &str = "cloud.official_catalog_cache.v1";
const CATALOG_CACHE_TTL_MS: i64 = 15 * 60 * 1000;
const MAX_OFFICIAL_BANK_GZIP_BYTES: usize = 4 * 1024 * 1024;
const MAX_OFFICIAL_BANK_PLAIN_BYTES: usize = 4 * 1024 * 1024;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CachedCatalogDoc {
    school_id: String,
    core_api_url: String,
    etag: Option<String>,
    revision: u64,
    updated_at: String,
    fetched_at: String,
    fetched_at_ms: i64,
    items: Vec<PublicOfficialBankItem>,
}

fn official_file_prefix(school_id: &str) -> String {
    let hash = hex_sha256(school_id.as_bytes());
    format!("official_{}_", &hash[..8])
}

fn is_valid_sha256(value: &str) -> bool {
    value.len() == 64 && value.bytes().all(|b| b.is_ascii_hexdigit())
}

pub fn is_safe_external_bank_url(raw: &str) -> bool {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 500 {
        return false;
    }
    let Ok(url) = Url::parse(trimmed) else {
        return false;
    };
    if url.scheme() != "https" || !url.username().is_empty() || url.password().is_some() {
        return false;
    }
    let Some(host) = url.host_str() else {
        return false;
    };
    let lower = host.trim_matches(|c| c == '[' || c == ']').to_ascii_lowercase();
    if lower.is_empty()
        || lower == "localhost"
        || lower.ends_with(".localhost")
        || lower.ends_with(".local")
        || lower.ends_with(".internal")
    {
        return false;
    }
    if let Ok(ip) = lower.parse::<IpAddr>() {
        match ip {
            IpAddr::V4(v4) => {
                if v4.is_loopback()
                    || v4.is_private()
                    || v4.is_link_local()
                    || v4.is_unspecified()
                    || v4.is_broadcast()
                    || v4.is_multicast()
                {
                    return false;
                }
            }
            IpAddr::V6(v6) => {
                let seg0 = v6.segments()[0];
                let is_ula = (seg0 & 0xfe00) == 0xfc00;
                let is_link_local = (seg0 & 0xffc0) == 0xfe80;
                if v6.is_loopback()
                    || v6.is_unspecified()
                    || v6.is_multicast()
                    || is_ula
                    || is_link_local
                {
                    return false;
                }
            }
        }
    }
    true
}

fn build_http_client() -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .user_agent("SuperWZBC/0.3.10")
        .connect_timeout(Duration::from_secs(8))
        .timeout(Duration::from_secs(20))
        .build()
        .map_err(|err| format!("初始化官方题库网络客户端失败：{err}"))
}

fn parse_error_response(status: u16, body: &str, fallback: &str) -> (ApiCode, String) {
    if let Ok(parsed) = serde_json::from_str::<Value>(body) {
        let message = parsed["message"]
            .as_str()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or(fallback)
            .to_string();
        let code = match parsed["code"].as_str() {
            Some("UPLOAD_PAUSED") => ApiCode::UploadPaused,
            Some("BACKUP_INVALID") => ApiCode::BackupInvalid,
            Some("SCHOOL_MISMATCH") => ApiCode::SchoolMismatch,
            Some("VALIDATION_ERROR") => ApiCode::ValidationError,
            // 公开只读接口严禁映射为 SESSION_EXPIRED / UNAUTHENTICATED
            _ if status == 503 || status == 429 => ApiCode::UploadPaused,
            _ if status == 400 => ApiCode::ValidationError,
            _ => ApiCode::InternalError,
        };
        return (code, message);
    }
    let code = if status == 503 || status == 429 {
        ApiCode::UploadPaused
    } else if status == 404 {
        ApiCode::BackupInvalid
    } else {
        ApiCode::InternalError
    };
    (code, format!("{fallback}（HTTP {status}）"))
}

async fn load_cached_catalog(state: &AppState) -> Option<CachedCatalogDoc> {
    state
        .db
        .read(|conn| {
            let raw: Option<String> = conn
                .query_row(
                    "SELECT value_json FROM app_preferences
                     WHERE owner_space_id = ?1 AND pref_key = ?2",
                    params![DEFAULT_OWNER_SPACE_ID, CATALOG_CACHE_PREF_KEY],
                    |row| row.get(0),
                )
                .optional()
                .map_err(|e| e.to_string())?;
            Ok(raw.and_then(|json| serde_json::from_str::<CachedCatalogDoc>(&json).ok()))
        })
        .await
        .ok()
        .flatten()
}

async fn save_cached_catalog(state: &AppState, doc: &CachedCatalogDoc) {
    let Ok(serialized) = serde_json::to_string(doc) else {
        return;
    };
    let now_iso = now_iso_shanghai();
    let _ = state
        .db
        .write_tx(move |tx| {
            tx.execute(
                "INSERT INTO app_preferences (owner_space_id, pref_key, value_json, revision, updated_at)
                 VALUES (?1, ?2, ?3, 1, ?4)
                 ON CONFLICT(owner_space_id, pref_key) DO UPDATE SET
                    value_json = excluded.value_json,
                    updated_at = excluded.updated_at",
                params![DEFAULT_OWNER_SPACE_ID, CATALOG_CACHE_PREF_KEY, serialized, now_iso],
            )
            .map_err(|e| e.to_string())?;
            Ok(())
        })
        .await;
}

fn parse_catalog_items(data: &Value, expected_school_id: &str) -> Result<(u64, String, Vec<PublicOfficialBankItem>), String> {
    let school_id = data["schoolId"]
        .as_str()
        .ok_or_else(|| "官方题库目录响应缺少学校标识".to_string())?;
    if school_id != expected_school_id {
        return Err("官方题库目录学校标识与当前应用不匹配".to_string());
    }
    let revision = data["revision"].as_u64().unwrap_or(0);
    let updated_at = data["updatedAt"].as_str().unwrap_or("").to_string();
    let raw_items = data["items"]
        .as_array()
        .ok_or_else(|| "官方题库目录格式无效".to_string())?;
    let mut items = Vec::with_capacity(raw_items.len());
    for entry in raw_items {
        let Some(item_id) = entry["itemId"].as_str() else {
            continue;
        };
        let Some(title) = entry["title"].as_str() else {
            continue;
        };
        items.push(PublicOfficialBankItem {
            item_id: item_id.to_string(),
            school_id: entry["schoolId"].as_str().unwrap_or(expected_school_id).to_string(),
            version: entry["version"].as_u64().unwrap_or(1).max(1) as u32,
            title: title.to_string(),
            summary: entry["summary"].as_str().unwrap_or("").to_string(),
            file_id: entry["fileId"].as_str().map(ToString::to_string),
            content_sha256: entry["contentSha256"].as_str().map(ToString::to_string),
            question_count: entry["questionCount"].as_u64().map(|v| v as u32),
            byte_length: entry["byteLength"].as_u64(),
            external_url: entry["externalUrl"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToString::to_string),
            updated_at: entry["updatedAt"].as_str().unwrap_or("").to_string(),
        });
    }
    Ok((revision, updated_at, items))
}

/// 匿名只读获取本校公开云题库目录（不依赖云账号，内置 15 分钟冷却与 ETag 304 复用）。
pub async fn list_official_banks(
    state: &AppState,
    force_refresh: bool,
) -> ApiResponse<OfficialBankCatalogResponse> {
    let school_id = active_school_manifest().school_id.clone();
    let core_api_url = match state
        .db
        .read(|conn| Ok(load_runtime_config_on_conn(conn).core_api_url))
        .await
    {
        Ok(url) => url.trim().trim_end_matches('/').to_string(),
        Err(err) => return ApiResponse::internal_error(err),
    };
    if core_api_url.is_empty() {
        return ApiResponse::validation_error("尚未配置云服务节点地址，暂无法获取官方题库");
    }

    let now_ms = now_shanghai_ms();
    let cached = load_cached_catalog(state)
        .await
        .filter(|doc| doc.school_id == school_id && doc.core_api_url == core_api_url);

    if !force_refresh {
        if let Some(ref doc) = cached {
            if now_ms.saturating_sub(doc.fetched_at_ms) < CATALOG_CACHE_TTL_MS {
                return ApiResponse::ok(
                    OfficialBankCatalogResponse {
                        school_id: doc.school_id.clone(),
                        revision: doc.revision,
                        updated_at: doc.updated_at.clone(),
                        fetched_at: doc.fetched_at.clone(),
                        from_cache: true,
                        items: doc.items.clone(),
                    },
                    "已加载官方题库列表",
                );
            }
        }
    }

    let endpoint = format!("{core_api_url}/official-banks");
    let mut url = match Url::parse(&endpoint) {
        Ok(u) if u.scheme() == "https" || u.scheme() == "http" => u,
        _ => return ApiResponse::validation_error("官方题库服务地址格式无效"),
    };
    url.query_pairs_mut().append_pair("schoolId", &school_id);

    let http = match build_http_client() {
        Ok(client) => client,
        Err(msg) => return ApiResponse::internal_error(msg),
    };

    let mut req = http.get(url).header(ACCEPT, "application/json");
    if let Some(etag) = cached.as_ref().and_then(|c| c.etag.as_deref()) {
        req = req.header(IF_NONE_MATCH, etag);
    }

    let resp = match req.send().await {
        Ok(r) => r,
        Err(_) => return ApiResponse::internal_error("连接官方题库服务失败，请检查网络后重试"),
    };

    let status = resp.status().as_u16();
    let resp_etag = resp
        .headers()
        .get(ETAG)
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string);

    if status == 304 {
        if let Some(mut doc) = cached {
            doc.fetched_at = now_iso_shanghai();
            doc.fetched_at_ms = now_ms;
            if let Some(etag) = resp_etag {
                doc.etag = Some(etag);
            }
            save_cached_catalog(state, &doc).await;
            return ApiResponse::ok(
                OfficialBankCatalogResponse {
                    school_id: doc.school_id,
                    revision: doc.revision,
                    updated_at: doc.updated_at,
                    fetched_at: doc.fetched_at,
                    from_cache: true,
                    items: doc.items,
                },
                "官方题库已是最新列表",
            );
        }
        return ApiResponse::internal_error("官方题库目录缓存状态异常，请刷新重试");
    }

    let body_text = match resp.text().await {
        Ok(text) => text,
        Err(_) => return ApiResponse::internal_error("读取官方题库目录失败，请稍后重试"),
    };

    if !(200..300).contains(&status) {
        let (code, message) = parse_error_response(status, &body_text, "获取官方题库列表失败");
        return ApiResponse::err(code, message);
    }

    let parsed: Value = match serde_json::from_str(&body_text) {
        Ok(v) => v,
        Err(_) => return ApiResponse::internal_error("官方题库服务返回了无效响应"),
    };
    if !parsed["ok"].as_bool().unwrap_or(false) {
        let (code, message) = parse_error_response(status, &body_text, "获取官方题库列表失败");
        return ApiResponse::err(code, message);
    }

    let (revision, updated_at, items) = match parse_catalog_items(&parsed["data"], &school_id) {
        Ok(v) => v,
        Err(msg) => return ApiResponse::internal_error(msg),
    };

    let fetched_at = now_iso_shanghai();
    let doc = CachedCatalogDoc {
        school_id: school_id.clone(),
        core_api_url,
        etag: resp_etag,
        revision,
        updated_at: updated_at.clone(),
        fetched_at: fetched_at.clone(),
        fetched_at_ms: now_ms,
        items: items.clone(),
    };
    save_cached_catalog(state, &doc).await;

    let msg = if items.is_empty() {
        "本校暂未发布官方题库"
    } else {
        "已刷新官方题库列表"
    };
    ApiResponse::ok(
        OfficialBankCatalogResponse {
            school_id,
            revision,
            updated_at,
            fetched_at,
            from_cache: false,
            items,
        },
        msg,
    )
}

async fn read_capped_bytes(
    mut resp: reqwest::Response,
    max_bytes: usize,
) -> Result<Vec<u8>, String> {
    if let Some(len) = resp.content_length() {
        if len as usize > max_bytes {
            return Err("官方题库压缩包超过 4 MB 安全上限".to_string());
        }
    }
    let mut out = Vec::new();
    while let Some(chunk) = resp
        .chunk()
        .await
        .map_err(|_| "下载官方题库中断，请检查网络后重试".to_string())?
    {
        if out.len().saturating_add(chunk.len()) > max_bytes {
            return Err("官方题库压缩包超过 4 MB 安全上限".to_string());
        }
        out.extend_from_slice(&chunk);
    }
    if out.is_empty() {
        return Err("官方题库文件内容为空".to_string());
    }
    Ok(out)
}

fn decode_and_verify_official_bytes(
    raw: &[u8],
    expected_sha256: Option<&str>,
    header_sha256: Option<&str>,
) -> Result<(String, String), String> {
    let actual_sha = hex_sha256(raw);
    if let Some(expected) = expected_sha256.filter(|s| !s.is_empty()) {
        if !actual_sha.eq_ignore_ascii_case(expected) {
            return Err("官方题库内容校验失败（SHA-256 与目录不一致），已取消导入".to_string());
        }
    }
    if let Some(header_sha) = header_sha256.filter(|s| !s.is_empty()) {
        if !actual_sha.eq_ignore_ascii_case(header_sha) {
            return Err("官方题库内容校验失败（响应摘要不一致），请重试".to_string());
        }
    }
    let plain = if raw.starts_with(&[0x1f, 0x8b]) {
        let mut decoder = GzDecoder::new(raw);
        let mut out = Vec::new();
        decoder
            .by_ref()
            .take((MAX_OFFICIAL_BANK_PLAIN_BYTES + 1) as u64)
            .read_to_end(&mut out)
            .map_err(|err| format!("官方题库解压失败：{err}"))?;
        if out.len() > MAX_OFFICIAL_BANK_PLAIN_BYTES {
            return Err("官方题库解压后超过 4 MB 安全上限".to_string());
        }
        out
    } else {
        if raw.len() > MAX_OFFICIAL_BANK_PLAIN_BYTES {
            return Err("官方题库内容超过 4 MB 安全上限".to_string());
        }
        raw.to_vec()
    };
    let content =
        String::from_utf8(plain).map_err(|_| "官方题库不是有效的 UTF-8 文本".to_string())?;
    Ok((actual_sha, content))
}

/// 匿名下载并强校验官方云题库（优先可选 HTTPS 外部镜像，默认走 Core API 二进制 gzip 直出）。
pub async fn download_official_bank(
    state: &AppState,
    input: DownloadOfficialBankInput,
) -> ApiResponse<OfficialBankDownloadPayload> {
    let school_id = active_school_manifest().school_id.clone();
    let item_id = input.item_id.trim().to_string();
    let file_id = input.file_id.trim().to_string();
    let expected_sha = input
        .expected_sha256
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| s.to_ascii_lowercase());

    if item_id.is_empty() || file_id.is_empty() {
        return ApiResponse::validation_error("官方题库参数无效");
    }
    if !file_id.starts_with(&official_file_prefix(&school_id)) || file_id.len() > 36 {
        return ApiResponse::err(ApiCode::SchoolMismatch, "官方题库文件归属与当前学校不匹配");
    }
    if let Some(ref sha) = expected_sha {
        if !is_valid_sha256(sha) {
            return ApiResponse::validation_error("官方题库校验摘要格式无效");
        }
    }

    let http = match build_http_client() {
        Ok(client) => client,
        Err(msg) => return ApiResponse::internal_error(msg),
    };

    // 1. 若目录配置了合法 HTTPS 外部静态直链且具备期望 SHA-256，优先零 Appwrite 带宽直连下载；失败时回退 Core API。
    if let (Some(ext_url), Some(ref sha)) = (
        input.external_url.as_deref().map(str::trim).filter(|s| !s.is_empty()),
        &expected_sha,
    ) {
        if is_safe_external_bank_url(ext_url) {
            if let Ok(resp) = http.get(ext_url).send().await {
                if resp.status().is_success() {
                    if let Ok(raw) = read_capped_bytes(resp, MAX_OFFICIAL_BANK_GZIP_BYTES).await {
                        if let Ok((verified_sha, content)) =
                            decode_and_verify_official_bytes(&raw, Some(sha.as_str()), None)
                        {
                            return ApiResponse::ok(
                                OfficialBankDownloadPayload {
                                    item_id,
                                    content_sha256: verified_sha,
                                    content,
                                },
                                "官方题库已下载",
                            );
                        }
                    }
                }
            }
        }
    }

    // 2. 默认走 Core API 公开二进制流通道（无需云账号，无 Base64 膨胀）。
    let core_api_url = match state
        .db
        .read(|conn| Ok(load_runtime_config_on_conn(conn).core_api_url))
        .await
    {
        Ok(url) => url.trim().trim_end_matches('/').to_string(),
        Err(err) => return ApiResponse::internal_error(err),
    };
    if core_api_url.is_empty() {
        return ApiResponse::validation_error("尚未配置云服务节点地址，暂无法下载官方题库");
    }

    let endpoint = format!("{core_api_url}/official-banks/{item_id}/download");
    let mut url = match Url::parse(&endpoint) {
        Ok(u) if u.scheme() == "https" || u.scheme() == "http" => u,
        _ => return ApiResponse::validation_error("官方题库下载地址格式无效"),
    };
    url.query_pairs_mut()
        .append_pair("schoolId", &school_id)
        .append_pair("fileId", &file_id);

    let resp = match http
        .get(url)
        .header(ACCEPT, "application/gzip, application/json")
        .send()
        .await
    {
        Ok(r) => r,
        Err(_) => return ApiResponse::internal_error("连接官方题库服务失败，请检查网络后重试"),
    };

    let status = resp.status().as_u16();
    if !(200..300).contains(&status) {
        let body = resp.text().await.unwrap_or_default();
        let (code, message) = parse_error_response(status, &body, "下载官方题库失败");
        return ApiResponse::err(code, message);
    }

    let header_sha = resp
        .headers()
        .get("x-content-sha256")
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string);

    let raw = match read_capped_bytes(resp, MAX_OFFICIAL_BANK_GZIP_BYTES).await {
        Ok(bytes) => bytes,
        Err(msg) => return ApiResponse::backup_invalid(msg),
    };

    match decode_and_verify_official_bytes(
        &raw,
        expected_sha.as_deref(),
        header_sha.as_deref(),
    ) {
        Ok((verified_sha, content)) => ApiResponse::ok(
            OfficialBankDownloadPayload {
                item_id,
                content_sha256: verified_sha,
                content,
            },
            "官方题库已下载",
        ),
        Err(msg) => ApiResponse::backup_invalid(msg),
    }
}
