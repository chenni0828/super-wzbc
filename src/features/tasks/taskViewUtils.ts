import { getTaskUrgency } from "./timeUtils";
import type { AccountConnectionStatus } from "../account/types";
import type {
  IgnoredCourseRule,
  IgnoredTaskRule,
  TaskItem,
  TaskFilterOption,
  TaskStatus,
  TaskSyncScope,
  TasksListResponse,
  UpdateTaskIgnoreInput,
} from "./types";

const DUE_AT_MATCH_TOLERANCE_MS = 60_000;

/** 详情页与首页任务卡共用的内存快照缓存键（revision 口径同为 App 数据版本号）。 */
export const TASKS_SNAPSHOT_CACHE_KEY = "tasks.snapshot";
export const TASKS_SUMMARY_CACHE_KEY = "tasks.summary";

/**
 * 实时时钟刚跨过 `dueAt` 的宽限期：
 * 期间条目继续留在「待完成」列表原位并标记为「刚刚逾期」，超过后按既有逻辑移入「已逾期」。
 */
export const JUST_OVERDUE_GRACE_MS = 60_000;

export interface UrgencyTaskGroup {
  id: "within7d" | "later" | "no-deadline";
  title: string;
  collapsible: boolean;
  items: TaskItem[];
}

export interface CourseTaskGroup {
  key: string;
  courseId: string | null;
  courseName: string;
  canIgnoreCourse: boolean;
  items: TaskItem[];
}

export type TasksEmptyStateKind =
  | "loading"
  | "load_error"
  | "expired"
  | "unauthenticated"
  | "unsynced"
  | "filtered_empty";

export interface TasksEmptyViewModel {
  kind: TasksEmptyStateKind;
  title: string;
  description: string;
}

/** 首次读取本地任务列表完成前的加载态（不带任何按钮）。 */
export const TASKS_LOADING_EMPTY_VIEW: TasksEmptyViewModel = {
  kind: "loading",
  title: "正在读取任务列表",
  description: "正在读取本地任务数据，请稍候",
};

export function resolveTasksEmptyView(params: {
  accountStatus: AccountConnectionStatus;
  syncScope: TaskSyncScope | null;
  lastSyncedAt: string | null;
  filter: TaskFilterOption | "all";
  /** 本地任务列表读取失败时优先展示独立错误态，不展示任何授权/同步空态 CTA */
  hasLoadError?: boolean;
  /** 后端返回的读取失败原因，缺省时回落到通用文案 */
  loadErrorMessage?: string | null;
}): TasksEmptyViewModel {
  const {
    accountStatus,
    syncScope,
    lastSyncedAt,
    filter,
    hasLoadError = false,
    loadErrorMessage,
  } = params;
  const hasSynced = lastSyncedAt !== null || syncScope !== null;

  if (hasLoadError) {
    return {
      kind: "load_error",
      title: "任务列表读取失败",
      description: loadErrorMessage?.trim() || "读取本地任务列表失败",
    };
  }

  if (accountStatus === "expired") {
    return {
      kind: "expired",
      title: "学习通会话已失效",
      description:
        "当前学习通登录凭证已过期，请前往个人中心重新授权登录以继续同步作业与考试。",
    };
  }

  if (!hasSynced) {
    if (accountStatus === "authenticated") {
      return {
        kind: "unsynced",
        title: "已连接学习通，尚未同步任务",
        description:
          "账号会话已就绪，点击下方按钮即可快速拉取临近待办，或发起本学期在修课程完整实时同步。",
      };
    }

    return {
      kind: "unauthenticated",
      title: "暂无学习通任务数据",
      description:
        "在个人中心通过 WebView 授权登录学习通后，可获取每 4 小时更新的临近待办或发起本学期在修课程完整实时同步；倒计时均按绝对截止时间本地计算。",
    };
  }

  switch (filter) {
    case "overdue":
      return {
        kind: "filtered_empty",
        title: "暂无已逾期任务",
        description: "当前没有需要关注的已逾期学习通作业或考试。",
      };
    case "pending":
      return {
        kind: "filtered_empty",
        title: "暂无待完成任务",
        description:
          syncScope === "near"
            ? "当前临近待办均已处理完毕；如需核对本学期在修课程，可发起完整同步。"
            : "当前本学期在修课程下均无待完成的作业或考试。",
      };
    case "completed":
      return {
        kind: "filtered_empty",
        title: "暂无已完成任务",
        description:
          syncScope === "near"
            ? "当前为聚合临近口径，仅包含近期未完成项；点击「完整同步」可获取本学期在修课程已完成记录。"
            : "当前筛选条件下暂无已完成记录。",
      };
    case "ignored":
      return {
        kind: "filtered_empty",
        title: "暂无已忽略内容",
        description:
          "在任意任务右侧点击「⋯」或在「按课程」视图中，可忽略选做题、调查表或无需处理的整门课程。",
      };
    case "all":
    default:
      return {
        kind: "filtered_empty",
        title: "当前暂无学习通任务",
        description:
          syncScope === "near"
            ? "已完成临近待办同步，当前无临近待处理项；可点击「完整同步」核对本学期在修课程。"
            : "已完成本学期在修课程实时同步，当前暂无作业或考试任务。",
      };
  }
}

