use crate::shared::time::now_iso_shanghai;
use regex::Regex;
use std::collections::VecDeque;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};

const MAX_MEMORY_ENTRIES: usize = 500;
const MAX_LOG_FILE_BYTES: u64 = 512 * 1024;
const MAX_LINE_CHARS: usize = 420;
const CURRENT_LOG_FILE: &str = "superwzbc.log";
const PREVIOUS_LOG_FILE: &str = "superwzbc.prev.log";

struct LoggerInner {
    logs_dir: Option<PathBuf>,
    recent: VecDeque<String>,
}

struct AppLogger {
    inner: Mutex<LoggerInner>,
}

static APP_LOGGER: OnceLock<AppLogger> = OnceLock::new();

fn logger() -> &'static AppLogger {
    APP_LOGGER.get_or_init(|| AppLogger {
        inner: Mutex::new(LoggerInner {
            logs_dir: None,
            recent: VecDeque::with_capacity(MAX_MEMORY_ENTRIES),
        }),
    })
}

/// 初始化应用文件日志目录（`<app_data_dir>/logs`），可安全重复调用。
pub fn init_app_logger(base_dir: &Path) {
    let logs_dir = base_dir.join("logs");
    let _ = fs::create_dir_all(&logs_dir);
    let mut guard = logger().inner.lock().unwrap_or_else(|e| e.into_inner());
    guard.logs_dir = Some(logs_dir);
}

pub fn log_info(module: &str, message: impl AsRef<str>) {
    write_entry("INFO", module, message.as_ref());
}

pub fn log_warn(module: &str, message: impl AsRef<str>) {
    write_entry("WARN", module, message.as_ref());
}

pub fn log_error(module: &str, message: impl AsRef<str>) {
    write_entry("ERROR", module, message.as_ref());
}

fn write_entry(level: &str, module: &str, raw_message: &str) {
    let clean_module: String = module
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-' || *c == '.')
        .take(32)
        .collect();
    let module_label = if clean_module.is_empty() {
        "app"
    } else {
        clean_module.as_str()
    };

    let sanitized = sanitize_log_text(raw_message);
    let clipped = clip_chars(&sanitized, MAX_LINE_CHARS);
    let line = format!("[{}] [{}] [{}] {}", now_iso_shanghai(), level, module_label, clipped);

    let mut guard = logger().inner.lock().unwrap_or_else(|e| e.into_inner());
    if guard.recent.len() >= MAX_MEMORY_ENTRIES {
        guard.recent.pop_front();
    }
    guard.recent.push_back(line.clone());

    if let Some(ref logs_dir) = guard.logs_dir {
        let _ = append_line_to_disk(logs_dir, &line);
    }
}

fn append_line_to_disk(logs_dir: &Path, line: &str) -> Result<(), String> {
    fs::create_dir_all(logs_dir).map_err(|e| format!("创建日志目录失败：{}", e))?;
    let current = logs_dir.join(CURRENT_LOG_FILE);
    let previous = logs_dir.join(PREVIOUS_LOG_FILE);

    if let Ok(meta) = fs::metadata(&current) {
        if meta.len() >= MAX_LOG_FILE_BYTES {
            let _ = fs::remove_file(&previous);
            let _ = fs::rename(&current, &previous);
        }
    }

    let mut file = OpenOptions::new()
        .create(true)
        .append(true)
        .open(&current)
        .map_err(|e| format!("打开日志文件失败：{}", e))?;
    writeln!(file, "{}", line).map_err(|e| format!("写入日志失败：{}", e))?;
    Ok(())
}

/// 读取后端脱敏日志行（优先从 `<base_dir>/logs` 合并历史与当前滚动文件；若无落盘文件则回退内存缓冲）。
pub fn read_backend_logs(base_dir: &Path) -> Vec<String> {
    let logs_dir = base_dir.join("logs");
    let mut lines = Vec::new();

    for filename in [PREVIOUS_LOG_FILE, CURRENT_LOG_FILE] {
        let path = logs_dir.join(filename);
        if let Ok(content) = fs::read_to_string(&path) {
            for line in content.lines() {
                let trimmed = line.trim();
                if !trimmed.is_empty() {
                    lines.push(sanitize_log_text(trimmed));
                }
            }
        }
    }

    if lines.is_empty() {
        let guard = logger().inner.lock().unwrap_or_else(|e| e.into_inner());
        lines.extend(guard.recent.iter().map(|line| sanitize_log_text(line)));
    }

    lines
}

