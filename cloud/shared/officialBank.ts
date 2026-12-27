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

export interface OfficialBankMetaSnapshot {
  title: string;
  summary: string;
  externalUrl: string | null;
}

export interface NormalizedOfficialQuestion {
  officialKey: string;
  sourceId: string;
  type: string;
  chapter: string;
  section: string;
  stem: string;
  options: Array<{ key: string; text: string }>;
  answer: unknown;
  explanation: string;
}

export interface OfficialBankMetaChange {
  field: "title" | "summary" | "externalUrl";
  label: string;
  before: string;
  after: string;
}

export interface OfficialBankQuestionBrief {
  officialKey: string;
  type: string;
  stemPreview: string;
  chapter: string;
}

export interface OfficialBankQuestionFieldDiff {
  field:
    | "type"
    | "stem"
    | "options"
    | "answer"
    | "explanation"
    | "chapter"
    | "section"
    | "sourceId";
  label: string;
  before: string;
  after: string;
}

export interface OfficialBankQuestionModified {
  officialKey: string;
  type: string;
  stemPreview: string;
  chapter: string;
  changedFields: OfficialBankQuestionFieldDiff[];
}

export interface OfficialBankQuestionMoved {
  officialKey: string;
  type: string;
  stemPreview: string;
  fromIndex: number;
  toIndex: number;
}

export interface OfficialBankDiffReport {
  hasAnyChange: boolean;
  contentChanged: boolean;
  orderChanged: boolean;
  metadataChanges: OfficialBankMetaChange[];
  summary: {
    beforeCount: number;
    afterCount: number;
    addedCount: number;
    removedCount: number;
    modifiedCount: number;
    movedCount: number;
    unchangedCount: number;
    missingSourceIdCount: number;
  };
  added: OfficialBankQuestionBrief[];
  removed: OfficialBankQuestionBrief[];
  modified: OfficialBankQuestionModified[];
  moved: OfficialBankQuestionMoved[];
  truncated: {
    added: number;
    removed: number;
    modified: number;
    moved: number;
  };
}

const MAX_DIFF_PREVIEW_ITEMS = 80;

function normalizeText(value: unknown): string {
  if (typeof value !== "string") return "";
  return value.replace(/\r\n?/g, "\n").trim();
}

function previewText(value: string, maxLen = 72): string {
  const oneLine = value.replace(/\s+/g, " ").trim();
  if (!oneLine) return "（空）";
  return oneLine.length > maxLen ? `${oneLine.slice(0, maxLen)}…` : oneLine;
}

function normalizeAnswerForDiff(type: string, rawAnswer: unknown): unknown {
  if (type === "judge") {
    return Boolean(rawAnswer);
  }
  if (type === "single") {
    if (rawAnswer && typeof rawAnswer === "object" && !Array.isArray(rawAnswer)) {
      const choice = String((rawAnswer as { choice?: unknown }).choice ?? "")
        .trim()
        .toUpperCase();
      return { kind: "single", choice };
    }
    return { kind: "single", choice: String(rawAnswer ?? "").trim().toUpperCase() };
  }
  if (type === "multi") {
    const rawChoices =
      rawAnswer && typeof rawAnswer === "object" && !Array.isArray(rawAnswer)
        ? (rawAnswer as { choices?: unknown }).choices
        : rawAnswer;
    const list = Array.isArray(rawChoices)
      ? rawChoices.map((c) => String(c).trim().toUpperCase()).filter(Boolean)
      : String(rawChoices ?? "")
          .toUpperCase()
          .replace(/[,，\s]/g, "")
          .split("")
          .filter(Boolean);
    return { kind: "multiple", choices: [...new Set(list)].sort() };
  }
  if (type === "blank") {
    const rawVal =
      rawAnswer && typeof rawAnswer === "object" && !Array.isArray(rawAnswer)
        ? (rawAnswer as { blanks?: unknown; value?: unknown }).blanks ??
          (rawAnswer as { value?: unknown }).value ??
          rawAnswer
        : rawAnswer;
    if (Array.isArray(rawVal)) {
      return rawVal.map((item) => normalizeText(String(item ?? "")));
    }
    return normalizeText(String(rawVal ?? ""));
  }
  if (rawAnswer && typeof rawAnswer === "object") {
    return JSON.parse(JSON.stringify(rawAnswer));
  }
  return normalizeText(String(rawAnswer ?? ""));
}