export function createEmptyTasksListResponse(): TasksListResponse {
  return {
    syncScope: null,
    items: [],
    pendingCount: null,
    overdueCount: null,
    completedCount: null,
    ignoredCount: 0,
    ignoredCourses: [],
    ignoredTasks: [],
    cacheGenerateTime: null,
    lastSyncedAt: null,
    failedCourses: 0,
    syncWarning: null,
  };
}

/** 统一补齐任务列表快照的可选字段，避免详情页与首页卡片读到半结构数据。 */
export function normalizeTasksSnapshot(
  raw: TasksListResponse | null | undefined
): TasksListResponse {
  if (!raw) return createEmptyTasksListResponse();
  return {
    ...raw,
    items: raw.items ?? [],
    ignoredCourses: raw.ignoredCourses ?? [],
    ignoredTasks: raw.ignoredTasks ?? [],
    failedCourses: raw.failedCourses ?? 0,
    syncWarning: raw.syncWarning ?? null,
  };
}

/**
 * 实时时钟刚跨过 `dueAt` 的宽限期（半开区间 `[0, 60s)`）：
 * 无论后端落库为 pending 还是 overdue，宽限期内条目均留在「待完成」原位并标记为「刚刚逾期」，满 60 秒后移入「已逾期」。
 */
export function isJustOverdueTask(
  item: Pick<TaskItem, "status" | "dueAt">,
  nowMs: number
): boolean {
  if (item.status === "completed" || !item.dueAt) return false;
  const dueMs = Date.parse(item.dueAt);
  if (Number.isNaN(dueMs)) return false;
  const lateMs = nowMs - dueMs;
  return lateMs >= 0 && lateMs < JUST_OVERDUE_GRACE_MS;
}

/**
 * 列表视图状态：实时时钟跨过 `dueAt` 的条目归为 overdue，
 * 但 60 秒宽限期内的刚逾期条目仍按 pending 保留在原位。
 */
export function resolveTaskViewStatus(
  item: Pick<TaskItem, "status" | "dueAt">,
  nowMs: number
): TaskStatus {
  if (item.status === "completed" || !item.dueAt) return item.status;
  if (isJustOverdueTask(item, nowMs)) return "pending";
  const dueMs = Date.parse(item.dueAt);
  if (!Number.isNaN(dueMs) && item.status === "pending" && dueMs <= nowMs) {
    return "overdue";
  }
  return item.status;
}

/**
 * 计算下一次即将发生的到期或 60 秒宽限期结束时间距今的毫秒数（仅关注 65 秒内的近期跃迁）。
 */
export function getNextTaskDeadlineTransitionMs(
  items: readonly TaskItem[],
  nowMs: number
): number | null {
  let nearest: number | null = null;
  for (const item of items) {
    if (item.ignored || item.status === "completed" || !item.dueAt) continue;
    const dueMs = Date.parse(item.dueAt);
    if (Number.isNaN(dueMs)) continue;
    for (const targetMs of [dueMs, dueMs + JUST_OVERDUE_GRACE_MS]) {
      const delta = targetMs - nowMs;
      if (delta > 0 && delta <= 65_000) {
        nearest = nearest === null ? delta : Math.min(nearest, delta);
      }
    }
  }
  return nearest;
}

export interface TaskViewCounts {
  pending: number;
  overdue: number;
  completed: number;
}

/**
 * 详情页 Tab 计数与首页任务卡主数字的同源纯函数：
 * 不含已忽略条目；60 秒宽限期内的刚逾期条目计入待完成、不计入已逾期。
 */
