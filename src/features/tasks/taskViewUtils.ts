import { getTaskUrgency } from "./timeUtils";
import type {
  IgnoredCourseRule,
  IgnoredTaskRule,
  TaskItem,
  TasksListResponse,
  UpdateTaskIgnoreInput,
} from "./types";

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

export function normalizeCourseKey(
  courseId?: string | null,
  courseName?: string | null
): string | null {
  const cleanId = courseId?.trim();
  if (cleanId) return `id:${cleanId}`;
  const cleanName = courseName?.trim();
  if (cleanName) return `name:${cleanName}`;
  return null;
}

export function isCourseIgnoredByRules(
  courseId: string | null | undefined,
  courseName: string | null | undefined,
  ignoredCourses: readonly IgnoredCourseRule[]
): boolean {
  const cleanCid = courseId?.trim() || null;
  const cleanName = courseName?.trim() || null;

  return ignoredCourses.some((rule) => {
    const ruleCid = rule.courseId?.trim() || null;
    const ruleName = rule.courseName.trim();
    if (ruleCid && cleanCid) {
      return ruleCid === cleanCid;
    }
    return Boolean(cleanName && ruleName && cleanName === ruleName);
  });
}

export function groupPendingByUrgency(
  items: readonly TaskItem[],
  nowMs: number = Date.now()
): UrgencyTaskGroup[] {
  const within7d: TaskItem[] = [];
  const later: TaskItem[] = [];
  const noDeadline: TaskItem[] = [];

  for (const item of items) {
    const urgency = getTaskUrgency(item, nowMs);
    if (urgency === "critical" || urgency === "soon" || urgency === "overdue") {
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

export function groupTasksByCourse(
  items: readonly TaskItem[]
): CourseTaskGroup[] {
  const map = new Map<string, CourseTaskGroup>();

  for (const item of items) {
    const key =
      normalizeCourseKey(item.courseId, item.courseName) ?? "__uncategorized__";
    const existing = map.get(key);
    if (existing) {
      existing.items.push(item);
      if (!existing.courseId && item.courseId?.trim()) {
        existing.courseId = item.courseId.trim();
      }
      continue;
    }
    const cleanName = item.courseName?.trim() || "未分类课程";
    map.set(key, {
      key,
      courseId: item.courseId?.trim() || null,
      courseName: cleanName,
      canIgnoreCourse: key !== "__uncategorized__",
      items: [item],
    });
  }

  return Array.from(map.values()).sort((a, b) => {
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
  const ignoredTaskSet = new Set(ignoredTasks.map((r) => r.taskId));
  const items = source.items.map((item) => {
    const byCourse = isCourseIgnoredByRules(
      item.courseId,
      item.courseName,
      ignoredCourses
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
    ignoredCount: ignoredCourses.length + ignoredTasks.length,
    ignoredCourses,
    ignoredTasks,
  };
}

/**
 * 纯前端本地忽略规则更新（用于外部 listOverride 预览与确定性冒烟测试，语义与 Rust 后端完全一致）。
 */
export function applyLocalIgnoreUpdate(
  current: TasksListResponse,
  input: UpdateTaskIgnoreInput
): { next: TasksListResponse; message: string } {
  let ignoredCourses = [...(current.ignoredCourses ?? [])];
  let ignoredTasks = [...(current.ignoredTasks ?? [])];
  const byId = new Map(current.items.map((item) => [item.id, item]));
  const nowIso = new Date().toISOString();
  let message = "已更新忽略设置";

  switch (input.action) {
    case "ignoreTask": {
      const taskId = input.taskId?.trim();
      if (taskId) {
        const matched = byId.get(taskId);
        const title = input.title?.trim() || matched?.title || taskId;
        if (!ignoredTasks.some((r) => r.taskId === taskId)) {
          ignoredTasks.push({
            taskId,
            title,
            courseName: input.courseName?.trim() || matched?.courseName || null,
            ignoredAt: nowIso,
          });
        }
        message = `已忽略任务「${title}」`;
      }
      break;
    }
    case "restoreTask": {
      const taskId = input.taskId?.trim();
      if (taskId) {
        const existing = ignoredTasks.find((r) => r.taskId === taskId);
        const title = existing?.title || input.title?.trim() || taskId;
        ignoredTasks = ignoredTasks.filter((r) => r.taskId !== taskId);
        message = `已恢复任务「${title}」`;
      }
      break;
    }
    case "ignoreCourse": {
      const cleanCid = input.courseId?.trim() || null;
      const cleanName = input.courseName?.trim() || null;
      const key = normalizeCourseKey(cleanCid, cleanName);
      if (key) {
        const displayName = cleanName || cleanCid || key;
        ignoredCourses = ignoredCourses.filter((r) => {
          if (r.key === key) return false;
          if (cleanCid && r.courseId?.trim() === cleanCid) return false;
          if (!cleanCid && !r.courseId && r.courseName.trim() === displayName) {
            return false;
          }
          return true;
        });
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
      const cleanName = input.courseName?.trim() || null;
      let removedName: string | null = null;
      ignoredCourses = ignoredCourses.filter((r) => {
        const matched =
          (targetKey && r.key === targetKey) ||
          (cleanCid && r.courseId?.trim() === cleanCid) ||
          (cleanName && r.courseName.trim() === cleanName);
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
        if (ignoredTasks.some((r) => r.taskId === taskId)) continue;
        const matched = byId.get(taskId);
        ignoredTasks.push({
          taskId,
          title: matched?.title || taskId,
          courseName: matched?.courseName || null,
          ignoredAt: nowIso,
        });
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
      ignoredTasks = ignoredTasks.filter((r) => !idSet.has(r.taskId));
      message = `已恢复 ${before - ignoredTasks.length} 项任务`;
      break;
    }
  }

  return {
    next: annotateTasksList(current, ignoredCourses, ignoredTasks),
    message,
  };
}