function formatOptionsForDisplay(options: ReadonlyArray<{ key: string; text: string }>): string {
  if (!options.length) return "（无）";
  return options.map((opt) => `${opt.key}. ${previewText(opt.text, 40)}`).join(" / ");
}

function formatAnswerForDisplay(type: string, answer: unknown): string {
  if (type === "judge") return answer ? "正确" : "错误";
  if (type === "single" && answer && typeof answer === "object") {
    return String((answer as { choice?: unknown }).choice ?? "（空）");
  }
  if (type === "multi" && answer && typeof answer === "object") {
    const choices = (answer as { choices?: unknown[] }).choices;
    return Array.isArray(choices) ? choices.join("") : "（空）";
  }
  if (Array.isArray(answer)) {
    return previewText(answer.map((item) => String(item ?? "")).join("；"), 96);
  }
  if (typeof answer === "string") return previewText(answer, 96);
  return previewText(JSON.stringify(answer), 96);
}

export function parseNormalizedOfficialQuestions(text: string): {
  questions: NormalizedOfficialQuestion[];
  missingSourceIdCount: number;
  error: string | null;
} {
  const checked = checkOfficialBank(text);
  if (checked.error || !checked.importText) {
    return {
      questions: [],
      missingSourceIdCount: checked.missingSourceIdCount,
      error: checked.error ?? "题库解析失败",
    };
  }
  const rows = JSON.parse(checked.importText) as Array<Record<string, unknown>>;
  const questions: NormalizedOfficialQuestion[] = rows.map((row) => {
    const type = canonicalOfficialType(row.t ?? row.questionType ?? "single");
    const rawOptions = Array.isArray(row.o) ? row.o : [];
    const options = rawOptions.map((opt, idx) => {
      if (typeof opt === "string") {
        return { key: String.fromCharCode(65 + idx), text: normalizeText(opt) };
      }
      const obj = opt as { key?: unknown; text?: unknown };
      return {
        key: String(obj.key ?? String.fromCharCode(65 + idx)).trim().toUpperCase(),
        text: normalizeText(obj.text),
      };
    });
    return {
      officialKey: String(row.officialKey ?? ""),
      sourceId: normalizeText(row.sourceId),
      type,
      chapter: normalizeText(row.c ?? row.chapter),
      section: normalizeText(row.s ?? row.section),
      stem: normalizeText(row.q ?? row.stem),
      options,
      answer: normalizeAnswerForDiff(type, row.a ?? row.answer),
      explanation: normalizeText(row.e ?? row.explanation),
    };
  });
  return {
    questions,
    missingSourceIdCount: checked.missingSourceIdCount,
    error: null,
  };
}