export function countTaskViewStatuses(
  items: readonly TaskItem[],
  nowMs: number = Date.now()
): TaskViewCounts {
  const counts: TaskViewCounts = { pending: 0, overdue: 0, completed: 0 };
  for (const item of items) {
    if (item.ignored) continue;
    counts[resolveTaskViewStatus(item, nowMs)] += 1;
  }
  return counts;
}

export function collapseWhitespace(value?: string | null): string {
  if (!value) return "";
  return value.trim().replace(/\s+/g, " ");
}

/**
 * 与 Rust 后端 `normalize_match_text` 完全一致的规范化匹配键：
 * 统一全角/不间断空格与常见全半角标点，合并连续空白并转小写。
 */
export function normalizeMatchText(value?: string | null): string {
  if (!value) return "";
  return value
    .replace(/[\u3000\u00A0]/g, " ")
    .replace(/（/g, "(")
    .replace(/）/g, ")")
    .replace(/：/g, ":")
    .replace(/，/g, ",")
    .replace(/[－—–]/g, "-")
    .replace(/【/g, "[")
    .replace(/】/g, "]")
    .trim()
    .replace(/\s+/g, " ")
    .toLowerCase();
}

export function isSameCourse(
  cidA?: string | null,
  nameA?: string | null,
  cidB?: string | null,
  nameB?: string | null
): boolean {
  const cleanCidA = cidA?.trim() || null;
  const cleanCidB = cidB?.trim() || null;
  if (cleanCidA && cleanCidB) {
    return cleanCidA === cleanCidB;
  }
  const normA = normalizeMatchText(nameA);
  const normB = normalizeMatchText(nameB);
  return Boolean(normA && normB && normA === normB);
}

export function isDueAtCompatible(
  dueA?: string | null,
  dueB?: string | null
): boolean {
  if (!dueA || !dueB) return true;
  const msA = Date.parse(dueA);
  const msB = Date.parse(dueB);
  if (Number.isNaN(msA) || Number.isNaN(msB)) return true;
  return Math.abs(msA - msB) <= DUE_AT_MATCH_TOLERANCE_MS;
}

export function normalizeCourseKey(
  courseId?: string | null,
  courseName?: string | null
): string | null {
  const cleanId = courseId?.trim();
  if (cleanId) return `id:${cleanId}`;
  const cleanName = collapseWhitespace(courseName);
  if (cleanName) return `name:${cleanName}`;
  return null;
}

export function isCourseIgnoredByRules(
  courseId: string | null | undefined,
  courseName: string | null | undefined,
  ignoredCourses: readonly IgnoredCourseRule[]
): boolean {
  return ignoredCourses.some((rule) =>
    isSameCourse(rule.courseId, rule.courseName, courseId, courseName)
  );
}

function hasAggregateId(item?: TaskItem): boolean {
  return Boolean(item && /^work-\d+$/.test(item.id) && !/[?&]workId=[^&]+/i.test(item.actionUrl ?? ""));
}

export function isTaskIgnoredByRule(item: TaskItem, rule: IgnoredTaskRule): boolean {
  if (item.id === rule.taskId) return true;
  if (
    rule.aggregateId === false ||
    !/^work-\d+$/.test(rule.taskId) ||
    !/^work-[a-f0-9]+$/i.test(item.id) || /^work-\d+$/.test(item.id) ||
    item.eventType !== "work" ||
    !isSameCourse(rule.courseId, rule.courseName, item.courseId, item.courseName) ||
    normalizeMatchText(rule.title) !== normalizeMatchText(item.title)
  ) return false;
  if (!rule.eventType && !rule.dueAt) return true;
  return rule.eventType === "work" &&
    Number.isFinite(Date.parse(rule.dueAt ?? "")) &&
    Number.isFinite(Date.parse(item.dueAt ?? "")) &&
    isDueAtCompatible(rule.dueAt, item.dueAt);
}

export function findTaskForIgnoredRule(
  rule: IgnoredTaskRule,
  allItems: readonly TaskItem[],
  cachedById?: ReadonlyMap<string, TaskItem>
): TaskItem | undefined {
  const direct = cachedById ? cachedById.get(rule.taskId) : allItems.find((item) => item.id === rule.taskId);
  if (direct || rule.aggregateId === false || !/^work-\d+$/.test(rule.taskId)) return direct;
  const matches = allItems.filter((item) => isTaskIgnoredByRule(item, rule));
  return matches.length === 1 ? matches[0] : undefined;
}