/// 清空指定目录的本地日志文件与当前进程内存日志缓冲，返回删除的文件数。
pub fn clear_logs(base_dir: &Path) -> Result<usize, String> {
    let mut guard = logger().inner.lock().unwrap_or_else(|e| e.into_inner());
    guard.recent.clear();

    let logs_dir = base_dir.join("logs");
    let mut removed = 0usize;
    if logs_dir.exists() {
        let entries = fs::read_dir(&logs_dir).map_err(|e| format!("读取日志目录失败：{}", e))?;
        for entry in entries.flatten() {
            let path = entry.path();
            if path.is_file() {
                fs::remove_file(&path)
                    .map_err(|e| format!("删除日志文件 {} 失败：{}", path.display(), e))?;
                removed += 1;
            }
        }
    }
    Ok(removed)
}

/// 剥离 URL 的 query 参数与认证凭据，仅保留 `scheme://host[:port]/path`，专用于日志记录。
pub fn sanitize_url_for_log(raw: &str) -> String {
    match url::Url::parse(raw) {
        Ok(parsed) => {
            let host = parsed.host_str().unwrap_or("unknown");
            let port_part = parsed
                .port()
                .map(|p| format!(":{}", p))
                .unwrap_or_default();
            format!("{}://{}{}{}", parsed.scheme(), host, port_part, parsed.path())
        }
        Err(_) => sanitize_log_text(raw),
    }
}

/// 强制脱敏日志文本：消除换行注入，并掩码 Cookie、会话凭证、Token、密码与个人学号等敏感信息。
pub fn sanitize_log_text(raw: &str) -> String {
    static COOKIE_HEADER_RE: OnceLock<Regex> = OnceLock::new();
    static SENSITIVE_KV_RE: OnceLock<Regex> = OnceLock::new();
    static BEARER_RE: OnceLock<Regex> = OnceLock::new();
    static JWT_RE: OnceLock<Regex> = OnceLock::new();
    static STUDENT_ID_KV_RE: OnceLock<Regex> = OnceLock::new();
    static URL_QUERY_RE: OnceLock<Regex> = OnceLock::new();

    let single_line = raw
        .replace('\r', " ")
        .replace('\n', " ")
        .trim()
        .to_string();

    let cookie_header = COOKIE_HEADER_RE.get_or_init(|| {
        Regex::new(
            r#"(?i)\b(set-cookie|cookie)(\s*[:=]\s*)([^\s;]+(?:\s*;\s*(?:[^\s;=]+=[^\s;]*|HttpOnly|Secure))*)"#,
        )
        .expect("valid cookie header regex")
    });
    let sensitive_kv = SENSITIVE_KV_RE.get_or_init(|| {
        Regex::new(
            r#"(?i)\b(cookie|set-cookie|authorization|phpsessid|jsessionid|castgc|route|token|access_token|refresh_token|jwt|password|passwd|pwd|secret|ticket|vc3|uf|_d)\b(\s*[:=]\s*)([^\s;,&"']+)"#,
        )
        .expect("valid sensitive kv regex")
    });
    let bearer = BEARER_RE.get_or_init(|| {
        Regex::new(r#"(?i)\bBearer\s+[A-Za-z0-9\-._~+/]+=*"#).expect("valid bearer regex")
    });
    let jwt = JWT_RE.get_or_init(|| {
        Regex::new(r#"\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b"#)
            .expect("valid jwt regex")
    });
    let student_id_kv = STUDENT_ID_KV_RE.get_or_init(|| {
        Regex::new(r#"(?i)(学号|xh|studentId|student_id|username|account)(\s*[:=：]\s*)([A-Za-z0-9_-]{5,24})"#)
            .expect("valid student id regex")
    });
    let url_query = URL_QUERY_RE.get_or_init(|| {
        Regex::new(r#"(https?://[^\s?#]+)\?[^\s"']+"#).expect("valid url query regex")
    });

    let step1 = url_query.replace_all(&single_line, "$1?[REDACTED_QUERY]");
    let step2 = cookie_header.replace_all(&step1, "$1$2[REDACTED]");
    let step3 = bearer.replace_all(&step2, "Bearer [REDACTED]");
    let step4 = jwt.replace_all(&step3, "[REDACTED_JWT]");
    let step5 = sensitive_kv.replace_all(&step4, "$1$2[REDACTED]");
    let step6 = student_id_kv.replace_all(&step5, "$1$2[REDACTED]");
    step6.into_owned()
}

fn clip_chars(text: &str, max_chars: usize) -> String {
    let mut chars = text.chars();
    let collected: String = chars.by_ref().take(max_chars).collect();
    if chars.next().is_some() {
        format!("{}…", collected)
    } else {
        collected
    }
}
