#[cfg(desktop)]
use crate::features::electricity::service::{
    self as electricity_service, ElectricityProbeStatus,
};
use crate::features::schedule::parser::StudentProfileInfo;
#[cfg(desktop)]
use crate::features::schedule::service::{self as schedule_service, JwxtFetchOutcome};
#[cfg(desktop)]
use crate::features::tasks::service::{self as tasks_service, ChaoxingProbeStatus};
use crate::shared::storage::AppState;
#[cfg(desktop)]
use crate::shared::vault::find_cookie_value;
use crate::shared::vault::StoredCookie;
#[cfg(desktop)]
use std::collections::HashMap;
#[cfg(desktop)]
use std::path::PathBuf;
#[cfg(desktop)]
use std::time::{Duration, Instant};
#[cfg(desktop)]
use tauri::webview::NewWindowResponse;
use tauri::{AppHandle, Url};
#[cfg(desktop)]
use tauri::{Manager, WebviewUrl, WebviewWindow, WebviewWindowBuilder};

pub const PORTAL_LOGIN_URL: &str = "https://portal.wzbc.edu.cn/";
/// 门户服务磁贴页，仅在自动 SSO 异常时作为人工兜底回退页。
pub const PORTAL_FALLBACK_URL: &str = "https://portal.wzbc.edu.cn/main.html#/ManageCenter";
/// 门户「教务系统」磁贴背后的真实 SSO 入口（302 -> index_initMenu.html）。
pub const JWXT_SSO_URL: &str = "https://eas.wzbc.edu.cn/sso/ddlogin";
/// 门户「电费查询」磁贴背后的真实 SSO 入口（302 -> view/service/electric/main）。
pub const ELECTRICITY_SSO_URL: &str = "http://qd.wzbc.edu.cn/index.php/auth2/service/electric/index";
pub const CHAOXING_LOGIN_URL: &str =
    "https://passport2.chaoxing.com/login?fid=&newversion=true&refer=https%3A%2F%2Fwww.chaoxing.com%2F";

#[cfg(desktop)]
const JWXT_COOKIE_URLS: &[&str] = &[
    "https://eas.wzbc.edu.cn/jwglxt/",
    "https://eas.wzbc.edu.cn/",
];
#[cfg(desktop)]
const ELECTRICITY_COOKIE_URLS: &[&str] = &[
    "http://qd.wzbc.edu.cn/",
    "http://qd.wzbc.edu.cn/index.php/data/service/electric/index",
];
#[cfg(desktop)]
const CHAOXING_COOKIE_URLS: &[&str] = &[
    "https://stat2-ans.chaoxing.com/",
    "https://mooc2-ans.chaoxing.com/",
    "https://mooc1.chaoxing.com/",
    "https://i.chaoxing.com/",
];

#[cfg(desktop)]
const LOGIN_TIMEOUT: Duration = Duration::from_secs(300);
#[cfg(desktop)]
const POLL_INTERVAL: Duration = Duration::from_millis(800);
#[cfg(desktop)]
const PORTAL_STABLE_TICKS_REQUIRED: u8 = 2;
#[cfg(desktop)]
const JWXT_SSO_TIMEOUT: Duration = Duration::from_secs(12);
#[cfg(desktop)]
const ELECTRICITY_SSO_TIMEOUT: Duration = Duration::from_secs(8);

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

/// 严格判断 URL 是否已真正进入智慧门户登录后的 SPA 主界面（如 `#/Student`、`#/ManageCenter`）。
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
    if path.contains("index.html") || path.contains("diversion") || path.contains("login") {
        return false;
    }
    if !path.ends_with("/main.html") {
        return false;
    }

    match parsed.fragment() {
        Some(frag) => {
            let trimmed = frag.trim();
            let lower = trimmed.to_ascii_lowercase();
            trimmed.starts_with('/')
                && trimmed.len() > 1
                && !lower.contains("login")
                && !lower.contains("diversion")
        }
        None => false,
    }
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

/// 生成 Cookie 列表的稳定指纹，用于在轮询中去重真实接口探测请求，避免重复探测同一批匿名 Cookie。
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

