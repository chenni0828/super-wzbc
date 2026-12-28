export type ScheduleViewMode = "day" | "week" | "month";

export type AcademicTermCode = "3" | "12" | "16";

/** 每周起始日：1 = 周一，7 = 周日 */
export type WeekStartDay = 1 | 7;

export interface PeriodTimeSlot {
  section: number;
  startTime: string;
  endTime: string;
}

/** 常用高校标准 12 节参考作息模板（仅在用户主动点击「一键填充参考作息」时写入，不作为未配置时的假数据） */
export const PRESET_PERIOD_TIMES: readonly PeriodTimeSlot[] = [
  { section: 1, startTime: "08:10", endTime: "08:55" },
  { section: 2, startTime: "09:05", endTime: "09:50" },
  { section: 3, startTime: "10:10", endTime: "10:55" },
  { section: 4, startTime: "11:05", endTime: "11:50" },
  { section: 5, startTime: "13:30", endTime: "14:15" },
  { section: 6, startTime: "14:25", endTime: "15:10" },
  { section: 7, startTime: "15:30", endTime: "16:15" },
  { section: 8, startTime: "16:25", endTime: "17:10" },
  { section: 9, startTime: "18:20", endTime: "19:05" },
  { section: 10, startTime: "19:10", endTime: "19:55" },
  { section: 11, startTime: "20:00", endTime: "20:45" },
  { section: 12, startTime: "20:50", endTime: "21:35" },
];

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
  showWeekend: boolean;
  showNonCurrentWeek: boolean;
  morningSections: number;
  afternoonSections: number;
  eveningSections: number;
  weekStartDay: WeekStartDay;
  uniformPeriodDuration: boolean;
  periodDurationMinutes: number;
  periodTimes: PeriodTimeSlot[];
}

export interface ScheduleQuery {
  academicYear?: string;
  termCode?: AcademicTermCode;
  view: ScheduleViewMode;
  anchorDate: string;
}

export interface ScheduleSyncInput {
  academicYear?: string | null;
  termCode?: AcademicTermCode | null;
}

export interface ScheduleSnapshot {
  status?: string | null;
  academicYear: string | null;
  termCode: AcademicTermCode | null;
  semesterLabel: string | null;
  semesterStartDate: string | null;
  currentWeek: number | null;
  totalWeeks: number | null;
  maxSections: number;
  showWeekend: boolean;
  showNonCurrentWeek: boolean;
  morningSections: number;
  afternoonSections: number;
  eveningSections: number;
  weekStartDay: WeekStartDay;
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

export type ScheduleRow = CourseItem | UnscheduledCourseItem;

export interface ScheduleChange {
  id: number;
  year: string;
  term: AcademicTermCode;
  before: ScheduleRow[];
  after: ScheduleRow[];
}

export interface ScheduleTermSummary {
  academicYear: string;
  termCode: AcademicTermCode;
  semesterLabel: string;
  state: string | null;
  courseCount: number;
  unscheduledCount: number;
  lastSyncedAt: string | null;
}

export interface ScheduleOverview {
  activeTerm?: [string, AcademicTermCode];
  terms: [string, AcademicTermCode, string | null][];
  termSummaries?: ScheduleTermSummary[];
  changes: ScheduleChange[];
  progress?: {
    running: boolean;
    done: number;
    total: number;
    added: number;
    discovery: boolean;
    failures: [string, AcademicTermCode, string][];
  };
}
