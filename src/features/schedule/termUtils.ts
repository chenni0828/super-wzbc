import type {
  AcademicTermCode,
  CourseItem,
  ScheduleOverview,
  ScheduleTermSummary,
  UnscheduledCourseItem,
} from "./types";

export interface AcademicTermKey {
  academicYear: string;
  termCode: AcademicTermCode;
}

export type TermRelation = "next" | "future" | "current" | "past";

export interface PreviewTermCandidate {
  key: string;
  academicYear: string;
  termCode: AcademicTermCode;
  semesterLabel: string;
  shortLabel: string;
  relation: TermRelation;
  state: string | null;
  courseCount: number;
  unscheduledCount: number;
  lastSyncedAt: string | null;
  isCached: boolean;
}

export interface ScheduleTermStats {
  /** 去重后的总课程门数（含排课与实践课） */
  uniqueCourseCount: number;
  /** 去重后的已排课程门数 */
  scheduledUniqueCourseCount: number;
  /** 周视图排课时段条数 */
  scheduledBlockCount: number;
  /** 实践 / 未排课门数 */
  unscheduledCount: number;
  /** 去重后的总学分；若所有课程均无有效学分则返回 null */
  totalCredits: number | null;
  totalCreditsLabel: string | null;
  /** 排课出现的最大周次 */
  maxCourseWeek: number;
  /** 存在至少一门排课的周次集合 */
  activeWeeks: Set<number>;
}

const TERM_NUMBER_LABEL: Record<AcademicTermCode, string> = {
  "3": "1",
  "12": "2",
  "16": "3",
};

export function toTermKeyString(term: AcademicTermKey): string {
  return `${term.academicYear}-${term.termCode}`;
}

export function isSameTerm(a: AcademicTermKey, b: AcademicTermKey): boolean {
  return a.academicYear === b.academicYear && a.termCode === b.termCode;
}

export function termOrderValue(term: AcademicTermKey): number {
  const year = Number.parseInt(term.academicYear, 10) || 0;
  const code = Number.parseInt(term.termCode, 10) || 0;
  return year * 100 + code;
}

/**
 * 按自然日期兜底推算当前学年与学期代码，与 Rust `infer_term_by_date` 保持完全一致。
 */
export function inferCurrentTermByDate(today: Date = new Date()): AcademicTermKey {
  const year = today.getFullYear();
  const month = today.getMonth() + 1;
  if (month >= 9) {
    return { academicYear: String(year), termCode: "3" };
  }
  if (month === 1) {
    return { academicYear: String(year - 1), termCode: "3" };
  }
  return { academicYear: String(year - 1), termCode: "12" };
}

/**
 * 推算常规「下学期」（第1学期 -> 同年第2学期；第2/3学期 -> 次学年第1学期）。
 */
export function resolveNextTerm(base: AcademicTermKey): AcademicTermKey {
  if (base.termCode === "3") {
    return { academicYear: base.academicYear, termCode: "12" };
  }
  const nextYear = (Number.parseInt(base.academicYear, 10) || new Date().getFullYear()) + 1;
  return { academicYear: String(nextYear), termCode: "3" };
}

export function classifyTermRelation(
  term: AcademicTermKey,
  current: AcademicTermKey
): TermRelation {
  if (isSameTerm(term, current)) {
    return "current";
  }
  if (isSameTerm(term, resolveNextTerm(current))) {
    return "next";
  }
  if (termOrderValue(term) > termOrderValue(current)) {
    return "future";
  }
  return "past";
}

export function formatTermDisplayLabel(
  academicYear: string,
  termCode: AcademicTermCode,
  semesterLabel?: string | null
): string {
  const trimmed = semesterLabel?.trim();
  if (trimmed) return trimmed;
  const parsedYear = Number.parseInt(academicYear.trim(), 10);
  const yearSpan = Number.isFinite(parsedYear)
    ? `${parsedYear}-${parsedYear + 1}`
    : academicYear.trim();
  const termNum = TERM_NUMBER_LABEL[termCode] ?? termCode;
  return `${yearSpan}学年第${termNum}学期`;
}

export function formatTermShortLabel(
  academicYear: string,
  termCode: AcademicTermCode
): string {
  const parsedYear = Number.parseInt(academicYear.trim(), 10);
  const yearSpan = Number.isFinite(parsedYear)
    ? `${parsedYear}-${parsedYear + 1}`
    : academicYear.trim();
  const termNum = TERM_NUMBER_LABEL[termCode] ?? termCode;
  return `${yearSpan} 第${termNum}学期`;
}

export function formatTermRelationBadge(relation: TermRelation): string | null {
  switch (relation) {
    case "next":
      return "下学期";
    case "current":
      return "本学期";
    case "future":
      return "未来";
    case "past":
      return null;
  }
}