export function deduplicateIgnoreRules(
  ignoredCourses: readonly IgnoredCourseRule[],
  ignoredTasks: readonly IgnoredTaskRule[]
): {
  ignoredCourses: IgnoredCourseRule[];
  ignoredTasks: IgnoredTaskRule[];
} {
  const cleanCourses: IgnoredCourseRule[] = [];
  for (const raw of ignoredCourses) {
    const cleanCid = raw.courseId?.trim() || null;
    const cleanName = collapseWhitespace(raw.courseName) || raw.courseName;
    const normKey = normalizeCourseKey(cleanCid, cleanName) ?? raw.key;
    const existing = cleanCourses.find(
      (r) =>
        r.key === normKey ||
        isSameCourse(r.courseId, r.courseName, cleanCid, cleanName)
    );
    if (existing) {
      if (!existing.courseId && cleanCid) {
        existing.courseId = cleanCid;
        existing.key = `id:${cleanCid}`;
      }
      if (!existing.courseName && cleanName) {
        existing.courseName = cleanName;
      }
    } else {
      cleanCourses.push({
        ...raw,
        key: normKey,
        courseId: cleanCid,
        courseName: cleanName,
      });
    }
  }

  const cleanTasks = new Map<string, IgnoredTaskRule>();
  for (const raw of ignoredTasks) {
    const candidate: IgnoredTaskRule = {
      ...raw,
      title: collapseWhitespace(raw.title) || raw.title,
      courseName: collapseWhitespace(raw.courseName) || null,
      courseId: raw.courseId?.trim() || null,
    };
    const existing = cleanTasks.get(candidate.taskId);
    if (existing) {
      existing.aggregateId ??= candidate.aggregateId;
      if (!existing.courseId && candidate.courseId) {
        existing.courseId = candidate.courseId;
      }
      if (!existing.courseName && candidate.courseName) {
        existing.courseName = candidate.courseName;
      }
      if (!existing.eventType && candidate.eventType) {
        existing.eventType = candidate.eventType;
      }
      if (!existing.dueAt && candidate.dueAt) {
        existing.dueAt = candidate.dueAt;
      }
    } else {
      cleanTasks.set(candidate.taskId, candidate);
    }
  }

  return {
    ignoredCourses: cleanCourses,
    ignoredTasks: [...cleanTasks.values()],
  };
}

export function groupPendingByUrgency(
  items: readonly TaskItem[],
  nowMs: number = Date.now()
): UrgencyTaskGroup[] {
  const within7d: TaskItem[] = [];
  const later: TaskItem[] = [];
  const noDeadline: TaskItem[] = [];

  for (const item of items) {
    // 刚被实时时钟翻转为逾期的条目在宽限期内继续留在「待完成」最紧迫分组原位
    if (isJustOverdueTask(item, nowMs)) {
      within7d.push(item);
      continue;
    }
    const urgency = getTaskUrgency(item, nowMs);
    if (urgency === "overdue" || urgency === "completed") {
      continue;
    }
    if (urgency === "critical" || urgency === "soon") {
      within7d.push(item);
    } else if (urgency === "later") {
      later.push(item);
    } else {
      noDeadline.push(item);
    }
  }

  const groups: UrgencyTaskGroup[] = [];
  if (within7d.length > 0) {
    groups.push({
      id: "within7d",
      title: "7 天内截止",
      collapsible: false,
      items: within7d,
    });
  }
  if (later.length > 0) {
    groups.push({
      id: "later",
      title: "后续待办",
      collapsible: false,
      items: later,
    });
  }
  if (noDeadline.length > 0) {
    groups.push({
      id: "no-deadline",
      title: "无截止时间",
      collapsible: true,
      items: noDeadline,
    });
  }
  return groups;
}

function getEarliestDueMs(items: readonly TaskItem[]): number {
  let earliest = Number.POSITIVE_INFINITY;
  for (const item of items) {
    if (!item.dueAt) continue;
    const ms = Date.parse(item.dueAt);
    if (!Number.isNaN(ms) && ms < earliest) {
      earliest = ms;
    }
  }
  return earliest;
}

// 同名多 ID 时，缺失 ID 的条目保持独立，不能由遍历顺序决定归属。
export function courseIdsByName(items: readonly Pick<TaskItem, "courseId" | "courseName">[]) {
  const ids = new Map<string, string | null>();
  for (const item of items) {
    const name = normalizeMatchText(item.courseName);
    const id = item.courseId?.trim();
    if (!name || !id) continue;
    ids.set(name, ids.has(name) && ids.get(name) !== id ? null : id);
  }
  return ids;
}

