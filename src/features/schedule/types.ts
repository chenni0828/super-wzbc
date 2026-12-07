export type ScheduleViewMode = "day" | "week" | "month";

export type AcademicTermCode = "3" | "12" | "16";

export interface PeriodTimeSlot {
  section: number;
  startTime: string;
  endTime: string;
}

export interface CourseItem {
  id: string;
  name: string;
  teacher: string | null;
  location: string | null;
  /** 校区名称（kbList[].xqmc） */
  campus: string | null;
  /** 课程号（kbList[].kch） */
  courseCode: string | null;
  /** 课程标记符号（kbList[].xslxbj，如 ★/☆/〇/■/◆） */
  courseMark: string | null;
  /** 课程标记图例名称（xsbjList，如 讲课/实验/上机） */
  courseMarkLabel: string | null;
  /** 学分（kbList[].xf） */
  credits: string | null;
  /** 课程性质（kbList[].kcxz） */
  courseNature: string | null;
  /** 教学班名称（kbList[].jxbmc） */
  teachingClass: string | null;
  /** 1 = 周一 ... 7 = 周日 */
  weekday: number;
  /** 起始节次 (1..20) */
  startSection: number;
  /** 结束节次 (1..20) */
  endSection: number;
  weeks: number[];
  /** 原始周数表达式（kbList[].zcd） */
  weeksText: string | null;
  note: string | null;
}

/** 教务 sjkList 未排课 / 实践课程（无固定星期节次） */
export interface UnscheduledCourseItem {
  id: string;
  name: string;
  teacher: string | null;
  weeksText: string | null;
  credits: string | null;
  campus: string | null;
  category: string | null;
  description: string | null;
}

export interface ScheduleSettings {
  academicYear: string | null;
  termCode: AcademicTermCode | null;
  semesterLabel: string | null;
  semesterStartDate: string | null;
  totalWeeks: number;
  currentWeekOverride: number | null;
  maxSections: number;
  defaultCampus: string | null;
  showUnscheduledCourses: boolean;
  periodTimes: PeriodTimeSlot[];
}

export interface ScheduleQuery {
  view: ScheduleViewMode;
  anchorDate: string;
}

export interface ScheduleSyncInput {
  academicYear?: string | null;
  termCode?: AcademicTermCode | null;
}

export interface ScheduleSnapshot {
  academicYear: string | null;
  termCode: AcademicTermCode | null;
  semesterLabel: string | null;
  semesterStartDate: string | null;
  currentWeek: number | null;
  totalWeeks: number | null;
  maxSections: number;
  courses: CourseItem[];
  unscheduledCourses: UnscheduledCourseItem[];
  periodTimes: PeriodTimeSlot[];
  lastSyncedAt: string | null;
}

export interface CourseMutationInput {
  id?: string | null;
  name: string;
  teacher?: string | null;
  location?: string | null;
  campus?: string | null;
  courseMark?: string | null;
  weekday: number;
  startSection: number;
  endSection: number;
  weeks: number[];
  note?: string | null;
}

export const TERM_CODE_OPTIONS: readonly {
  code: AcademicTermCode;
  label: string;
}[] = [
  { code: "3", label: "第 1 学期" },
  { code: "12", label: "第 2 学期" },
  { code: "16", label: "第 3 学期" },
];