#[cfg(not(desktop))]
pub async fn run_portal_webview_login(
    _app: &AppHandle,
    _state: &AppState,
    _only_electricity: bool,
    _clear_browsing_data: bool,
) -> Result<PortalWebViewOutcome, String> {
    Err("移动端不支持桌面 WebView Cookie 直接读取，请使用自建后端代理授权流程".to_string())
}

#[cfg(not(desktop))]
pub async fn run_chaoxing_webview_login(
    _app: &AppHandle,
    _state: &AppState,
    _clear_browsing_data: bool,
) -> Result<ChaoxingWebViewOutcome, String> {
    Err("移动端不支持桌面 WebView Cookie 直接读取，请使用自建后端代理授权流程".to_string())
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
async fn collect_merged_cookies(window: &WebviewWindow, urls: &[&str]) -> Vec<StoredCookie> {
    let mut map: HashMap<(String, String, String), StoredCookie> = HashMap::new();
    for url in urls {
        if let Ok(list) = read_cookies_for_url_async(window, url).await {
            for cookie in list {
                let key = (
                    cookie.name.clone(),
                    cookie.domain.to_ascii_lowercase(),
                    cookie.path.clone(),
                );
                map.insert(key, cookie);
            }
        }
    }
    map.into_values().collect()
}

#[cfg(desktop)]
fn open_auth_window(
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

#[cfg(desktop)]
fn is_window_alive(app: &AppHandle, label: &str) -> bool {
    app.get_webview_window(label).is_some()
}

/// 桌面端智慧门户授权登录：
/// 1. 使用独立 WebView2 profile（不污染主窗口主题配置），拦截校内域新开窗口；
/// 2. 门户稳定进入已登录路由后，依次访问真实 SSO 入口 `JWXT_SSO_URL` 与 `ELECTRICITY_SSO_URL`；
/// 3. 解除 Cookie 探测对 `current_url` 的强绑定，按目标域名轮询 + 指纹去重 + 真实后端接口验真；
/// 4. 教务验真后若电费因校外网络不可达，自动关窗保留教务；若仅补充授权电费则回 `#/ManageCenter` 引导手动点磁贴。
#[cfg(desktop)]
pub async fn run_portal_webview_login(
    app: &AppHandle,
    state: &AppState,
    only_electricity: bool,
    clear_browsing_data: bool,
) -> Result<PortalWebViewOutcome, String> {
    let label = "auth-portal";
    let profile_dir = state.base_dir.join("auth_profiles").join("portal");
    let initial_title = if only_electricity {
        "SuperWZBC · 电费会话补充授权（请完成门户登录，随后自动跳转电费）"
    } else {
        "SuperWZBC · 智慧门户统一身份认证（请完成登录后自动继续）"
    };

    let window = open_auth_window(
        app,
        label,
        initial_title,
        PORTAL_LOGIN_URL,
        profile_dir,
        1040.0,
        740.0,
    )?;

    if clear_browsing_data && !only_electricity {
        let _ = window.clear_all_browsing_data();
        if let Ok(u) = Url::parse(PORTAL_LOGIN_URL) {
            let _ = window.navigate(u);
        }
    }

    let started_at = Instant::now();
    let mut captured = VerifiedPortalCapture::default();
    let mut last_probed_jwxt_fp = String::new();
    let mut last_probed_elec_fp = String::new();
    let mut elec_network_unreachable = false;

    #[derive(PartialEq, Eq)]
    enum Phase {
        WaitingPortalLogin { stable_hits: u8 },
        ProbingJwxt(Instant),
        ProbingElectricity(Instant),
        WaitingManualServices,
    }

    let mut phase = Phase::WaitingPortalLogin { stable_hits: 0 };
    let mut closed_by_user = false;

    while started_at.elapsed() < LOGIN_TIMEOUT {
        if !is_window_alive(app, label) {
            closed_by_user = true;
            break;
        }

        let current_url = window.url().ok().map(|u| u.to_string()).unwrap_or_default();

        // 1. 按目标域名持续轮询教务 Cookie（不绑定 current_url），通过指纹去重后用真实课表接口验真
        if !only_electricity && captured.jwxt_cookies.is_none() {
            let jwxt_now = collect_merged_cookies(&window, JWXT_COOKIE_URLS).await;
            let has_eas_cookie = jwxt_now
                .iter()
                .any(|c| c.domain.to_ascii_lowercase().contains("eas.wzbc.edu.cn"));
            if has_eas_cookie {
                let fp = cookie_fingerprint(&jwxt_now);
                if fp != last_probed_jwxt_fp {
                    last_probed_jwxt_fp = fp;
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

        // 2. 按目标域名持续轮询电费 Cookie（不绑定 current_url），通过指纹去重后用真实用电接口验真
        if captured.electricity_cookies.is_none() {
            let elec_now = collect_merged_cookies(&window, ELECTRICITY_COOKIE_URLS).await;
            if find_cookie_value(&elec_now, "PHPSESSID").is_some() {
                let fp = cookie_fingerprint(&elec_now);
                if fp != last_probed_elec_fp {
                    last_probed_elec_fp = fp;
                    match electricity_service::probe_electricity_cookies(state, &elec_now).await {
                        Ok(ElectricityProbeStatus::Authenticated) => {
                            captured.electricity_cookies = Some(elec_now);
                        }
                        Err(_) => {
                            elec_network_unreachable = true;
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
            let _ = window.close();
            return Ok(PortalWebViewOutcome::Verified(captured));
        }

        // 状态机推进（绝不打断 CAS 登录页；不使用旧业务页 URL）
        match phase {
            Phase::WaitingPortalLogin { mut stable_hits } => {
                if is_portal_authenticated_url(&current_url) {
                    stable_hits = stable_hits.saturating_add(1);
                    if stable_hits >= PORTAL_STABLE_TICKS_REQUIRED {
                        if only_electricity {
                            let _ = window.set_title("SuperWZBC · 门户已登录，正在通过 SSO 授权电费会话...");
                            if let Ok(u) = Url::parse(ELECTRICITY_SSO_URL) {
                                let _ = window.navigate(u);
                            }
                            phase = Phase::ProbingElectricity(Instant::now());
                        } else if captured.jwxt_cookies.is_some() {
                            let _ = window.set_title("SuperWZBC · 教务会话已验证，正在通过 SSO 授权电费会话...");
                            if let Ok(u) = Url::parse(ELECTRICITY_SSO_URL) {
                                let _ = window.navigate(u);
                            }
                            phase = Phase::ProbingElectricity(Instant::now());
                        } else {
                            let _ = window.set_title("SuperWZBC · 门户已登录，正在通过 SSO 建立教务会话...");
                            if let Ok(u) = Url::parse(JWXT_SSO_URL) {
                                let _ = window.navigate(u);
                            }
                            phase = Phase::ProbingJwxt(Instant::now());
                        }
                    } else {
                        phase = Phase::WaitingPortalLogin { stable_hits };
                    }
                } else {
                    phase = Phase::WaitingPortalLogin { stable_hits: 0 };
                }
            }
            Phase::ProbingJwxt(since) => {
                if is_cas_or_login_bounce_url(&current_url) {
                    // 未登录被 302 回 CAS：立即退回等待态，绝不抢夺登录页
                    let _ = window.set_title(initial_title);
                    phase = Phase::WaitingPortalLogin { stable_hits: 0 };
                } else if captured.jwxt_cookies.is_some() {
                    let _ = window.set_title("SuperWZBC · 教务会话已验证，正在通过 SSO 授权电费会话...");
                    if let Ok(u) = Url::parse(ELECTRICITY_SSO_URL) {
                        let _ = window.navigate(u);
                    }
                    phase = Phase::ProbingElectricity(Instant::now());
                } else if is_jwxt_local_login_url(&current_url)
                    || since.elapsed() > JWXT_SSO_TIMEOUT
                {
                    // SSO 异常或被正方踢到本地登录页：回到门户磁贴中心引导用户手动点击，绝不循环跳旧 URL
                    let _ = window.set_title(
                        "SuperWZBC · 教务自动授权异常，请在门户点击「教务系统」磁贴继续",
                    );
                    if let Ok(u) = Url::parse(PORTAL_FALLBACK_URL) {
                        let _ = window.navigate(u);
                    }
                    phase = Phase::WaitingManualServices;
                }
            }
            Phase::ProbingElectricity(since) => {
                if is_cas_or_login_bounce_url(&current_url) && captured.jwxt_cookies.is_none() {
                    let _ = window.set_title(initial_title);
                    phase = Phase::WaitingPortalLogin { stable_hits: 0 };
                } else if elec_network_unreachable || since.elapsed() > ELECTRICITY_SSO_TIMEOUT {
                    if !only_electricity && captured.jwxt_cookies.is_some() {
                        // 全量登录下教务已验真、电费受校外/网络限制失败：自动关窗保留教务，不让用户干等
                        let _ = window.close();
                        return Ok(PortalWebViewOutcome::Verified(captured));
                    }
                    let _ = window.set_title(
                        "SuperWZBC · 电费自动授权未完成，请在门户点击「电费查询」磁贴（或直接关窗取消）",
                    );
                    if let Ok(u) = Url::parse(PORTAL_FALLBACK_URL) {
                        let _ = window.navigate(u);
                    }
                    phase = Phase::WaitingManualServices;
                }
            }
            Phase::WaitingManualServices => {
                // 此阶段不再自动导航，完全由用户在门户点击磁贴（新窗口已在当前窗内拦截）或手动关窗
            }
        }

        tokio::time::sleep(POLL_INTERVAL).await;
    }

    if is_window_alive(app, label) {
        let _ = window.close();
    }

    if captured.jwxt_cookies.is_some() || captured.electricity_cookies.is_some() {
        return Ok(PortalWebViewOutcome::Verified(captured));
    }

    if closed_by_user {
        Ok(PortalWebViewOutcome::Cancelled)
    } else {
        Ok(PortalWebViewOutcome::Timeout)
    }
}

/// 桌面端学习通 WebView 授权登录（独立 profile + 目标域名轮询 + 真实聚合接口验真）。
#[cfg(desktop)]
pub async fn run_chaoxing_webview_login(
    app: &AppHandle,
    state: &AppState,
    clear_browsing_data: bool,
) -> Result<ChaoxingWebViewOutcome, String> {
    let label = "auth-chaoxing";
    let profile_dir = state.base_dir.join("auth_profiles").join("chaoxing");
    let window = open_auth_window(
        app,
        label,
        "SuperWZBC · 学习通授权登录（推荐使用 App 扫码）",
        CHAOXING_LOGIN_URL,
        profile_dir,
        980.0,
        720.0,
    )?;
    if clear_browsing_data {
        let _ = window.clear_all_browsing_data();
        if let Ok(u) = Url::parse(CHAOXING_LOGIN_URL) {
            let _ = window.navigate(u);
        }
    }

    let started_at = Instant::now();
    let mut last_probed_fp = String::new();

    while started_at.elapsed() < LOGIN_TIMEOUT {
        if !is_window_alive(app, label) {
            return Ok(ChaoxingWebViewOutcome::Cancelled);
        }

        let cookies = collect_merged_cookies(&window, CHAOXING_COOKIE_URLS).await;
        let has_uid = find_cookie_value(&cookies, "_uid").is_some()
            || find_cookie_value(&cookies, "UID").is_some();
        if has_uid {
            let fp = cookie_fingerprint(&cookies);
            if fp != last_probed_fp {
                last_probed_fp = fp;
                if let Ok(ChaoxingProbeStatus::Authenticated) =
                    tasks_service::probe_chaoxing_cookies(state, &cookies).await
                {
                    let _ = window.close();
                    return Ok(ChaoxingWebViewOutcome::Verified(cookies));
                }
            }
        }

        tokio::time::sleep(POLL_INTERVAL).await;
    }

    if is_window_alive(app, label) {
        let _ = window.close();
    }
    Ok(ChaoxingWebViewOutcome::Timeout)
}