export function groupTasksByCourse(
  items: readonly TaskItem[],
  ids = courseIdsByName(items)
): CourseTaskGroup[] {
  const byKey = new Map<string, CourseTaskGroup>();
  for (const item of items) {
    const name = collapseWhitespace(item.courseName);
    const normalized = normalizeMatchText(name);
    const courseId = item.courseId?.trim() || ids.get(normalized) || null;
    const key = normalizeCourseKey(courseId, normalized) ?? "__uncategorized__";
    let group = byKey.get(key);
    if (!group) {
      group = {
        key: normalizeCourseKey(courseId, name) ?? key,
        courseId,
        courseName: name || courseId || "未分类课程",
        canIgnoreCourse: Boolean(courseId || (name && ids.get(normalized) !== null)),
        items: [],
      };
      byKey.set(key, group);
    } else if (name && group.courseName === courseId) {
      group.courseName = name;
    }
    group.items.push(item);
  }
  const groups = Array.from(byKey.values());
  return groups.sort((a, b) => {
    const ea = getEarliestDueMs(a.items);
    const eb = getEarliestDueMs(b.items);
    if (ea !== eb) return ea - eb;
    return a.courseName.localeCompare(b.courseName, "zh-CN");
  });
}

export function annotateTasksList(
  source: TasksListResponse,
  ignoredCourses: IgnoredCourseRule[],
  ignoredTasks: IgnoredTaskRule[]
): TasksListResponse {
  const clean = deduplicateIgnoreRules(ignoredCourses, ignoredTasks);
  const byId = new Map(source.items.map((item) => [item.id, item]));
  const ids = courseIdsByName([...source.items, ...clean.ignoredCourses]);
  const ignoredTaskSet = new Set(clean.ignoredTasks.map(
    (rule) => findTaskForIgnoredRule(rule, source.items, byId)?.id
  ));
  const items = source.items.map((item) => {
    const ambiguous = ids.get(normalizeMatchText(item.courseName)) === null;
    const byCourse = isCourseIgnoredByRules(
      item.courseId,
      ambiguous ? null : item.courseName,
      clean.ignoredCourses
    );
    const byTask = ignoredTaskSet.has(item.id);
    return {
      ...item,
      ignoredByCourse: byCourse,
      ignored: byCourse || byTask,
    };
  });

  const pendingCount = items.filter(
    (i) => !i.ignored && i.status === "pending"
  ).length;
  const overdueCount = items.filter(
    (i) => !i.ignored && i.status === "overdue"
  ).length;
  const completedCount = items.filter(
    (i) => !i.ignored && i.status === "completed"
  ).length;

  return {
    ...source,
    items,
    pendingCount,
    overdueCount,
    completedCount,
    ignoredCount: clean.ignoredCourses.length + clean.ignoredTasks.length,
    ignoredCourses: clean.ignoredCourses,
    ignoredTasks: clean.ignoredTasks,
  };
}

/**
 * 纯前端本地忽略规则更新（用于外部 listOverride 预览与确定性冒烟测试，语义与 Rust 后端完全一致）。
 */
