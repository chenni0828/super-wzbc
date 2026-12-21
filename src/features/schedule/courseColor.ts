import type { CourseItem } from "./types";

export const COURSE_COLOR_COUNT = 8;

export type CourseColorIndex = 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7;

export type CourseColorSeed = Pick<
  CourseItem,
  "name" | "weekday" | "startSection" | "endSection"
>;

/**
 * 规范化课程名：去除首尾空白、末尾中英文括号后缀与中间空白并转小写，
 * 使「数据结构」与「数据结构（实验）」始终归为同一色号键。
 */
export function normalizeCourseColorKey(courseName: string): string {
  const trimmed = courseName.trim();
  const normalized = trimmed
    .replace(/[（(][^）)]*[）)]\s*$/, "")
    .replace(/\s+/g, "")
    .toLowerCase();
  return normalized || trimmed.toLowerCase();
}

/**
 * 规范化课程名后计算稳定 FNV-1a 32 位哈希并映射到 0..7 色号（无上下文映射表时的兜底实现）。
 */
export function getCourseColorIndex(courseName: string): CourseColorIndex {
  const key = normalizeCourseColorKey(courseName);

  let hash = 0x811c9dc5;
  for (let i = 0; i < key.length; i += 1) {
    hash ^= key.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return ((hash >>> 0) % COURSE_COLOR_COUNT) as CourseColorIndex;
}

/**
 * 按整学期课表阅读顺序（星期 -> 起始节次 -> 结束节次 -> 规范化课程名）对去重课程依次分配 0..7 色号：
 * - 8 门不同课程以内保证 0 撞色；
 * - 超过 8 门循环复用时，同色课程在周视图上间距最大；
 * - 同一门课的不同时段或同名括号变体（如实验课）共享同一色号。
 */
export function buildCourseColorMap(
  courses: readonly CourseColorSeed[]
): Map<string, CourseColorIndex> {
  const map = new Map<string, CourseColorIndex>();
  if (courses.length === 0) return map;

  const ordered = [...courses].sort((a, b) => {
    if (a.weekday !== b.weekday) return a.weekday - b.weekday;
    if (a.startSection !== b.startSection) {
      return a.startSection - b.startSection;
    }
    if (a.endSection !== b.endSection) return a.endSection - b.endSection;
    return normalizeCourseColorKey(a.name).localeCompare(
      normalizeCourseColorKey(b.name),
      "zh-CN"
    );
  });

  let nextIndex = 0;
  for (const course of ordered) {
    const key = normalizeCourseColorKey(course.name);
    if (!key || map.has(key)) continue;
    map.set(key, (nextIndex % COURSE_COLOR_COUNT) as CourseColorIndex);
    nextIndex += 1;
  }

  return map;
}

/**
 * 优先从整学期顺序配色表中读取色号；若未提供映射表或未命中则回退到哈希色号。
 */
export function resolveCourseColorIndex(
  courseName: string,
  colorMap?: ReadonlyMap<string, CourseColorIndex>
): CourseColorIndex {
  if (colorMap && colorMap.size > 0) {
    const mapped = colorMap.get(normalizeCourseColorKey(courseName));
    if (mapped !== undefined) {
      return mapped;
    }
  }
  return getCourseColorIndex(courseName);
}
