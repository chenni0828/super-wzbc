import { reviewTimeline } from "./reviewTimeline.ts";
import { gunzipSync, gzipSync } from "node:zlib";
import { z } from "zod";
import { canonical, campusSections, isObject, keys, recordKey, section, type Bundle } from "../../../../packages/sync-core/records.ts";
import { findForbiddenUploadViolation, ProgressEventsPayloadSchema } from "../../../shared/contracts.ts";
import { sha256Hex } from "../../../shared/crypto.ts";
import type { BackupRef, CloudStore, SyncHeadRecord } from "./repositories/store.ts";

const MAX_PLAIN = 64 * 1024 * 1024;
const changeSet = z.object({
  kind: z.literal("record_delta"),
  schemaVersion: z.literal(1),
  schoolId: z.string(),
  deviceId: z.string(),
  upsert: z.record(z.array(z.record(z.unknown()))),
  remove: z.record(z.array(z.string())),
  values: z.record(z.unknown()),
  clear: z.array(z.string()),
}).strict();

function target(bundle: Bundle, path: string): [Bundle, string] {
  const [group, name] = path.split(".");
  if (!name) return [bundle, group];
  if (bundle[group] == null) {
    bundle[group] = Object.fromEntries(Object.entries(keys)
      .filter(([p, fields]) => p.startsWith(group + ".") && fields.length)
      .map(([p]) => [p.split(".")[1], []]));
  }
  const value = bundle[group];
  if (!isObject(value)) throw new Error("备份分类格式无效");
  return [value, name];
}

function rows(value: unknown): Bundle[] {
  if (value == null) return [];
  if (!Array.isArray(value) || !value.every(isObject)) throw new Error("备份记录列表无效");
  return value;
}

const STUDY_KEYS = [
  "banks",
  "questions",
  "bankExamLinks",
  "learningEvents",
  "questionStates",
  "examSessions",
  "examItems",
] as const;

function hasStudyContent(bundle: Bundle): boolean {
  return STUDY_KEYS.some(key => rows(bundle[key]).length > 0);
}

// 兼容旧网页的内嵌题目状态和试卷。合并时保留其他设备独有的字段。
function normalizeLegacy(bundle: Bundle) {
  const states = rows(bundle.questionStates);
  const known = new Set(states.map(row => row.questionId));
  for (const q of rows(bundle.questions)) {
    if (isObject(q.state) && !known.has(q.id)) states.push({ ...q.state, questionId: q.id, bankId: q.bankId });
    delete q.state;
  }
  bundle.questionStates = states;
  const items = rows(bundle.examItems);
  bundle.examSessions = rows(bundle.examSessions).map(session => {
    if (!isObject(session.summary)) return session;
    for (const item of rows(session.items)) {
      if (!isObject(item.question)) throw new Error("备份中模拟考试题无效");
      const { question, userAnswer, ...rest } = item;
      items.push({ ...question, ...rest, examId: session.summary.id, questionId: question.id,
        userAnswerJson: userAnswer == null ? null : JSON.stringify(userAnswer) });
    }
    return { ...session.summary, configJson: session.summary.configJson ?? session.configJson ?? "{}" };
  });
  bundle.examItems = items;
}

function validatePreferenceEntry(prefKey: string, prefVal: unknown): void {
  if (prefKey.startsWith("cloud.") || prefKey === "sync.cloud_scope_prefs") {
    throw new Error("禁止上传本机同步配置字段");
  }
  if (prefKey === "navigationMobileV1" || prefKey === "navigationDesktopV1") {
    if (!isObject(prefVal)) throw new Error("导航布局偏好格式无效");
    const ver = prefVal.schemaVersion ?? prefVal.version;
    if (ver !== undefined) {
      if (typeof ver !== "number" || !Number.isInteger(ver) || ver < 1) {
        throw new Error("导航布局偏好版本格式无效");
      }
      if (ver > 1) return;
    }
    if (
      !Array.isArray(prefVal.pinned) ||
      !prefVal.pinned.every((item) => typeof item === "string")
    ) {
      throw new Error("导航布局列表格式无效");
    }
  }
}