export function applyLocalIgnoreUpdate(
  current: TasksListResponse,
  input: UpdateTaskIgnoreInput
): { next: TasksListResponse; message: string } {
  const initial = deduplicateIgnoreRules(
    current.ignoredCourses ?? [],
    current.ignoredTasks ?? []
  );
  let ignoredCourses = [...initial.ignoredCourses];
  let ignoredTasks = [...initial.ignoredTasks];
  const byId = new Map(current.items.map((item) => [item.id, item]));
  const nowIso = new Date().toISOString();
  let message = "已更新忽略设置";

  switch (input.action) {
    case "ignoreTask": {
      const taskId = input.taskId?.trim();
      if (taskId) {
        const matched = byId.get(taskId);
        const title = collapseWhitespace(input.title) || matched?.title || taskId;
        const newRule: IgnoredTaskRule = {
          taskId,
          title,
          courseName:
            collapseWhitespace(input.courseName) || matched?.courseName || null,
          courseId: input.courseId?.trim() || matched?.courseId || null,
          aggregateId: hasAggregateId(matched),
          eventType: matched?.eventType ?? null,
          dueAt: matched?.dueAt ?? null,
          ignoredAt: nowIso,
        };
        ignoredTasks = ignoredTasks.filter(
          (r) => r.taskId !== newRule.taskId
        );
        ignoredTasks.push(newRule);
        message = `已忽略任务「${title}」`;
      }
      break;
    }
    case "restoreTask": {
      const taskId = input.taskId?.trim();
      if (taskId) {
        const existing = ignoredTasks.find((r) => r.taskId === taskId);
        const matchedCached = byId.get(taskId);
        const title =
          existing?.title ||
          collapseWhitespace(input.title) ||
          matchedCached?.title ||
          taskId;
        ignoredTasks = ignoredTasks.filter((r) => {
          if (r.taskId === taskId) return false;
          if (findTaskForIgnoredRule(r, current.items, byId)?.id === taskId) {
            return false;
          }
          return true;
        });
        message = `已恢复任务「${title}」`;
      }
      break;
    }
    case "ignoreCourse": {
      let cleanCid = input.courseId?.trim() || null;
      const cleanName = collapseWhitespace(input.courseName) || null;
      if (!cleanCid && cleanName) {
        const ids = courseIdsByName([...current.items, ...ignoredCourses]);
        const inferred = ids.get(normalizeMatchText(cleanName));
        if (inferred === null) {
          return { next: current, message: "存在同名课程，请选择具体课程或仅忽略此任务" };
        }
        cleanCid = inferred ?? null;
      }
      const key = normalizeCourseKey(cleanCid, cleanName);
      if (key) {
        const displayName = cleanName || cleanCid || key;
        ignoredCourses = ignoredCourses.filter(
          (r) =>
            r.key !== key &&
            !isSameCourse(r.courseId, r.courseName, cleanCid, displayName)
        );
        ignoredCourses.push({
          key,
          courseId: cleanCid,
          courseName: displayName,
          ignoredAt: nowIso,
        });
        message = `已忽略课程「${displayName}」的全部任务`;
      }
      break;
    }
    case "restoreCourse": {
      const targetKey =
        input.courseKey?.trim() ||
        normalizeCourseKey(input.courseId, input.courseName);
      const cleanCid = input.courseId?.trim() || null;
      const cleanName = collapseWhitespace(input.courseName) || null;
      const exactKey = ignoredCourses.some((r) => r.key === targetKey);
      if (!exactKey && !cleanCid && cleanName) {
        const ids = courseIdsByName([...current.items, ...ignoredCourses]);
        if (ids.get(normalizeMatchText(cleanName)) === null) {
          return { next: current, message: "存在同名课程，请选择需要恢复的课程" };
        }
      }
      let removedName: string | null = null;
      ignoredCourses = ignoredCourses.filter((r) => {
        const matched = exactKey
          ? r.key === targetKey
          : isSameCourse(r.courseId, r.courseName, cleanCid, cleanName);
        if (matched && !removedName) {
          removedName = r.courseName;
        }
        return !matched;
      });
      const displayName = removedName || cleanName || targetKey || "所选课程";
      message = `已恢复课程「${displayName}」，若期间有新发布任务可点击「完整同步」更新`;
      break;
    }
    case "ignoreTasksBatch": {
      const ids = (input.taskIds ?? []).map((s) => s.trim()).filter(Boolean);
      let added = 0;
      for (const taskId of ids) {
        const matched = byId.get(taskId);
        const newRule: IgnoredTaskRule = {
          taskId,
          title: matched?.title || taskId,
          courseName: matched?.courseName || null,
          courseId: matched?.courseId || null,
          aggregateId: hasAggregateId(matched),
          eventType: matched?.eventType ?? null,
          dueAt: matched?.dueAt ?? null,
          ignoredAt: nowIso,
        };
        if (ignoredTasks.some((r) => r.taskId === newRule.taskId)) {
          continue;
        }
        ignoredTasks.push(newRule);
        added += 1;
      }
      message = `已批量忽略 ${added} 项任务`;
      break;
    }
    case "restoreTasksBatch": {
      const idSet = new Set(
        (input.taskIds ?? []).map((s) => s.trim()).filter(Boolean)
      );
      const before = ignoredTasks.length;
      ignoredTasks = ignoredTasks.filter((r) => {
        const id = findTaskForIgnoredRule(r, current.items, byId)?.id ?? r.taskId;
        return !idSet.has(id);
      });
      message = `已恢复 ${before - ignoredTasks.length} 项任务`;
      break;
    }
  }

  return {
    next: annotateTasksList(current, ignoredCourses, ignoredTasks),
    message,
  };
}
