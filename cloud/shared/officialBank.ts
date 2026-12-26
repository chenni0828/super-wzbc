const SINGLE_ALIASES = new Set(["single", "single_choice"]);
const MULTI_ALIASES = new Set(["multi", "multiple", "multiple_choice"]);
const JUDGE_ALIASES = new Set(["judge", "true_false"]);
const BLANK_ALIASES = new Set(["blank", "fill_blank"]);
const OPEN_ALIASES = new Set(["open", "open_ended", "short_answer"]);

/** 将等价题型别名归一化为稳定短名，与既有线上官方题库及 AI 提示词输出保持完全兼容。 */
export function canonicalOfficialType(raw: unknown): string {
  const normalized = String(raw ?? "single").trim().toLowerCase();
  if (!normalized || SINGLE_ALIASES.has(normalized)) return "single";
  if (MULTI_ALIASES.has(normalized)) return "multi";
  if (JUDGE_ALIASES.has(normalized)) return "judge";
  if (BLANK_ALIASES.has(normalized)) return "blank";
  if (OPEN_ALIASES.has(normalized)) return "open";
  return normalized;
}

/** 校验可选外部静态镜像直链：仅允许公网 HTTPS，拒绝本地与私网地址，客户端下载后仍强制校验 SHA-256。 */
export function validateSafeExternalBankUrl(raw: string | null | undefined): string | null {
  if (raw == null) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.length > 500) return "外部下载链接不能超过 500 字符";
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return "外部下载链接格式无效";
  }
  if (parsed.protocol !== "https:") {
    return "外部下载链接必须使用 HTTPS 协议";
  }
  if (parsed.username || parsed.password) {
    return "外部下载链接不能包含账号或密码信息";
  }
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (
    !host ||
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host === "::1" ||
    host.startsWith("fe80:") ||
    (host.includes(":") && (host.startsWith("fc") || host.startsWith("fd"))) ||
    /^127\./.test(host) ||
    /^10\./.test(host) ||
    /^192\.168\./.test(host) ||
    /^169\.254\./.test(host) ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(host) ||
    /^0\./.test(host)
  ) {
    return "外部下载链接不能指向本机或内网地址";
  }
  return null;
}

export function checkOfficialBank(text: string): {
  count: number;
  error: string | null;
  importText?: string;
  missingSourceIdCount: number;
} {
  let rows: unknown[];
  try {
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = text.split(/\r?\n/).filter(line => line.trim()).map(line => JSON.parse(line));
    }
    rows = Array.isArray(parsed) ? parsed : parsed?.questions ?? [parsed];
  } catch {
    return { count: 0, error: "请检查 JSON 或每行一道题的格式", missingSourceIdCount: 0 };
  }
  if (!Array.isArray(rows) || !rows.length) {
    return { count: 0, error: "题库不能为空", missingSourceIdCount: 0 };
  }
  const occurrences = new Map<string, number>();
  let missingSourceIdCount = 0;
  for (const [index, raw] of rows.entries()) {
    const fail = (reason: string) => ({
      count: rows.length,
      error: `第 ${index + 1} 题${reason}`,
      missingSourceIdCount,
    });
    const row = raw as Record<string, unknown> | null;
    const stem = row?.q ?? row?.stem;
    if (!row || typeof stem !== "string" || !stem.trim()) return fail("缺少题干");
    const type = canonicalOfficialType(row.t ?? row.questionType ?? "single");
    // 指纹与实际导入都使用同一题型，避免两端对大小写和首尾空格的处理不同。
    row.t = type;
    const source = String(row.sourceId ?? "").trim();
    if (!source) missingSourceIdCount += 1;
    const key = type + ":" + (source ? "id:" + source : "stem:" + stem.replace(/\s/g, "").toLowerCase());
    // 保留原题标识，同一标识的后续题目按出现顺序独立更新。
    const occurrence = (occurrences.get(key) ?? 0) + 1;
    occurrences.set(key, occurrence);
    row.officialKey = occurrence === 1 ? key : `repeat:${occurrence}:${key}`;
    const answer = row.a ?? row.answer;
    if (answer == null || !String(answer).trim()) return fail("缺少答案");
    if (type === "judge") {
      const value = typeof answer === "object" ? (answer as { value?: unknown }).value : answer;
      const token = String(value ?? "").normalize("NFKC").trim().toLowerCase()
        .replace(/^[\s()[\]【】.。]+|[\s()[\]【】.。]+$/g, "");
      if (/^(true|t|1|yes|y|right|correct|对|正确|是|√|✓|✔)$/.test(token)) row.a = true;
      else if (/^(false|f|0|no|n|wrong|incorrect|错|错误|否|×|✕|✖|x)$/.test(token)) row.a = false;
      else return fail("判断题答案无法识别");
    } else if (type === "single" || type === "multi") {
      const options = row.o ?? row.options;
      if (!Array.isArray(options) || options.length < 2) return fail("选项不足");
      if (options.some(o => {
        const text = typeof o === "string" ? o : o?.text;
        return typeof text !== "string" || !text.trim();
      })) return fail("选项内容不能为空");
      const keys = options.map((o, i) => String(o?.key ?? String.fromCharCode(65 + i)).trim().toUpperCase());
      if (keys.some(key => !key) || new Set(keys).size !== keys.length) return fail("选项编号为空或重复");
      const value = typeof answer === "object" && !Array.isArray(answer)
        ? (answer as {choice?: string}).choice ?? (answer as {choices?: string[]}).choices : answer;
      const choices = Array.isArray(value)
        ? value.map(c => String(c).trim().toUpperCase())
        : String(value ?? "").toUpperCase().replace(/[,，\s]/g, "").split("");
      if (!choices.length || (type === "single" && choices.length !== 1) ||
          choices.some(c => !keys.includes(c))) return fail("答案与选项不符");
      row.o = options.map((o, i) => ({ key: keys[i], text: typeof o === "string" ? o : o.text }));
      row.a = type === "single"
        ? { kind: "single", choice: choices[0] }
        : { kind: "multiple", choices: [...new Set(choices)].sort() };
    }
  }
  return { count: rows.length, error: null, importText: JSON.stringify(rows), missingSourceIdCount };
}
