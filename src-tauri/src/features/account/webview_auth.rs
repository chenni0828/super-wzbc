#[cfg(any(desktop, target_os = "android"))]
use crate::features::electricity::service::{
    self as electricity_service, ElectricityProbeStatus,
};
#[cfg(any(desktop, target_os = "android"))]
use crate::features::library_seat::service::{
    self as library_seat_service, LibrarySeatProbeStatus,
};
use crate::features::schedule::parser::StudentProfileInfo;
#[cfg(any(desktop, target_os = "android"))]
use crate::features::schedule::service::{self as schedule_service, JwxtFetchOutcome};
#[cfg(any(desktop, target_os = "android"))]
use crate::features::tasks::service::{self as tasks_service, ChaoxingProbeStatus};
use crate::shared::storage::AppState;
#[cfg(any(desktop, target_os = "android"))]
use crate::shared::vault::find_cookie_value;
use crate::shared::vault::StoredCookie;
use std::collections::HashMap;
#[cfg(desktop)]
use std::path::PathBuf;
use std::time::{Duration, Instant};
#[cfg(desktop)]
use tauri::webview::NewWindowResponse;
use tauri::{AppHandle, Url};
#[cfg(desktop)]
use tauri::{Manager, WebviewUrl, WebviewWindow, WebviewWindowBuilder};
#[cfg(target_os = "android")]
use tauri_plugin_android_auth::{AndroidAuth, AndroidAuthExt, OpenAuthSessionRequest};

pub const PORTAL_LOGIN_URL: &str = "https://portal.wzbc.edu.cn/";
/// 门户服务磁贴页，仅在自动 SSO 异常时作为人工兜底回退页。
pub const PORTAL_FALLBACK_URL: &str = "https://portal.wzbc.edu.cn/main.html#/ManageCenter";
/// 门户「教务系统」磁贴背后的真实 SSO 入口（302 -> index_initMenu.html）。
pub const JWXT_SSO_URL: &str = "https://eas.wzbc.edu.cn/sso/ddlogin";
/// 门户「电费查询」磁贴背后的真实 SSO 入口（302 -> view/service/electric/main）。
pub const ELECTRICITY_SSO_URL: &str = "http://qd.wzbc.edu.cn/index.php/auth2/service/electric/index";
/// 门户「图书馆座位预约」磁贴背后的真实 SSO 入口（302 -> view/library/seat/main，同域 qd.wzbc.edu.cn）。
pub const LIBRARY_SEAT_SSO_URL: &str = "http://qd.wzbc.edu.cn/index.php/auth2/library/seat/index";
pub const CHAOXING_LOGIN_URL: &str =
    "https://passport2.chaoxing.com/login?fid=&newversion=true&refer=https%3A%2F%2Fwww.chaoxing.com%2F";

#[cfg(any(desktop, target_os = "android"))]
const JWXT_COOKIE_URLS: &[&str] = &[
    "https://eas.wzbc.edu.cn/jwglxt/",
    "https://eas.wzbc.edu.cn/",
];
#[cfg(any(desktop, target_os = "android"))]
const ELECTRICITY_COOKIE_URLS: &[&str] = &[
    "http://qd.wzbc.edu.cn/",
    "http://qd.wzbc.edu.cn/index.php/data/service/electric/index",
];
#[cfg(any(desktop, target_os = "android"))]
const CHAOXING_COOKIE_URLS: &[&str] = &[
    "https://stat2-ans.chaoxing.com/",
    "https://mooc2-ans.chaoxing.com/",
    "https://mooc1.chaoxing.com/",
    "https://mooc1-api.chaoxing.com/",
    "https://i.chaoxing.com/",
];

#[cfg(any(desktop, target_os = "android"))]
const LOGIN_TIMEOUT: Duration = Duration::from_secs(300);
#[cfg(any(desktop, target_os = "android"))]
const POLL_INTERVAL: Duration = Duration::from_millis(800);
#[cfg(any(desktop, target_os = "android"))]
const PORTAL_STABLE_TICKS_REQUIRED: u8 = 2;
/// CAS 静默换票 302 往往短暂停留 cas.wzbc.edu.cn 几百毫秒，连续命中达到该阈值才判定为需要人工重新登录。
#[cfg(any(desktop, target_os = "android"))]
const CAS_BOUNCE_TICKS_REQUIRED: u8 = 4;
/// 同一 Cookie 指纹探测失败后的复测冷却时间（兼容 PHP/Java 登录前后不更换 SessionID 的场景）。
pub const COOKIE_REPROBE_COOLDOWN: Duration = Duration::from_secs(2);
#[cfg(any(desktop, target_os = "android"))]
const JWXT_SSO_TIMEOUT: Duration = Duration::from_secs(12);
#[cfg(any(desktop, target_os = "android"))]
const ELECTRICITY_SSO_TIMEOUT: Duration = Duration::from_secs(12);

