use crate::shared::vault::StoredCookie;
use reqwest::header::{HeaderMap, HeaderValue, ACCEPT, COOKIE, REFERER, USER_AGENT};
use std::collections::HashMap;
use std::time::Duration;
use url::Url;

pub const DESKTOP_CHROME_UA: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36";

#[derive(Debug, Clone)]
pub struct HttpResponseData {
    pub status: u16,
    pub body: String,
    pub final_url: String,
}

#[derive(Debug, Clone)]
pub struct HttpClient {
    client: reqwest::Client,
}

impl HttpClient {
    pub fn new() -> Result<Self, String> {
        let client = reqwest::Client::builder()
            .user_agent(DESKTOP_CHROME_UA)
            .connect_timeout(Duration::from_secs(10))
            .timeout(Duration::from_secs(25))
            .redirect(reqwest::redirect::Policy::limited(10))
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
        let headers = build_request_headers(&url, cookies, referer, false)?;

        with_retry(|| async {
            let resp = self
                .client
                .get(url.clone())
                .headers(headers.clone())
                .send()
                .await
                .map_err(|e| format!("网络请求失败：{}", e))?;
            extract_response(resp).await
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
        let headers = build_request_headers(&url, cookies, referer, true)?;
        let owned_form: Vec<(String, String)> = form
            .iter()
            .map(|(k, v)| ((*k).to_string(), (*v).to_string()))
            .collect();

        with_retry(|| async {
            let resp = self
                .client
                .post(url.clone())
                .headers(headers.clone())
                .form(&owned_form)
                .send()
                .await
                .map_err(|e| format!("网络请求失败：{}", e))?;
            extract_response(resp).await
        })
        .await
    }
}

async fn extract_response(resp: reqwest::Response) -> Result<HttpResponseData, String> {
    let status = resp.status().as_u16();
    let final_url = resp.url().to_string();
    let body = resp
        .text()
        .await
        .map_err(|e| format!("读取响应体失败：{}", e))?;
    Ok(HttpResponseData {
        status,
        body,
        final_url,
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
                if resp.status >= 500 && attempt < delays.len() {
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
