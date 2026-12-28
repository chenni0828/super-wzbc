use crate::shared::logger::{log_warn, sanitize_url_for_log};
use crate::shared::vault::StoredCookie;
use chrono::DateTime;
use reqwest::header::{HeaderMap, HeaderValue, ACCEPT, COOKIE, DATE, LOCATION, REFERER, USER_AGENT};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::fs;
use std::io::Write;
use std::path::Path;
use std::time::Duration;
use url::Url;

pub const DESKTOP_CHROME_UA: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36";
pub const UPDATER_UA: &str = "SuperWZBC-Updater/1.0";
const MAX_REDIRECTS: usize = 10;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum RedirectPolicy {
    /// 常规查询/幂等请求：允许逐跳跟随 3xx 并按目标计算 Cookie
    FollowAll,
    /// 非幂等写操作（如预约/取消座位）：禁止 307/308 自动重发 POST、禁止 HTTPS->HTTP 降级及跨主机重定向
    StrictWriteOnce,
}

#[derive(Debug, Clone)]
pub struct HttpResponseData {
    pub status: u16,
    pub body: String,
    pub final_url: String,
    /// 从 HTTP 响应头 `Date` 解析的服务器 Unix 毫秒时间戳（供时钟偏移校准）。
    pub server_date_ms: Option<i64>,
}

#[derive(Debug, Clone)]
pub struct HttpClient {
    client: reqwest::Client,
}

impl HttpClient {
    pub fn new() -> Result<Self, String> {
        // 禁用 reqwest 自动跟随重定向：跨 host 重定向时 reqwest 会自动剥离手动设置的 Cookie 头，
        // 改为在 get_text / post_form 中手动逐跳跟随并按每一跳的目标 URL 重新计算 Cookie。
        let client = reqwest::Client::builder()
            .user_agent(DESKTOP_CHROME_UA)
            .connect_timeout(Duration::from_secs(10))
            .timeout(Duration::from_secs(25))
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .map_err(|e| format!("初始化 HTTP 客户端失败：{}", e))?;
        Ok(Self { client })
    }

    pub async fn get_text(
        &self,
        url_str: &str,
        cookies: &[StoredCookie],
        referer: Option<&str>,
    ) -> Result<HttpResponseData, String> {
        let url = Url::parse(url_str).map_err(|e| format!("无效 URL：{}", e))?;

        with_retry(|| async {
            self.send_with_redirects(&url, cookies, referer, None, RedirectPolicy::FollowAll)
                .await
        })
        .await
    }

    pub async fn post_form(
        &self,
        url_str: &str,
        cookies: &[StoredCookie],
        form: &[(&str, &str)],
        referer: Option<&str>,
    ) -> Result<HttpResponseData, String> {
        let url = Url::parse(url_str).map_err(|e| format!("无效 URL：{}", e))?;
        let owned_form: Vec<(String, String)> = form
            .iter()
            .map(|(k, v)| ((*k).to_string(), (*v).to_string()))
            .collect();

        with_retry(|| async {
            self.send_with_redirects(
                &url,
                cookies,
                referer,
                Some(&owned_form),
                RedirectPolicy::FollowAll,
            )
            .await
        })
        .await
    }

    /// 单次表单 POST（绝不自动重试、禁止 307/308 重发 POST 与协议降级），专供非幂等写操作（如图书馆预约/取消座位）。
    pub async fn post_form_once(
        &self,
        url_str: &str,
        cookies: &[StoredCookie],
        form: &[(&str, &str)],
        referer: Option<&str>,
    ) -> Result<HttpResponseData, String> {
        let url = Url::parse(url_str).map_err(|e| format!("无效 URL：{}", e))?;
        let owned_form: Vec<(String, String)> = form
            .iter()
            .map(|(k, v)| ((*k).to_string(), (*v).to_string()))
            .collect();

        self.send_with_redirects(
            &url,
            cookies,
            referer,
            Some(&owned_form),
            RedirectPolicy::StrictWriteOnce,
        )
        .await
    }