function compareQuestionFields(
  prev: NormalizedOfficialQuestion,
  next: NormalizedOfficialQuestion
): OfficialBankQuestionFieldDiff[] {
  const diffs: OfficialBankQuestionFieldDiff[] = [];
  if (prev.type !== next.type) {
    diffs.push({ field: "type", label: "题型", before: prev.type, after: next.type });
  }
  if (prev.stem !== next.stem) {
    diffs.push({
      field: "stem",
      label: "题干",
      before: previewText(prev.stem, 96),
      after: previewText(next.stem, 96),
    });
  }
  if (JSON.stringify(prev.options) !== JSON.stringify(next.options)) {
    diffs.push({
      field: "options",
      label: "选项",
      before: formatOptionsForDisplay(prev.options),
      after: formatOptionsForDisplay(next.options),
    });
  }
  if (JSON.stringify(prev.answer) !== JSON.stringify(next.answer)) {
    diffs.push({
      field: "answer",
      label: "答案",
      before: formatAnswerForDisplay(prev.type, prev.answer),
      after: formatAnswerForDisplay(next.type, next.answer),
    });
  }
  if (prev.explanation !== next.explanation) {
    diffs.push({
      field: "explanation",
      label: "解析",
      before: previewText(prev.explanation, 96),
      after: previewText(next.explanation, 96),
    });
  }
  if (prev.chapter !== next.chapter) {
    diffs.push({
      field: "chapter",
      label: "章节",
      before: prev.chapter || "（空）",
      after: next.chapter || "（空）",
    });
  }
  if (prev.section !== next.section) {
    diffs.push({
      field: "section",
      label: "小节",
      before: prev.section || "（空）",
      after: next.section || "（空）",
    });
  }
  if (prev.sourceId !== next.sourceId) {
    diffs.push({
      field: "sourceId",
      label: "来源编号",
      before: prev.sourceId || "（空）",
      after: next.sourceId || "（空）",
    });
  }
  return diffs;
}

