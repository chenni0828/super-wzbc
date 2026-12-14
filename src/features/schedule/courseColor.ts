export const COURSE_COLOR_COUNT = 8;

export type CourseColorIndex = 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7;

/**
 * 规范化课程名后计算稳定 FNV-1a 32 位哈希并映射到 0..7 色号。
 * 去除首尾空白与末尾括号后缀（如「数据结构（实验）」与「数据结构」保持同一色相）。
 */
export function getCourseColorIndex(courseName: string): CourseColorIndex {
  const trimmed = courseName.trim();
  const normalized = trimmed
    .replace(/[（(][^）)]*[）)]\s*$/, "")
    .replace(/\s+/g, "")
    .toLowerCase();
  const key = normalized || trimmed.toLowerCase();

  let hash = 0x811c9dc5;
  for (let i = 0; i < key.length; i += 1) {
    hash ^= key.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return ((hash >>> 0) % COURSE_COLOR_COUNT) as CourseColorIndex;
}