export function applyChanges(bundle: Bundle, raw: unknown, schoolId: string, deviceId: string): boolean {
  const parsed = changeSet.safeParse(raw);
  if (!parsed.success || parsed.data.schoolId !== schoolId || parsed.data.deviceId !== deviceId) {
    throw new Error("增量格式、学校或设备不匹配");
  }
  const { upsert, remove, values, clear } = parsed.data;
  if (clear.length > 1 || (clear.length && [upsert, remove, values].some(map => Object.keys(map).length))) {
    throw new Error("清理操作只能移除一个分类，不能同时上传其他改动");
  }
  let changed = false;
  for (const group of clear) {
    if (!campusSections.includes(group)) throw new Error("不支持清理该分类");
    if (bundle[group] != null) changed = true;
    bundle[group] = null;
    if (group === "exams") {
      if (rows(bundle.bankExamLinks).length) changed = true;
      bundle.bankExamLinks = [];
      for (const item of rows(bundle.countdowns)) {
        if (item.sourceExamRef != null) changed = true;
        item.sourceExamRef = null;
      }
    }
  }
  for (const path of new Set([...Object.keys(upsert), ...Object.keys(remove), ...Object.keys(values)])) {
    if (!Object.hasOwn(keys, path) || clear.includes(path.split(".")[0])) throw new Error("未知或冲突的同步分类");
    const previous = section(bundle, path);
    const [parent, key] = target(bundle, path);
    if (path === "preferences") {
      if (!isObject(values[path]) || upsert[path] || remove[path]) {
        throw new Error("同步字段格式无效");
      }
      const basePrefs: Bundle = isObject(previous) ? { ...previous } : {};
      for (const [prefKey, prefVal] of Object.entries(values[path])) {
        if (prefVal === undefined) continue;
        validatePreferenceEntry(prefKey, prefVal);
        if (canonical(basePrefs[prefKey]) !== canonical(prefVal)) {
          basePrefs[prefKey] = prefVal;
          changed = true;
        }
      }
      parent[key] = basePrefs;
      continue;
    }
    if (!keys[path].length) {
      if (!isObject(values[path]) || upsert[path] || remove[path]) throw new Error("同步字段格式无效");
      if (canonical(previous) !== canonical(values[path])) changed = true;
      parent[key] = values[path];
      continue;
    }
    if (Object.hasOwn(values, path)) throw new Error("不能用整组数据替换记录");
    const list = rows(previous);
    const indexed = new Map(list.map(row => [recordKey(path, row), row]));
    if (indexed.size !== list.length) throw new Error("云端存在重复编号，请先核对备份");
    const touched = new Set<string>();
    for (const id of remove[path] ?? []) {
      if (indexed.delete(id)) changed = true;
      touched.add(id);
    }
    for (const row of upsert[path] ?? []) {
      const id = recordKey(path, row);
      if (touched.has(id)) throw new Error("增量包含重复编号");
      touched.add(id);
      const old = indexed.get(id);
      const merged: Bundle = { ...old, ...row };
      if (row.answerJson != null) delete merged.answer;
      if (row.optionsJson !== undefined) delete merged.options;
      if (canonical(old) !== canonical(merged)) {
        indexed.set(id, merged);
        changed = true;
      }
    }
    parent[key] = Array.from(indexed.values());
  }
  if (rows(bundle.banks).length > 0 && bundle.questionBankIncluded !== true) {
    bundle.questionBankIncluded = true;
  }
  return changed;
}

async function loadBlob(store: CloudStore, userId: string, ref: Pick<BackupRef, "fileId" | "contentSha256">) {
  const blob = await store.getPrivateBlob(ref.fileId);
  if (!blob || blob.ownerUserId !== userId || sha256Hex(blob.bytes) !== ref.contentSha256) {
    throw new Error("原备份不可用或校验失败，已保留原同步版本");
  }
  const data: unknown = JSON.parse(gunzipSync(blob.bytes, { maxOutputLength: MAX_PLAIN }).toString("utf8"));
  if (!isObject(data)) throw new Error("原备份格式无效");
  return data;
}

// 完整恢复点之后可能已有单独上传的答题事件。只有连续、已校验的事件可并入新恢复点。
async function appendProgress(store: CloudStore, head: SyncHeadRecord, bundle: Bundle, after: number) {
  const files = new Map<string, number>();
  if (head.headVersion <= after) return files;
  const batches = await store.listSyncBatchesForUser(head.userId, head.schoolId, { after, through: head.headVersion });
  const receipts = new Map<number, { fileId: string; contentSha256: string; byteLength: number }>();
  for (const batch of batches) {
    if (batch.kind !== "progress_events" || batch.status !== "committed" || !batch.receiptJson) continue;
    const receipt = JSON.parse(batch.receiptJson);
    if (receipt.headVersion > after && receipt.headVersion <= head.headVersion) {
      receipts.set(receipt.headVersion, { fileId: receipt.manifestFileId, contentSha256: batch.contentSha256, byteLength: receipt.byteLength });
    }
  }
  const events = new Map(rows(bundle.learningEvents).map(event => [event.eventId, event]));
  for (let version = after + 1; version <= head.headVersion; version++) {
    const ref = receipts.get(version);
    if (!ref?.fileId) throw new Error("学习进度记录不连续，已停止合并");
    const part = ProgressEventsPayloadSchema.parse(await loadBlob(store, head.userId, ref));
    if (part.schoolId !== head.schoolId) throw new Error("学习进度所属学校不匹配");
    for (const e of part.events) events.set(e.eventId, e);
    files.set(ref.fileId, ref.byteLength);
  }
  if (!head.backupRefs.length && head.manifestFileId) {
    const physical = head.manifestFileId.slice(0, 36);
    if (![...files.keys()].some(id => id.slice(0, 36) === physical)) {
      throw new Error("云端恢复点清单与历史学习进度不匹配，已停止合并");
    }
  }
  bundle.learningEvents = Array.from(events.values());
  return files;
}