    /// 手动逐跳跟随 3xx 重定向（上限 MAX_REDIRECTS 跳）：
    /// - 每一跳按新目标 URL 重新通过 `build_cookie_header` 计算并附加匹配 Cookie，防止跨 host 丢 Cookie；
    /// - 301/302/303 按规范将 POST 转为 GET；307/308 仅在 `FollowAll` 下保留原方法，`StrictWriteOnce` 下直接中止；
    /// - 同安全级别下自动更新 Referer 为上一跳 URL，HTTPS -> HTTP 降级时剥离 Referer（`StrictWriteOnce` 下直接拒绝降级）；
    /// - 返回最终落地 `final_url` 供业务层做登录页判定。
    async fn send_with_redirects(
        &self,
        initial_url: &Url,
        cookies: &[StoredCookie],
        initial_referer: Option<&str>,
        initial_form: Option<&[(String, String)]>,
        policy: RedirectPolicy,
    ) -> Result<HttpResponseData, String> {
        let mut current_url = initial_url.clone();
        let mut current_referer = initial_referer.map(ToOwned::to_owned);
        let mut pending_form = initial_form;

        let method = if initial_form.is_some() { "POST" } else { "GET" };
        let initial_safe_url = sanitize_url_for_log(initial_url.as_str());

        for hop in 0..=MAX_REDIRECTS {
            let is_xhr = pending_form.is_some();
            let headers = build_request_headers(
                &current_url,
                cookies,
                current_referer.as_deref(),
                is_xhr,
            )?;

            let req = match pending_form {
                Some(form) => self
                    .client
                    .post(current_url.clone())
                    .headers(headers)
                    .form(form),
                None => self.client.get(current_url.clone()).headers(headers),
            };

            let resp = req.send().await.map_err(|e| {
                let msg = format!("网络请求失败：{}", e);
                log_warn("http", format!("{} {} 失败（hop={}）：{}", method, sanitize_url_for_log(current_url.as_str()), hop, e));
                msg
            })?;

            let status = resp.status().as_u16();
            if matches!(status, 301 | 302 | 303 | 307 | 308) {
                if let Some(loc_raw) = resp
                    .headers()
                    .get(LOCATION)
                    .and_then(|v| v.to_str().ok())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                {
                    if hop >= MAX_REDIRECTS {
                        log_warn("http", format!("{} {} 重定向次数超限（>{}）", method, initial_safe_url, MAX_REDIRECTS));
                        return Err(format!(
                            "网络请求重定向次数超过上限（{} 次）",
                            MAX_REDIRECTS
                        ));
                    }

                    let next_url = current_url
                        .join(loc_raw)
                        .map_err(|e| format!("解析重定向地址失败：{}", e))?;
                    if !matches!(next_url.scheme(), "http" | "https") {
                        return Err(format!(
                            "不支持的重定向协议：{}",
                            next_url.scheme()
                        ));
                    }

                    let downgraded = current_url.scheme().eq_ignore_ascii_case("https")
                        && !next_url.scheme().eq_ignore_ascii_case("https");
                    if policy == RedirectPolicy::StrictWriteOnce {
                        if matches!(status, 307 | 308) {
                            log_warn(
                                "http",
                                format!(
                                    "非幂等 {} {} 收到 HTTP {}，已拒绝自动重发表单",
                                    method, initial_safe_url, status
                                ),
                            );
                            return Err(format!(
                                "非幂等写操作收到 HTTP {} 重定向，已停止自动重发请求；请先刷新核实当前状态后再操作",
                                status
                            ));
                        }
                        if downgraded {
                            log_warn(
                                "http",
                                format!(
                                    "非幂等 {} {} 拒绝 HTTPS->HTTP 降级重定向",
                                    method, initial_safe_url
                                ),
                            );
                            return Err(
                                "非幂等写操作拒绝从 HTTPS 降级重定向至 HTTP，请先刷新核实状态"
                                    .to_string(),
                            );
                        }
                        let same_origin = current_url.scheme().eq_ignore_ascii_case(next_url.scheme())
                            && current_url.host_str().map(str::to_ascii_lowercase)
                                == next_url.host_str().map(str::to_ascii_lowercase)
                            && current_url.port_or_known_default() == next_url.port_or_known_default();
                        if !same_origin {
                            log_warn(
                                "http",
                                format!(
                                    "非幂等 {} {} 拒绝跨源重定向至 {}",
                                    method,
                                    initial_safe_url,
                                    sanitize_url_for_log(next_url.as_str())
                                ),
                            );
                            return Err(
                                "非幂等写操作收到跨源重定向（可能因会话失效），请先刷新核实状态或重新登录"
                                    .to_string(),
                            );
                        }
                    }
                    current_referer = if downgraded {
                        None
                    } else {
                        Some(current_url.to_string())
                    };

                    if matches!(status, 301 | 302 | 303) {
                        pending_form = None;
                    }

                    current_url = next_url;
                    continue;
                }
            }

            let extracted = extract_response(resp).await?;
            if extracted.status >= 400 {
                log_warn(
                    "http",
                    format!(
                        "{} {} 返回 HTTP {}",
                        method,
                        sanitize_url_for_log(&extracted.final_url),
                        extracted.status
                    ),
                );
            }
            return Ok(extracted);
        }

        Err(format!(
            "网络请求重定向次数超过上限（{} 次）",
            MAX_REDIRECTS
        ))
    }