export function diffOfficialBanks(params: {
  prevMeta: OfficialBankMetaSnapshot;
  nextMeta: OfficialBankMetaSnapshot;
  prevQuestions: readonly NormalizedOfficialQuestion[];
  nextQuestions: readonly NormalizedOfficialQuestion[] | null;
  nextMissingSourceIdCount?: number;
}): OfficialBankDiffReport {
  const metadataChanges: OfficialBankMetaChange[] = [];
  const prevTitle = params.prevMeta.title.trim();
  const nextTitle = params.nextMeta.title.trim();
  if (prevTitle !== nextTitle) {
    metadataChanges.push({
      field: "title",
      label: "题库名称",
      before: prevTitle || "（空）",
      after: nextTitle || "（空）",
    });
  }
  const prevSummary = params.prevMeta.summary.trim();
  const nextSummary = params.nextMeta.summary.trim();
  if (prevSummary !== nextSummary) {
    metadataChanges.push({
      field: "summary",
      label: "一句话简介",
      before: prevSummary || "（空）",
      after: nextSummary || "（空）",
    });
  }
  const prevExternal = (params.prevMeta.externalUrl ?? "").trim();
  const nextExternal = (params.nextMeta.externalUrl ?? "").trim();
  if (prevExternal !== nextExternal) {
    metadataChanges.push({
      field: "externalUrl",
      label: "外部加速直链",
      before: prevExternal || "（未配置）",
      after: nextExternal || "（未配置）",
    });
  }

  // 编辑时未填写新题目内容（留空沿用原文件）
  if (params.nextQuestions === null) {
    return {
      hasAnyChange: metadataChanges.length > 0,
      contentChanged: false,
      orderChanged: false,
      metadataChanges,
      summary: {
        beforeCount: params.prevQuestions.length,
        afterCount: params.prevQuestions.length,
        addedCount: 0,
        removedCount: 0,
        modifiedCount: 0,
        movedCount: 0,
        unchangedCount: params.prevQuestions.length,
        missingSourceIdCount: 0,
      },
      added: [],
      removed: [],
      modified: [],
      moved: [],
      truncated: { added: 0, removed: 0, modified: 0, moved: 0 },
    };
  }

  const prevMap = new Map<string, { item: NormalizedOfficialQuestion; index: number }>();
  params.prevQuestions.forEach((item, index) => {
    prevMap.set(item.officialKey, { item, index });
  });
  const nextMap = new Map<string, { item: NormalizedOfficialQuestion; index: number }>();
  params.nextQuestions.forEach((item, index) => {
    nextMap.set(item.officialKey, { item, index });
  });

  const addedAll: OfficialBankQuestionBrief[] = [];
  const removedAll: OfficialBankQuestionBrief[] = [];
  const modifiedAll: OfficialBankQuestionModified[] = [];
  let unchangedCount = 0;

  for (const nextItem of params.nextQuestions) {
    const prevEntry = prevMap.get(nextItem.officialKey);
    if (!prevEntry) {
      addedAll.push({
        officialKey: nextItem.officialKey,
        type: nextItem.type,
        stemPreview: previewText(nextItem.stem),
        chapter: nextItem.chapter,
      });
      continue;
    }
    const changedFields = compareQuestionFields(prevEntry.item, nextItem);
    if (changedFields.length > 0) {
      modifiedAll.push({
        officialKey: nextItem.officialKey,
        type: nextItem.type,
        stemPreview: previewText(nextItem.stem),
        chapter: nextItem.chapter,
        changedFields,
      });
    } else {
      unchangedCount += 1;
    }
  }

  for (const prevItem of params.prevQuestions) {
    if (!nextMap.has(prevItem.officialKey)) {
      removedAll.push({
        officialKey: prevItem.officialKey,
        type: prevItem.type,
        stemPreview: previewText(prevItem.stem),
        chapter: prevItem.chapter,
      });
    }
  }

  // 仅当共有题目的相对排列顺序发生变化时才视为顺序调整，避免顶部插入新题导致全表误报移动。
  const prevCommonKeys = params.prevQuestions
    .map((q) => q.officialKey)
    .filter((key) => nextMap.has(key));
  const nextCommonKeys = params.nextQuestions
    .map((q) => q.officialKey)
    .filter((key) => prevMap.has(key));
  const orderChanged =
    prevCommonKeys.length === nextCommonKeys.length &&
    prevCommonKeys.some((key, idx) => key !== nextCommonKeys[idx]);

  const movedAll: OfficialBankQuestionMoved[] = [];
  if (orderChanged) {
    const prevCommonRank = new Map<string, number>();
    prevCommonKeys.forEach((key, idx) => prevCommonRank.set(key, idx));
    nextCommonKeys.forEach((key, nextCommonIdx) => {
      const prevCommonIdx = prevCommonRank.get(key);
      if (prevCommonIdx === undefined || prevCommonIdx === nextCommonIdx) return;
      const prevEntry = prevMap.get(key)!;
      const nextEntry = nextMap.get(key)!;
      movedAll.push({
        officialKey: key,
        type: nextEntry.item.type,
        stemPreview: previewText(nextEntry.item.stem),
        fromIndex: prevEntry.index + 1,
        toIndex: nextEntry.index + 1,
      });
    });
  }

  const contentChanged =
    addedAll.length > 0 ||
    removedAll.length > 0 ||
    modifiedAll.length > 0 ||
    orderChanged;

  return {
    hasAnyChange: metadataChanges.length > 0 || contentChanged,
    contentChanged,
    orderChanged,
    metadataChanges,
    summary: {
      beforeCount: params.prevQuestions.length,
      afterCount: params.nextQuestions.length,
      addedCount: addedAll.length,
      removedCount: removedAll.length,
      modifiedCount: modifiedAll.length,
      movedCount: movedAll.length,
      unchangedCount,
      missingSourceIdCount: params.nextMissingSourceIdCount ?? 0,
    },
    added: addedAll.slice(0, MAX_DIFF_PREVIEW_ITEMS),
    removed: removedAll.slice(0, MAX_DIFF_PREVIEW_ITEMS),
    modified: modifiedAll.slice(0, MAX_DIFF_PREVIEW_ITEMS),
    moved: movedAll.slice(0, MAX_DIFF_PREVIEW_ITEMS),
    truncated: {
      added: Math.max(0, addedAll.length - MAX_DIFF_PREVIEW_ITEMS),
      removed: Math.max(0, removedAll.length - MAX_DIFF_PREVIEW_ITEMS),
      modified: Math.max(0, modifiedAll.length - MAX_DIFF_PREVIEW_ITEMS),
      moved: Math.max(0, movedAll.length - MAX_DIFF_PREVIEW_ITEMS),
    },
  };
}
