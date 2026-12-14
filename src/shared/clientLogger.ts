export type ClientLogLevel = "INFO" | "WARN" | "ERROR";

export interface ClientLogEntry {
  timestamp: string;
  level: ClientLogLevel;
  scope: string;
  message: string;
}

const MAX_CLIENT_LOGS = 120;
const MAX_MESSAGE_CHARS = 360;

const COOKIE_HEADER_RE =
  /\b(set-cookie|cookie)(\s*[:=]\s*)([^\s;]+(?:\s*;\s*(?:[^\s;=]+=[^\s;]*|HttpOnly|Secure))*)/gi;
const SENSITIVE_KV_RE =
  /\b(cookie|set-cookie|authorization|phpsessid|jsessionid|castgc|route|token|access_token|refresh_token|jwt|password|passwd|pwd|secret|ticket|vc3|uf|_d)\b(\s*[:=]\s*)([^\s;,&"']+)/gi;
const BEARER_RE = /\bBearer\s+[A-Za-z0-9\-._~+/]+=*/gi;
const JWT_RE = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g;
const STUDENT_ID_KV_RE =
  /(学号|xh|studentId|student_id|username|account)(\s*[:=：]\s*)([A-Za-z0-9_-]{5,24})/gi;
const URL_QUERY_RE = /(https?:\/\/[^\s?#]+)\?[^\s"']+/g;

const buffer: ClientLogEntry[] = [];
let globalHandlersInstalled = false;

export function sanitizeClientLogText(raw: string): string {
  const singleLine = raw.replace(/[\r\n]+/g, " ").trim();
  const redacted = singleLine
    .replace(URL_QUERY_RE, "$1?[REDACTED_QUERY]")
    .replace(COOKIE_HEADER_RE, "$1$2[REDACTED]")
    .replace(BEARER_RE, "Bearer [REDACTED]")
    .replace(JWT_RE, "[REDACTED_JWT]")
    .replace(SENSITIVE_KV_RE, "$1$2[REDACTED]")
    .replace(STUDENT_ID_KV_RE, "$1$2[REDACTED]");
  return redacted.length > MAX_MESSAGE_CHARS
    ? `${redacted.slice(0, MAX_MESSAGE_CHARS)}…`
    : redacted;
}

export function recordClientLog(
  level: ClientLogLevel,
  scope: string,
  message: string
): void {
  const cleanScope = scope.replace(/[^A-Za-z0-9_.-]/g, "").slice(0, 32) || "app";
  const cleanMessage = sanitizeClientLogText(message);
  if (!cleanMessage) return;

  buffer.push({
    timestamp: new Date().toISOString(),
    level,
    scope: cleanScope,
    message: cleanMessage,
  });
  if (buffer.length > MAX_CLIENT_LOGS) {
    buffer.splice(0, buffer.length - MAX_CLIENT_LOGS);
  }
}

export function getClientLogs(): ClientLogEntry[] {
  return buffer.map((entry) => ({ ...entry }));
}

export function clearClientLogs(): void {
  buffer.length = 0;
}

export function installGlobalErrorLogger(): void {
  if (globalHandlersInstalled || typeof window === "undefined") {
    return;
  }
  globalHandlersInstalled = true;

  window.addEventListener("error", (event) => {
    const detail =
      event.error instanceof Error
        ? event.error.message
        : event.message || "未知脚本异常";
    recordClientLog("ERROR", "window.error", detail);
  });

  window.addEventListener("unhandledrejection", (event) => {
    const reason = event.reason;
    const detail =
      reason instanceof Error
        ? reason.message
        : typeof reason === "string"
          ? reason
          : "未处理的异步拒绝";
    recordClientLog("ERROR", "window.rejection", detail);
  });
}