    /// 流式下载二进制文件到指定路径并同步计算小写十六进制 SHA-256（无固定总超时，避免大文件慢网中断）。
    pub async fn download_file_with_sha256<F>(
        &self,
        url_str: &str,
        dest_path: &Path,
        mut on_chunk: F,
    ) -> Result<(u64, String), String>
    where
        F: FnMut(u64, Option<u64>),
    {
        let url = Url::parse(url_str).map_err(|e| format!("无效下载 URL：{}", e))?;
        let download_client = reqwest::Client::builder()
            .user_agent(UPDATER_UA)
            .connect_timeout(Duration::from_secs(15))
            .read_timeout(Duration::from_secs(30))
            .redirect(reqwest::redirect::Policy::limited(10))
            .build()
            .map_err(|e| format!("初始化下载客户端失败：{}", e))?;

        let mut resp = download_client
            .get(url)
            .send()
            .await
            .map_err(|e| format!("连接更新下载服务失败：{}", e))?;

        let status = resp.status().as_u16();
        if status == 429 {
            return Err("下载服务请求过于频繁（HTTP 429），请稍后重试或切换网络".to_string());
        }
        if !(200..300).contains(&status) {
            return Err(format!("下载安装包失败，服务返回 HTTP {}", status));
        }

        if let Some(parent) = dest_path.parent() {
            fs::create_dir_all(parent).map_err(|e| format!("创建更新缓存目录失败：{}", e))?;
        }

        let mut tmp_os = dest_path.as_os_str().to_os_string();
        tmp_os.push(".part");
        let tmp_path = std::path::PathBuf::from(tmp_os);

        let mut file =
            fs::File::create(&tmp_path).map_err(|e| format!("创建临时安装包文件失败：{}", e))?;
        let total_bytes = resp.content_length();
        let mut downloaded: u64 = 0;
        let mut hasher = Sha256::new();

        let stream_result: Result<(), String> = async {
            while let Some(chunk) = resp
                .chunk()
                .await
                .map_err(|e| format!("下载安装包中断：{}", e))?
            {
                if chunk.is_empty() {
                    continue;
                }
                file.write_all(&chunk)
                    .map_err(|e| format!("写入安装包缓存失败：{}", e))?;
                hasher.update(&chunk);
                downloaded = downloaded.saturating_add(chunk.len() as u64);
                on_chunk(downloaded, total_bytes);
            }
            file.flush()
                .map_err(|e| format!("刷新安装包文件缓冲失败：{}", e))?;
            Ok(())
        }
        .await;

        drop(file);

        if let Err(err) = stream_result {
            let _ = fs::remove_file(&tmp_path);
            return Err(err);
        }

        if downloaded == 0 {
            let _ = fs::remove_file(&tmp_path);
            return Err("下载到的安装包为空，已中止安装".to_string());
        }

        if dest_path.exists() {
            let _ = fs::remove_file(dest_path);
        }
        fs::rename(&tmp_path, dest_path).map_err(|e| {
            let _ = fs::remove_file(&tmp_path);
            format!("保存安装包失败：{}", e)
        })?;

        let digest = hasher.finalize();
        let sha256_hex = digest.iter().map(|b| format!("{:02x}", b)).collect::<String>();
        Ok((downloaded, sha256_hex))
    }
}

/// 解析标准 HTTP `Date` 响应头（RFC 2822）为 Unix 毫秒时间戳。
pub fn parse_http_date_header_ms(raw: &str) -> Option<i64> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    DateTime::parse_from_rfc2822(trimmed)
        .ok()
        .map(|dt| dt.timestamp_millis())
}