export function normalizeAcademicTermCode(
  raw: unknown
): AcademicTermCode | null {
  if (raw === "3" || raw === "12" || raw === "16") {
    return raw;
  }
  if (typeof raw === "number") {
    const str = String(raw);
    if (str === "3" || str === "12" || str === "16") {
      return str;
    }
  }
  return null;
}

/**
 * 合并后端/网页端返回的学期总览并注入自动推算的「下学期」候选，按预览优先级排序：
 * 下学期 -> 其他未来学期（升序）-> 本学期 -> 历史学期（降序）。
 */
export function buildPreviewTermCandidates(
  overview: ScheduleOverview | null,
  options?: { today?: Date; fallbackActiveTerm?: AcademicTermKey | null }
): PreviewTermCandidate[] {
  const today = options?.today ?? new Date();
  const currentTerm: AcademicTermKey = overview?.activeTerm
    ? {
        academicYear: overview.activeTerm[0],
        termCode: overview.activeTerm[1],
      }
    : options?.fallbackActiveTerm ?? inferCurrentTermByDate(today);
  const nextTerm = resolveNextTerm(currentTerm);

  const byKey = new Map<string, ScheduleTermSummary & { isCached: boolean }>();

  const summaries: ScheduleTermSummary[] =
    overview?.termSummaries && overview.termSummaries.length > 0
      ? overview.termSummaries
      : (overview?.terms ?? []).map(([academicYear, termCode, state]) => ({
          academicYear,
          termCode,
          semesterLabel: formatTermDisplayLabel(academicYear, termCode),
          state,
          courseCount: 0,
          unscheduledCount: 0,
          lastSyncedAt: null,
        }));

  for (const item of summaries) {
    const key = toTermKeyString(item);
    byKey.set(key, {
      ...item,
      semesterLabel: formatTermDisplayLabel(
        item.academicYear,
        item.termCode,
        item.semesterLabel
      ),
      isCached:
        Boolean(item.lastSyncedAt) ||
        item.courseCount > 0 ||
        item.unscheduledCount > 0 ||
        item.state === "ok" ||
        item.state === "kept" ||
        item.state === "empty" ||
        item.state === "cloud_replica",
    });
  }

  const nextKey = toTermKeyString(nextTerm);
  if (!byKey.has(nextKey)) {
    byKey.set(nextKey, {
      academicYear: nextTerm.academicYear,
      termCode: nextTerm.termCode,
      semesterLabel: formatTermDisplayLabel(
        nextTerm.academicYear,
        nextTerm.termCode
      ),
      state: null,
      courseCount: 0,
      unscheduledCount: 0,
      lastSyncedAt: null,
      isCached: false,
    });
  }

  const candidates: PreviewTermCandidate[] = Array.from(byKey.values()).map(
    (entry) => {
      const relation = classifyTermRelation(entry, currentTerm);
      return {
        key: toTermKeyString(entry),
        academicYear: entry.academicYear,
        termCode: entry.termCode,
        semesterLabel: entry.semesterLabel,
        shortLabel: formatTermShortLabel(entry.academicYear, entry.termCode),
        relation,
        state: entry.state,
        courseCount: entry.courseCount,
        unscheduledCount: entry.unscheduledCount,
        lastSyncedAt: entry.lastSyncedAt,
        isCached: entry.isCached,
      };
    }
  );

  const relationRank: Record<TermRelation, number> = {
    next: 0,
    future: 1,
    current: 2,
    past: 3,
  };

  candidates.sort((a, b) => {
    const rankDiff = relationRank[a.relation] - relationRank[b.relation];
    if (rankDiff !== 0) return rankDiff;
    if (a.relation === "past") {
      return termOrderValue(b) - termOrderValue(a);
    }
    return termOrderValue(a) - termOrderValue(b);
  });

  return candidates;
}

/**
 * 格式化学期选项文案，直观展示学期名称、与当前学期关系以及课程数/状态。
 */
export function formatPreviewTermOptionLabel(
  candidate: PreviewTermCandidate
): string {
  const tags: string[] = [];
  const relationTag = formatTermRelationBadge(candidate.relation);
  if (relationTag) tags.push(relationTag);

  const totalCount = candidate.courseCount + candidate.unscheduledCount;
  if (totalCount > 0) {
    tags.push(`${totalCount} 门`);
  } else if (candidate.state === "unavailable") {
    tags.push("暂未开放");
  } else if (candidate.state === "empty" || candidate.isCached) {
    tags.push("暂无排课");
  } else if (candidate.state === "failed") {
    tags.push("查询失败");
  } else {
    tags.push("待查询");
  }

  return `${candidate.shortLabel} · ${tags.join(" · ")}`;
}

function parseCreditNumber(raw: string | null | undefined): number | null {
  if (!raw) return null;
  const cleaned = raw.trim().replace(/学分$/, "").trim();
  if (!cleaned) return null;
  const value = Number.parseFloat(cleaned);
  return Number.isFinite(value) && value >= 0 ? value : null;
}