export async function verifyProgressOnlyHead(store: CloudStore, head: SyncHeadRecord): Promise<boolean> {
  if (head.headVersion <= 0 || head.backupRefs.length > 0) return true;
  const batches = await store.listSyncBatchesForUser(head.userId, head.schoolId, {
    after: 0,
    through: head.headVersion,
  });
  const files = new Map<number, string>();
  for (const batch of batches) {
    if (batch.kind !== "progress_events" || batch.status !== "committed" || !batch.receiptJson) continue;
    try {
      const receipt = JSON.parse(batch.receiptJson) as Record<string, unknown>;
      const version = Number(receipt.headVersion);
      if (Number.isSafeInteger(version) && version > 0 && version <= head.headVersion &&
          typeof receipt.manifestFileId === "string" && receipt.manifestFileId) {
        files.set(version, receipt.manifestFileId);
      }
    } catch {
      // 忽略损坏回执，下方连续性检查会拦截。
    }
  }
  for (let version = 1; version <= head.headVersion; version++) {
    if (!files.has(version)) return false;
  }
  if (head.manifestFileId) {
    const physical = head.manifestFileId.slice(0, 36);
    if (![...files.values()].some(id => id.slice(0, 36) === physical)) return false;
  }
  return true;
}

export async function materialize(
  store: CloudStore, head: SyncHeadRecord | null, schoolId: string, deviceId: string,
  raw: unknown, initial: boolean, now: string
) {
  const ref = head?.backupRefs[0];
  const bundle = initial ? raw : ref && head ? await loadBlob(store, head.userId, ref) : null;
  if (!isObject(bundle) || bundle.schoolId !== schoolId || bundle.schemaVersion !== 1 ||
      (initial && bundle.deviceId !== deviceId) || !Array.isArray(bundle.banks) ||
      !Array.isArray(bundle.questions) || !Array.isArray(bundle.countdowns)) {
    throw new Error("完整备份缺失、版本不支持或学校不一致");
  }
  if (initial && bundle.preferences != null) {
    if (!isObject(bundle.preferences)) throw new Error("备份偏好设置格式无效");
    for (const [prefKey, prefVal] of Object.entries(bundle.preferences)) {
      if (prefVal === undefined) continue;
      validatePreferenceEntry(prefKey, prefVal);
    }
  }
  if (!initial) normalizeLegacy(bundle);
  const files = head ? await appendProgress(store, head, bundle, ref?.version ?? 0) : new Map<string, number>();
  const changed = initial || applyChanges(bundle, raw, schoolId, deviceId);
  if (bundle.questionBankIncluded === false && hasStudyContent(bundle)) {
    throw new Error("云端已有学习进度，缺少题库范围，已停止合并");
  }
  bundle.deviceId = deviceId;
  bundle.exportedAt = now;
  if (findForbiddenUploadViolation(bundle)) throw new Error("合并结果含受限字段");
  const bytes = Buffer.from(JSON.stringify(bundle));
  if (bytes.length > MAX_PLAIN) throw new Error("合并后备份超过解压大小上限");
  return { changed, bytes: gzipSync(bytes), files, bundle };
}

// 只在临时副本上合并进度，不改恢复点、已提交的事件文件或回执。
export async function progressSummary(store: CloudStore, head: SyncHeadRecord, raw: unknown, now: string, limit: number) {
  const ref = head.backupRefs[0];
  const bundle = await loadBlob(store, head.userId, ref);
  if (bundle.schoolId !== head.schoolId || bundle.questionBankIncluded === false) return null;
  await appendProgress(store, head, bundle, ref.version);
  bundle.learningEvents = [...rows(bundle.learningEvents), ...ProgressEventsPayloadSchema.parse(raw).events];
  return summaryBytes(bundle, now, limit);
}