async fn extract_response(resp: reqwest::Response) -> Result<HttpResponseData, String> {
    let status = resp.status().as_u16();
    let final_url = resp.url().to_string();
    let server_date_ms = resp
        .headers()
        .get(DATE)
        .and_then(|v| v.to_str().ok())
        .and_then(parse_http_date_header_ms);
    let body = resp
        .text()
        .await
        .map_err(|e| format!("读取响应体失败：{}", e))?;
    Ok(HttpResponseData {
        status,
        body,
        final_url,
        server_date_ms,
    })
}

async fn with_retry<F, Fut>(mut op: F) -> Result<HttpResponseData, String>
where
    F: FnMut() -> Fut,
    Fut: std::future::Future<Output = Result<HttpResponseData, String>>,
{
    let delays = [Duration::from_millis(400), Duration::from_millis(1200)];
    let mut last_err = String::new();

    for attempt in 0..=delays.len() {
        match op().await {
            Ok(resp) => {
                // 仅对 5xx 服务端异常退避重试；901/4xx/2xx 直接返回由业务层判定
                if (500..600).contains(&resp.status) && attempt < delays.len() {
                    last_err = format!("服务端返回 HTTP {}", resp.status);
                    tokio::time::sleep(delays[attempt]).await;
                    continue;
                }
                return Ok(resp);
            }
            Err(err) => {
                last_err = err;
                if attempt < delays.len() {
                    tokio::time::sleep(delays[attempt]).await;
                }
            }
        }
    }

    Err(last_err)
}

fn build_request_headers(
    url: &Url,
    cookies: &[StoredCookie],
    referer: Option<&str>,
    is_xhr: bool,
) -> Result<HeaderMap, String> {
    let mut headers = HeaderMap::new();
    headers.insert(USER_AGENT, HeaderValue::from_static(DESKTOP_CHROME_UA));
    headers.insert(
        ACCEPT,
        HeaderValue::from_static("application/json, text/html, text/plain, */*"),
    );

    if is_xhr {
        headers.insert(
            "X-Requested-With",
            HeaderValue::from_static("XMLHttpRequest"),
        );
    }

    if let Some(ref_url) = referer {
        if let Ok(val) = HeaderValue::from_str(ref_url) {
            headers.insert(REFERER, val);
        }
    }

    if let Some(cookie_header) = build_cookie_header(cookies, url) {
        if let Ok(val) = HeaderValue::from_str(&cookie_header) {
            headers.insert(COOKIE, val);
        }
    }

    Ok(headers)
}

/// 根据目标 URL 的主机名、路径与协议筛选匹配的 Cookie，并拼装标准 Cookie 头。
pub fn build_cookie_header(cookies: &[StoredCookie], url: &Url) -> Option<String> {
    let host = url.host_str()?.to_ascii_lowercase();
    let req_path = url.path();
    let is_https = url.scheme().eq_ignore_ascii_case("https");

    let mut dedup: HashMap<&str, (&StoredCookie, usize)> = HashMap::new();
    for cookie in cookies {
        if cookie.secure && !is_https {
            continue;
        }
        if !domain_matches(&host, &cookie.domain) {
            continue;
        }
        if !path_matches(req_path, &cookie.path) {
            continue;
        }
        let specificity = cookie.domain.len() + cookie.path.len();
        match dedup.get(cookie.name.as_str()) {
            Some((_, prev_spec)) if *prev_spec > specificity => {}
            _ => {
                dedup.insert(cookie.name.as_str(), (cookie, specificity));
            }
        }
    }

    if dedup.is_empty() {
        return None;
    }

    let mut pairs: Vec<String> = dedup
        .into_values()
        .map(|(c, _)| format!("{}={}", c.name, c.value))
        .collect();
    pairs.sort();
    Some(pairs.join("; "))
}

fn domain_matches(host: &str, cookie_domain: &str) -> bool {
    let trimmed = cookie_domain.trim().trim_start_matches('.').to_ascii_lowercase();
    if trimmed.is_empty() {
        return true;
    }
    host == trimmed || host.ends_with(&format!(".{}", trimmed))
}

fn path_matches(req_path: &str, cookie_path: &str) -> bool {
    let normalized = if cookie_path.is_empty() {
        "/"
    } else {
        cookie_path
    };
    if normalized == "/" {
        return true;
    }
    req_path == normalized
        || req_path.starts_with(normalized)
            && (normalized.ends_with('/')
                || req_path.as_bytes().get(normalized.len()) == Some(&b'/'))
}