#[derive(Debug, Default)]
pub struct VerifiedPortalCapture {
    pub jwxt_cookies: Option<Vec<StoredCookie>>,
    pub jwxt_profile: Option<StudentProfileInfo>,
    pub electricity_cookies: Option<Vec<StoredCookie>>,
}

#[derive(Debug)]
pub enum PortalWebViewOutcome {
    Verified(VerifiedPortalCapture),
    Cancelled,
    Timeout,
}

#[derive(Debug)]
pub enum ChaoxingWebViewOutcome {
    Verified(Vec<StoredCookie>),
    Cancelled,
    Timeout,
}

/// 严格判断 URL 是否已真正进入智慧门户登录后的主界面（兼容 PC `#/Student`、`#/ManageCenter` 与移动端主路由）。
/// 排除未登录时 `portal.wzbc.edu.cn/` -> 裸 `main.html` -> `index.html` / `diversionPage.html` -> `cas.wzbc.edu.cn` 的短暂跳转。
pub fn is_portal_authenticated_url(url_str: &str) -> bool {
    let parsed = match Url::parse(url_str) {
        Ok(u) => u,
        Err(_) => return false,
    };
    let host = match parsed.host_str() {
        Some(h) => h.to_ascii_lowercase(),
        None => return false,
    };
    if host != "portal.wzbc.edu.cn" {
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

    if path.ends_with("/main.html") {
        return match parsed.fragment() {
            Some(frag) => {
                let trimmed = frag.trim();
                let lower = trimmed.to_ascii_lowercase();
                trimmed.starts_with('/')
                    && trimmed.len() > 1
                    && !lower.contains("login")
                    && !lower.contains("diversion")
            }
            None => false,
        };
    }

    if path.ends_with("/mobile.html") || path.contains("/mobile/") || path.contains("/h5/") {
        let frag_lower = parsed.fragment().unwrap_or("").to_ascii_lowercase();
        return !frag_lower.contains("login") && !frag_lower.contains("diversion");
    }

    false
}

/// 判断是否仍处于 CAS 统一身份认证登录页或分流页（用户尚未完成门户认证，绝不打断输入）。
pub fn is_cas_or_login_bounce_url(url_str: &str) -> bool {
    let lower = url_str.to_ascii_lowercase();
    lower.contains("cas.wzbc.edu.cn") || lower.contains("diversionpage")
}

/// 判断是否被正方 V9.0 踢回教务本地登录页 `login_slogin.html`（表示 SSO 异常，应回门户 `#/ManageCenter` 兜底）。
pub fn is_jwxt_local_login_url(url_str: &str) -> bool {
    let lower = url_str.to_ascii_lowercase();
    lower.contains("eas.wzbc.edu.cn") && lower.contains("login_slogin")
}

/// 拦截认证窗口内 `target="_blank"` / `window.open` 打开的校方/学习通链接，使其在当前认证窗内打开以便捕获 Cookie。
pub fn should_intercept_new_window_url(url: &Url) -> bool {
    let host = match url.host_str() {
        Some(h) => h.to_ascii_lowercase(),
        None => return false,
    };
    host == "wzbc.edu.cn"
        || host.ends_with(".wzbc.edu.cn")
        || host == "chaoxing.com"
        || host.ends_with(".chaoxing.com")
}

/// 生成 Cookie 列表的稳定指纹，用于在轮询中节流真实接口探测请求，避免高频重复请求同一批匿名 Cookie。
pub fn cookie_fingerprint(cookies: &[StoredCookie]) -> String {
    let mut parts: Vec<String> = cookies
        .iter()
        .map(|c| {
            format!(
                "{}|{}|{}={}",
                c.domain.to_ascii_lowercase(),
                c.path,
                c.name,
                c.value
            )
        })
        .collect();
    parts.sort();
    parts.join(";")
}

/// Cookie 真实接口探测节流器：
/// - Cookie 指纹变化时立刻探测；
/// - 页面跳转到目标域（例如从 CAS 回调到 `qd.wzbc.edu.cn` / `eas.wzbc.edu.cn`）且 URL 变化时立刻复测；
/// - 同指纹同 URL 超过冷却期（默认 2 秒）后允许复测，兼容服务端登录前后复用同一 `PHPSESSID` / `JSESSIONID` 的场景。
#[derive(Debug, Default)]
pub struct CookieProbeThrottle {
    last_fp: String,
    last_url: String,
    last_probed_at: Option<Instant>,
}

impl CookieProbeThrottle {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn should_probe(
        &self,
        fp: &str,
        current_url: &str,
        target_host_suffix: &str,
        now: Instant,
        cooldown: Duration,
    ) -> bool {
        let Some(last_at) = self.last_probed_at else {
            return true;
        };
        if fp != self.last_fp {
            return true;
        }
        if !current_url.is_empty()
            && current_url != self.last_url
            && url_matches_host_suffix(current_url, target_host_suffix)
        {
            return true;
        }
        now.saturating_duration_since(last_at) >= cooldown
    }

    pub fn mark_probed(&mut self, fp: String, current_url: &str, now: Instant) {
        self.last_fp = fp;
        self.last_url = current_url.to_string();
        self.last_probed_at = Some(now);
    }
}

fn url_matches_host_suffix(url_str: &str, host_suffix: &str) -> bool {
    let parsed = match Url::parse(url_str) {
        Ok(u) => u,
        Err(_) => return false,
    };
    let host = match parsed.host_str() {
        Some(h) => h.to_ascii_lowercase(),
        None => return false,
    };
    let suffix = host_suffix.trim().trim_start_matches('.').to_ascii_lowercase();
    !suffix.is_empty() && (host == suffix || host.ends_with(&format!(".{}", suffix)))
}

#[cfg(any(desktop, target_os = "android"))]
fn format_auth_title(short_title: &str) -> String {
    #[cfg(target_os = "android")]
    {
        short_title.to_string()
    }
    #[cfg(not(target_os = "android"))]
    {
        format!("SuperWZBC · {}", short_title)
    }
}

/// 将 Android `CookieManager.getCookie(url)` 返回的标准 Cookie 头字符串（`"k1=v1; k2=v2"`）
/// 归一化为对应目标域的 `StoredCookie` 列表。
/// 说明：Android `CookieManager.getCookie` 可完整读取 `HttpOnly` / `Secure` Cookie 值，但剥离了属性元数据，
/// 因此以传入 URL 的 host 与 scheme 补全 `domain` / `path` / `secure` 供 `shared::http::build_cookie_header` 匹配。
pub fn parse_cookie_header_for_url(raw_header: &str, url_str: &str) -> Vec<StoredCookie> {
    let parsed = match Url::parse(url_str) {
        Ok(u) => u,
        Err(_) => return Vec::new(),
    };
    let host = match parsed.host_str() {
        Some(h) if !h.trim().is_empty() => h.to_ascii_lowercase(),
        _ => return Vec::new(),
    };
    let is_https = parsed.scheme().eq_ignore_ascii_case("https");

    let mut result = Vec::new();
    for segment in raw_header.split(';') {
        let trimmed = segment.trim();
        if trimmed.is_empty() {
            continue;
        }
        let Some((raw_name, raw_val)) = trimmed.split_once('=') else {
            continue;
        };
        let name = raw_name.trim();
        if name.is_empty() {
            continue;
        }
        result.push(StoredCookie {
            name: name.to_string(),
            value: raw_val.trim().to_string(),
            domain: host.clone(),
            path: "/".to_string(),
            secure: is_https,
            http_only: false,
        });
    }
    result
}

#[cfg(any(desktop, target_os = "android"))]
fn merge_cookies_for_urls(
    cookies_by_url: &HashMap<String, Vec<StoredCookie>>,
    urls: &[&str],
) -> Vec<StoredCookie> {
    let mut map: HashMap<(String, String, String), StoredCookie> = HashMap::new();
    for url in urls {
        if let Some(list) = cookies_by_url.get(*url) {
            for cookie in list {
                let key = (
                    cookie.name.clone(),
                    cookie.domain.to_ascii_lowercase(),
                    cookie.path.clone(),
                );
                map.insert(key, cookie.clone());
            }
        }
    }
    map.into_values().collect()
}

#[cfg(not(any(desktop, target_os = "android")))]
pub async fn run_portal_webview_login(
    _app: &AppHandle,
    _state: &AppState,
    _only_electricity: bool,
    _clear_browsing_data: bool,
) -> Result<PortalWebViewOutcome, String> {
    Err("当前平台暂不支持内置 WebView Cookie 读取".to_string())
}

#[cfg(not(any(desktop, target_os = "android")))]
pub async fn run_chaoxing_webview_login(
    _app: &AppHandle,
    _state: &AppState,
    _clear_browsing_data: bool,
) -> Result<ChaoxingWebViewOutcome, String> {
    Err("当前平台暂不支持内置 WebView Cookie 读取".to_string())
}

/// 在独立后台线程调用 `cookies_for_url`，规避 Windows WebView2 同步死锁（wry#583）。
#[cfg(desktop)]
async fn read_cookies_for_url_async(
    window: &WebviewWindow,
    url_str: &str,
) -> Result<Vec<StoredCookie>, String> {
    let parsed = Url::parse(url_str).map_err(|e| format!("无效 Cookie URL：{}", e))?;
    let default_host = parsed.host_str().unwrap_or("").to_string();
    let win = window.clone();

    tokio::task::spawn_blocking(move || {
        let raw_cookies = win
            .cookies_for_url(parsed)
            .map_err(|e| format!("读取 WebView Cookie 失败：{}", e))?;
        let converted = raw_cookies
            .into_iter()
            .map(|c| StoredCookie {
                name: c.name().to_string(),
                value: c.value().to_string(),
                domain: c
                    .domain()
                    .map(ToOwned::to_owned)
                    .unwrap_or_else(|| default_host.clone()),
                path: c.path().unwrap_or("/").to_string(),
                secure: c.secure().unwrap_or(false),
                http_only: c.http_only().unwrap_or(false),
            })
            .collect();
        Ok(converted)
    })
    .await
    .map_err(|e| format!("读取 Cookie 线程异常：{}", e))?
}

#[cfg(desktop)]
fn open_desktop_auth_window(
    app: &AppHandle,
    label: &str,
    title: &str,
    initial_url: &str,
    profile_dir: PathBuf,
    width: f64,
    height: f64,
) -> Result<WebviewWindow, String> {
    if let Some(existing) = app.get_webview_window(label) {
        let _ = existing.close();
    }
    let _ = std::fs::create_dir_all(&profile_dir);
    let parsed = Url::parse(initial_url).map_err(|e| format!("无效登录入口地址：{}", e))?;
    let app_for_new_win = app.clone();
    let label_owned = label.to_string();

    WebviewWindowBuilder::new(app, label, WebviewUrl::External(parsed))
        .title(title)
        .data_directory(profile_dir)
        .inner_size(width, height)
        .center()
        .resizable(true)
        .on_new_window(move |url, _features| {
            if should_intercept_new_window_url(&url) {
                if let Some(win) = app_for_new_win.get_webview_window(&label_owned) {
                    let _ = win.navigate(url);
                }
                return NewWindowResponse::Deny;
            }
            NewWindowResponse::Allow
        })
        .build()
        .map_err(|e| format!("创建 WebView 登录窗口失败：{}", e))
}

#[cfg(any(desktop, target_os = "android"))]
struct AuthPollSnapshot {
    alive: bool,
    current_url: String,
    cookies_by_url: HashMap<String, Vec<StoredCookie>>,
}

#[cfg(any(desktop, target_os = "android"))]
enum AuthSession {
    #[cfg(desktop)]
    Desktop {
        app: AppHandle,
        label: String,
        window: WebviewWindow,
    },
    #[cfg(target_os = "android")]
    Android { plugin: AndroidAuth<tauri::Wry> },
}

#[cfg(any(desktop, target_os = "android"))]
impl AuthSession {
    #[allow(clippy::too_many_arguments)]
    async fn open(
        app: &AppHandle,
        state: &AppState,
        label: &str,
        profile_subdir: &str,
        title: &str,
        initial_url: &str,
        clear_browsing_data: bool,
        width: f64,
        height: f64,
    ) -> Result<Self, String> {
        #[cfg(desktop)]
        {
            let profile_dir = state.base_dir.join("auth_profiles").join(profile_subdir);
            let window = open_desktop_auth_window(
                app,
                label,
                title,
                initial_url,
                profile_dir,
                width,
                height,
            )?;
            if clear_browsing_data {
                let _ = window.clear_all_browsing_data();
                if let Ok(u) = Url::parse(initial_url) {
                    let _ = window.navigate(u);
                }
            }
            Ok(Self::Desktop {
                app: app.clone(),
                label: label.to_string(),
                window,
            })
        }

        #[cfg(target_os = "android")]
        {
            let _ = (state, label, profile_subdir, width, height);
            let plugin = app.android_auth().clone();
            plugin
                .open_auth_session(OpenAuthSessionRequest {
                    title: title.to_string(),
                    url: initial_url.to_string(),
                    clear_browsing_data,
                    intercept_hosts: vec!["wzbc.edu.cn".to_string(), "chaoxing.com".to_string()],
                })
                .await?;
            Ok(Self::Android { plugin })
        }
    }

    async fn poll(&self, cookie_urls: &[&str]) -> Result<AuthPollSnapshot, String> {
        match self {
            #[cfg(desktop)]
            Self::Desktop { app, label, window } => {
                if app.get_webview_window(label).is_none() {
                    return Ok(AuthPollSnapshot {
                        alive: false,
                        current_url: String::new(),
                        cookies_by_url: HashMap::new(),
                    });
                }
                let current_url = window.url().ok().map(|u| u.to_string()).unwrap_or_default();
                let mut cookies_by_url = HashMap::with_capacity(cookie_urls.len());
                for url in cookie_urls {
                    if let Ok(list) = read_cookies_for_url_async(window, url).await {
                        cookies_by_url.insert((*url).to_string(), list);
                    }
                }
                Ok(AuthPollSnapshot {
                    alive: true,
                    current_url,
                    cookies_by_url,
                })
            }
            #[cfg(target_os = "android")]
            Self::Android { plugin } => {
                let req_urls: Vec<String> = cookie_urls.iter().map(|u| (*u).to_string()).collect();
                let resp = plugin.poll_auth_session(req_urls).await?;
                let mut cookies_by_url = HashMap::with_capacity(resp.cookies_by_url.len());
                for (url, raw_header) in resp.cookies_by_url {
                    let parsed = parse_cookie_header_for_url(&raw_header, &url);
                    if !parsed.is_empty() {
                        cookies_by_url.insert(url, parsed);
                    }
                }
                Ok(AuthPollSnapshot {
                    alive: resp.alive,
                    current_url: resp.current_url,
                    cookies_by_url,
                })
            }
        }
    }

    async fn set_title(&self, title: &str) {
        match self {
            #[cfg(desktop)]
            Self::Desktop { window, .. } => {
                let _ = window.set_title(title);
            }
            #[cfg(target_os = "android")]
            Self::Android { plugin } => {
                let _ = plugin.set_auth_title(title.to_string()).await;
            }
        }
    }

    async fn navigate(&self, url_str: &str) {
        match self {
            #[cfg(desktop)]
            Self::Desktop { window, .. } => {
                if let Ok(u) = Url::parse(url_str) {
                    let _ = window.navigate(u);
                }
            }
            #[cfg(target_os = "android")]
            Self::Android { plugin } => {
                let _ = plugin.navigate_auth_session(url_str.to_string()).await;
            }
        }
    }

    async fn close(&self) {
        match self {
            #[cfg(desktop)]
            Self::Desktop { app, label, window } => {
                if app.get_webview_window(label).is_some() {
                    let _ = window.close();
                }
            }
            #[cfg(target_os = "android")]
            Self::Android { plugin } => {
                let _ = plugin.close_auth_session().await;
            }
        }
    }
}

/// 跨端智慧门户授权登录（Windows WebView2 / Android 原生模态 WebView 统一状态机）：
/// 1. 桌面端使用独立 WebView2 profile，Android 端使用全屏原生 AuthWebViewDialog，均拦截校内域新开窗口；
/// 2. 门户稳定进入已登录路由后，依次访问真实 SSO 入口 `JWXT_SSO_URL` 与 `ELECTRICITY_SSO_URL`；
/// 3. 解除 Cookie 探测对 `current_url` 的强绑定，按目标域名轮询 + 指纹去重 + 真实后端接口验真；
/// 4. 教务验真后若电费因校外网络不可达，自动关窗保留教务；若仅补充授权电费则回 `#/ManageCenter` 引导手动点磁贴。
#[cfg(any(desktop, target_os = "android"))]
pub async fn run_portal_webview_login(
    app: &AppHandle,
    state: &AppState,
    only_electricity: bool,
    clear_browsing_data: bool,
) -> Result<PortalWebViewOutcome, String> {
    let initial_title = if only_electricity {
        format_auth_title("电费授权（登录后自动跳转）")
    } else {
        format_auth_title("智慧门户登录（完成后自动继续）")
    };

    let session = AuthSession::open(
        app,
        state,
        "auth-portal",
        "portal",
        &initial_title,
        PORTAL_LOGIN_URL,
        clear_browsing_data && !only_electricity,
        1040.0,
        740.0,
    )
    .await?;

    let started_at = Instant::now();
    let mut captured = VerifiedPortalCapture::default();
    let mut jwxt_probe = CookieProbeThrottle::new();
    let mut elec_probe = CookieProbeThrottle::new();
    let mut elec_network_unreachable = false;

    #[derive(PartialEq, Eq)]
    enum Phase {
        WaitingPortalLogin { stable_hits: u8 },
        ProbingJwxt { since: Instant, cas_hits: u8 },
        ProbingElectricity { since: Instant, cas_hits: u8 },
        WaitingManualServices,
    }

    let mut phase = Phase::WaitingPortalLogin { stable_hits: 0 };
    let mut closed_by_user = false;

    while started_at.elapsed() < LOGIN_TIMEOUT {
        let mut needed_urls: Vec<&str> = Vec::with_capacity(4);
        if !only_electricity && captured.jwxt_cookies.is_none() {
            needed_urls.extend_from_slice(JWXT_COOKIE_URLS);
        }
        if captured.electricity_cookies.is_none() {
            needed_urls.extend_from_slice(ELECTRICITY_COOKIE_URLS);
        }

        let snapshot = match session.poll(&needed_urls).await {
            Ok(s) => s,
            Err(_) => {
                tokio::time::sleep(POLL_INTERVAL).await;
                continue;
            }
        };

        if !snapshot.alive {
            closed_by_user = true;
            break;
        }

        let current_url = snapshot.current_url;
        let poll_now = Instant::now();

        // 1. 按目标域名持续轮询教务 Cookie（不绑定 current_url），配合短冷却节流与真实课表接口验真
        if !only_electricity && captured.jwxt_cookies.is_none() {
            let jwxt_now = merge_cookies_for_urls(&snapshot.cookies_by_url, JWXT_COOKIE_URLS);
            let has_eas_cookie = jwxt_now
                .iter()
                .any(|c| c.domain.to_ascii_lowercase().contains("eas.wzbc.edu.cn"));
            if has_eas_cookie {
                let fp = cookie_fingerprint(&jwxt_now);
                if jwxt_probe.should_probe(
                    &fp,
                    &current_url,
                    "eas.wzbc.edu.cn",
                    poll_now,
                    COOKIE_REPROBE_COOLDOWN,
                ) {
                    jwxt_probe.mark_probed(fp, &current_url, poll_now);
                    if let Ok(JwxtFetchOutcome::Ok { parsed, .. }) =
                        schedule_service::fetch_jwxt_schedule_with_cookies(
                            state,
                            &jwxt_now,
                            None,
                            None,
                        )
                        .await
                    {
                        captured.jwxt_cookies = Some(jwxt_now);
                        captured.jwxt_profile = Some(parsed.profile);
                    }
                }
            }
        }

        // 2. 按目标域名持续轮询电费 Cookie（不绑定 current_url），兼容 PHP 登录前后复用同值 PHPSESSID
        if captured.electricity_cookies.is_none() {
            let elec_now = merge_cookies_for_urls(&snapshot.cookies_by_url, ELECTRICITY_COOKIE_URLS);
            if find_cookie_value(&elec_now, "PHPSESSID").is_some() {
                let fp = cookie_fingerprint(&elec_now);
                if elec_probe.should_probe(
                    &fp,
                    &current_url,
                    "qd.wzbc.edu.cn",
                    poll_now,
                    COOKIE_REPROBE_COOLDOWN,
                ) {
                    elec_probe.mark_probed(fp, &current_url, poll_now);
                    match electricity_service::probe_electricity_cookies(state, &elec_now).await {
                        Ok(ElectricityProbeStatus::Authenticated) => {
                            captured.electricity_cookies = Some(elec_now);
                        }
                        Ok(ElectricityProbeStatus::Error(_)) => {
                            // 兼容未绑定校内寝室（电费返回 10001/10002）的走读生：回退用同域图书馆座位接口验真 PHPSESSID
                            if let Ok(LibrarySeatProbeStatus::Authenticated) =
                                library_seat_service::probe_library_seat_cookies(state, &elec_now)
                                    .await
                            {
                                captured.electricity_cookies = Some(elec_now);
                            }
                        }
                        Err(_) => {
                            if matches!(phase, Phase::ProbingElectricity { .. }) {
                                elec_network_unreachable = true;
                            }
                        }
                        _ => {}
                    }
                }
            }
        }

        // 所有目标会话均已真实验证通过，立刻关闭窗口并返回
        let all_verified = if only_electricity {
            captured.electricity_cookies.is_some()
        } else {
            captured.jwxt_cookies.is_some() && captured.electricity_cookies.is_some()
        };
        if all_verified {
            session.close().await;
            return Ok(PortalWebViewOutcome::Verified(captured));
        }

        // 状态机推进（允许 CAS 静默换票短暂经过 cas.wzbc.edu.cn，杜绝退回死锁）
        match phase {
            Phase::WaitingPortalLogin { mut stable_hits } => {
                if !only_electricity && captured.jwxt_cookies.is_some() {
                    // 教务已验真（例如用户手动点进教务或 CAS 静默换票刚完成），直接推进电费授权，不再死等门户 URL
                    session
                        .set_title(&format_auth_title("教务已就绪，正在授权电费会话…"))
                        .await;
                    session.navigate(ELECTRICITY_SSO_URL).await;
                    phase = Phase::ProbingElectricity {
                        since: Instant::now(),
                        cas_hits: 0,
                    };
                } else if is_portal_authenticated_url(&current_url) {
                    stable_hits = stable_hits.saturating_add(1);
                    if stable_hits >= PORTAL_STABLE_TICKS_REQUIRED {
                        if only_electricity {
                            session
                                .set_title(&format_auth_title("门户已登录，正在授权电费会话…"))
                                .await;
                            session.navigate(ELECTRICITY_SSO_URL).await;
                            phase = Phase::ProbingElectricity {
                                since: Instant::now(),
                                cas_hits: 0,
                            };
                        } else {
                            session
                                .set_title(&format_auth_title("门户已登录，正在建立教务会话…"))
                                .await;
                            session.navigate(JWXT_SSO_URL).await;
                            phase = Phase::ProbingJwxt {
                                since: Instant::now(),
                                cas_hits: 0,
                            };
                        }
                    } else {
                        phase = Phase::WaitingPortalLogin { stable_hits };
                    }
                } else {
                    phase = Phase::WaitingPortalLogin { stable_hits: 0 };
                }
            }
            Phase::ProbingJwxt {
                since,
                mut cas_hits,
            } => {
                if captured.jwxt_cookies.is_some() {
                    session
                        .set_title(&format_auth_title("教务已就绪，正在授权电费会话…"))
                        .await;
                    session.navigate(ELECTRICITY_SSO_URL).await;
                    phase = Phase::ProbingElectricity {
                        since: Instant::now(),
                        cas_hits: 0,
                    };
                } else if is_cas_or_login_bounce_url(&current_url) {
                    cas_hits = cas_hits.saturating_add(1);
                    if cas_hits >= CAS_BOUNCE_TICKS_REQUIRED {
                        // 持续停留在 CAS 登录表单才退回等待态，避免把正常的静默换票 302 误判为未登录
                        session.set_title(&initial_title).await;
                        phase = Phase::WaitingPortalLogin { stable_hits: 0 };
                    } else {
                        phase = Phase::ProbingJwxt { since, cas_hits };
                    }
                } else if is_jwxt_local_login_url(&current_url)
                    || since.elapsed() > JWXT_SSO_TIMEOUT
                {
                    // SSO 异常或被正方踢到本地登录页：回到门户磁贴中心引导用户手动点击，绝不循环跳旧 URL
                    session
                        .set_title(&format_auth_title("请在门户点击「教务系统」继续"))
                        .await;
                    session.navigate(PORTAL_FALLBACK_URL).await;
                    phase = Phase::WaitingManualServices;
                } else {
                    phase = Phase::ProbingJwxt { since, cas_hits: 0 };
                }
            }
            Phase::ProbingElectricity {
                since,
                mut cas_hits,
            } => {
                if is_cas_or_login_bounce_url(&current_url) && captured.jwxt_cookies.is_none() {
                    cas_hits = cas_hits.saturating_add(1);
                    if cas_hits >= CAS_BOUNCE_TICKS_REQUIRED {
                        session.set_title(&initial_title).await;
                        phase = Phase::WaitingPortalLogin { stable_hits: 0 };
                    } else {
                        phase = Phase::ProbingElectricity { since, cas_hits };
                    }
                } else if elec_network_unreachable || since.elapsed() > ELECTRICITY_SSO_TIMEOUT {
                    if !only_electricity && captured.jwxt_cookies.is_some() {
                        // 全量登录下教务已验真、电费受校外/网络限制失败：自动关窗保留教务，不让用户干等
                        session.close().await;
                        return Ok(PortalWebViewOutcome::Verified(captured));
                    }
                    session
                        .set_title(&format_auth_title("请在门户点击「电费查询」或关闭"))
                        .await;
                    session.navigate(PORTAL_FALLBACK_URL).await;
                    phase = Phase::WaitingManualServices;
                } else {
                    phase = Phase::ProbingElectricity { since, cas_hits: 0 };
                }
            }
            Phase::WaitingManualServices => {
                // 此阶段不再自动导航，完全由用户在门户点击磁贴（新窗口已在当前窗内拦截）或手动关窗
            }
        }

        tokio::time::sleep(POLL_INTERVAL).await;
    }

    session.close().await;

    if captured.jwxt_cookies.is_some() || captured.electricity_cookies.is_some() {
        return Ok(PortalWebViewOutcome::Verified(captured));
    }

    if closed_by_user {
        Ok(PortalWebViewOutcome::Cancelled)
    } else {
        Ok(PortalWebViewOutcome::Timeout)
    }
}

/// 跨端学习通 WebView 授权登录（目标域名轮询 + 真实聚合接口验真）。
#[cfg(any(desktop, target_os = "android"))]
pub async fn run_chaoxing_webview_login(
    app: &AppHandle,
    state: &AppState,
    clear_browsing_data: bool,
) -> Result<ChaoxingWebViewOutcome, String> {
    let chaoxing_title = format_auth_title("学习通授权登录");
    let session = AuthSession::open(
        app,
        state,
        "auth-chaoxing",
        "chaoxing",
        &chaoxing_title,
        CHAOXING_LOGIN_URL,
        clear_browsing_data,
        980.0,
        720.0,
    )
    .await?;

    let started_at = Instant::now();
    let mut cx_probe = CookieProbeThrottle::new();

    while started_at.elapsed() < LOGIN_TIMEOUT {
        let snapshot = match session.poll(CHAOXING_COOKIE_URLS).await {
            Ok(s) => s,
            Err(_) => {
                tokio::time::sleep(POLL_INTERVAL).await;
                continue;
            }
        };

        if !snapshot.alive {
            return Ok(ChaoxingWebViewOutcome::Cancelled);
        }

        let current_url = snapshot.current_url;
        let poll_now = Instant::now();
        let raw_cookies = merge_cookies_for_urls(&snapshot.cookies_by_url, CHAOXING_COOKIE_URLS);
        let cookies = tasks_service::normalize_chaoxing_cookies(&raw_cookies);
        let has_uid = find_cookie_value(&cookies, "_uid").is_some()
            || find_cookie_value(&cookies, "UID").is_some();
        if has_uid {
            let fp = cookie_fingerprint(&cookies);
            if cx_probe.should_probe(
                &fp,
                &current_url,
                "chaoxing.com",
                poll_now,
                COOKIE_REPROBE_COOLDOWN,
            ) {
                cx_probe.mark_probed(fp, &current_url, poll_now);
                if let Ok(ChaoxingProbeStatus::Authenticated) =
                    tasks_service::probe_chaoxing_cookies(state, &cookies).await
                {
                    session.close().await;
                    return Ok(ChaoxingWebViewOutcome::Verified(cookies));
                }
            }
        }

        tokio::time::sleep(POLL_INTERVAL).await;
    }

    session.close().await;
    Ok(ChaoxingWebViewOutcome::Timeout)
}