// 摘要从已核准的备份字段重建，增量请求不再附带一整份题库、课表或待办。
export function summaryBytes(bundle: Bundle, now: string, limit: number, supplied?: Bundle): Buffer {
  const states = new Map(rows(bundle.questionStates).map(s => [s.questionId, s]));
  const source = bundle.questionBankIncluded === false ? [] : rows(bundle.banks).filter(b => !b.deletedAt);
  const items: Bundle[] = [];
  const banks = new Map(source.map(b => [b.id, {
    bankId: b.id, bankName: b.name, targetExamDate: b.targetExamDate,
    totalQuestions: 0, wrongCount: 0, dueCount: 0,
  }]));
  const topics = new Map<string, { bankId: unknown; bankName: unknown; chapter: unknown; totalQuestions: number; wrongCount: number }>();
  const wrong: Bundle[] = [];
  for (const q of rows(bundle.questions)) {
    const bank = banks.get(q.bankId);
    if (!bank || q.deletedAt) continue;
    const state = states.get(q.id) ?? (isObject(q.state) ? q.state : {});
    bank.totalQuestions++;
    items.push({ id: q.id, bankId: q.bankId, state: {
      attemptsCount: 0, correctCount: 0, wrongCount: 0, consecutiveCorrect: 0,
      isWrong: false, isFavorite: false, srsStage: 0, srsEase: 2.5, srsIntervalMinutes: 0,
      ...state, isDue: false,
    } });
    const topicId = JSON.stringify([q.bankId, q.chapter]);
    const topic = topics.get(topicId) ?? { bankId: q.bankId, bankName: bank.bankName,
      chapter: q.chapter, totalQuestions: 0, wrongCount: 0 };
    topic.totalQuestions++;
    topics.set(topicId, topic);
    if (state.isWrong) {
      topic.wrongCount++;
      bank.wrongCount++;
      wrong.push({ questionId: q.id, bankId: q.bankId, bankName: bank.bankName,
        chapter: q.chapter, typeLabel: q.typeLabel, stem: q.stem, explanation: q.explanation,
        userNote: q.userNote, wrongCount: state.wrongCount });
    }
  }
  let timelines: ReturnType<typeof reviewTimeline> = {};
  try {
    timelines = reviewTimeline(now, source, items, rows(bundle.learningEvents));
  } catch {
    // 不能因旧格式记录无法解析而拒绝备份，也不能把未知数量当成零。
    console.warn("MCP 复习排期暂不可用");
  }
  const summary: Bundle = {
    generatedAt: now,
    study: {
      reviewPlan: [...banks.values()].map(bank => {
        const changes = timelines[String(bank.bankId)];
        return changes?.length ? { ...bank, dueCount: changes[0][1], dueChanges: changes.slice(1) }
          : { ...bank, dueCount: null };
      }),
      weakTopics: [...topics.values()].filter(t => t.wrongCount)
        .sort((a, b) => b.wrongCount - a.wrongCount).slice(0, 30)
        .map(t => ({ ...t, wrongRate: t.wrongCount / t.totalQuestions })),
      wrongQuestions: wrong.sort((a, b) => Number(b.wrongCount) - Number(a.wrongCount)).slice(0, 50),
    },
    countdowns: { items: rows(bundle.countdowns).filter(c => !c.deletedAt)
      .map(({ id, title, targetDate, category, isPinned }) => ({ id, title, targetDate, category, isPinned })) },
  };
  for (const group of ["schedule", "exams", "tasks"]) {
    if (bundle[group]) summary[group] = structuredClone(bundle[group]);
  }
  if (supplied) {
    const { reviewPlan } = summary.study as Bundle;
    const existing = structuredClone(supplied);
    existing.study = { ...(isObject(existing.study) ? existing.study : {}), reviewPlan };
    for (const key of Object.keys(summary)) delete summary[key];
    Object.assign(summary, existing, { generatedAt: now });
  }
  const encode = () => Buffer.from(JSON.stringify(summary));
  let bytes = encode();
  for (const path of ["study.wrongQuestions", "tasks.items", "exams.items", "schedule.courses",
    "study.weakTopics", "study.reviewPlan", "schedule.unscheduledCourses", "countdowns.items", "schedule.hidden"]) {
    const list = section(summary, path);
    while (bytes.length > limit && Array.isArray(list) && list.length) {
      summary.truncated = true;
      list.length = Math.floor(list.length / 2);
      bytes = encode();
    }
  }
  for (const key of ["tasks", "schedule", "exams", "countdowns", "study"]) {
    if (bytes.length <= limit) break;
    summary.truncated = true;
    delete summary[key];
    bytes = encode();
  }
  return bytes;
}