function normalizeCourseIdentityName(name: string): string {
  return name.trim().replace(/\s+/g, "").toLowerCase();
}

/**
 * 按课程号优先、课程名兜底去重统计学期排课量、总学分、最大周次及有课周次集合。
 */
export function computeScheduleTermStats(
  courses: readonly CourseItem[],
  unscheduledCourses: readonly UnscheduledCourseItem[],
  fallbackTotalWeeks?: number | null
): ScheduleTermStats {
  const seenKeys = new Set<string>();
  const seenNames = new Set<string>();
  const scheduledUniqueKeys = new Set<string>();
  let creditSum = 0;
  let hasAnyCredit = false;
  let maxCourseWeek = 0;
  const activeWeeks = new Set<number>();

  for (const course of courses) {
    const normalizedName = normalizeCourseIdentityName(course.name);
    const key = course.courseCode?.trim()
      ? `code:${course.courseCode.trim()}`
      : `name:${normalizedName}`;
    scheduledUniqueKeys.add(key);

    if (!seenKeys.has(key) && !seenNames.has(normalizedName)) {
      seenKeys.add(key);
      if (normalizedName) seenNames.add(normalizedName);
      const credit = parseCreditNumber(course.credits);
      if (credit !== null) {
        creditSum += credit;
        hasAnyCredit = true;
      }
    }

    for (const week of course.weeks) {
      if (week >= 1 && week <= 30) {
        activeWeeks.add(week);
        if (week > maxCourseWeek) maxCourseWeek = week;
      }
    }
  }

  // 若存在周次为空的课程（表示全学期生效或未解析周次），将其覆盖到基础总周数范围
  if (courses.some((course) => course.weeks.length === 0)) {
    const span = Math.max(1, fallbackTotalWeeks ?? 18, maxCourseWeek);
    for (let week = 1; week <= span; week += 1) {
      activeWeeks.add(week);
    }
  }

  for (const item of unscheduledCourses) {
    const normalizedName = normalizeCourseIdentityName(item.name);
    const key = `name:${normalizedName}`;
    if (!seenKeys.has(key) && !seenNames.has(normalizedName)) {
      seenKeys.add(key);
      if (normalizedName) seenNames.add(normalizedName);
      const credit = parseCreditNumber(item.credits);
      if (credit !== null) {
        creditSum += credit;
        hasAnyCredit = true;
      }
    }
  }

  const roundedCredits = hasAnyCredit ? Math.round(creditSum * 10) / 10 : null;
  const totalCreditsLabel =
    roundedCredits !== null
      ? Number.isInteger(roundedCredits)
        ? String(roundedCredits)
        : roundedCredits.toFixed(1)
      : null;

  return {
    uniqueCourseCount: seenKeys.size,
    scheduledUniqueCourseCount: scheduledUniqueKeys.size,
    scheduledBlockCount: courses.length,
    unscheduledCount: unscheduledCourses.length,
    totalCredits: roundedCredits,
    totalCreditsLabel,
    maxCourseWeek,
    activeWeeks,
  };
}

/**
 * 为周视图「全部周次」总览卡片生成超紧凑周次文本（如 `1-16周`、`2-14双`、`1-8,10-16周`）。
 */
export function formatCompactCourseWeeks(course: CourseItem): string | null {
  if (course.weeks.length > 0) {
    const sorted = Array.from(
      new Set(course.weeks.filter((w) => w >= 1 && w <= 30))
    ).sort((a, b) => a - b);

    if (sorted.length === 0) {
      return null;
    }
    if (sorted.length === 1) {
      return `${sorted[0]}周`;
    }
    if (sorted.length >= 3) {
      const step = sorted[1] - sorted[0];
      if (
        (step === 1 || step === 2) &&
        sorted.every((w, i) => i === 0 || w - sorted[i - 1] === step)
      ) {
        const first = sorted[0];
        const last = sorted[sorted.length - 1];
        if (step === 1) return `${first}-${last}周`;
        return first % 2 === 1 ? `${first}-${last}单` : `${first}-${last}双`;
      }
    }

    const segments: string[] = [];
    let start = sorted[0];
    let prev = sorted[0];
    for (let i = 1; i < sorted.length; i += 1) {
      const current = sorted[i];
      if (current === prev + 1) {
        prev = current;
      } else {
        segments.push(start === prev ? `${start}` : `${start}-${prev}`);
        start = current;
        prev = current;
      }
    }
    segments.push(start === prev ? `${start}` : `${start}-${prev}`);
    return `${segments.join(",")}周`;
  }

  const raw = course.weeksText?.trim();
  if (!raw) return null;
  return raw
    .replace(/周?\s*[（(]单[）)]/g, "单")
    .replace(/周?\s*[（(]双[）)]/g, "双")
    .replace(/，/g, ",");
}
