import type { AcademicTermCode } from "../schedule/types";

export interface ExamItem {
  id: string;
  /** 课程名称（kcmc） */
  courseName: string;
  /** 考试名称（ksmc，如 期末集中考试 / 信工-分散） */
  examName: string;
  /** 开考时间（ISO 8601 +08:00）；教务尚未公布时为 null */
  startsAt: string | null;
  /** 结束时间（ISO 8601 +08:00）；教务尚未公布时为 null */
  endsAt: string | null;
  /** 考试地点（cdmc） */
  location: string | null;
  /** 校区（cdxqmc / xqmc） */
  campus: string | null;
  /** 考试方式（ksfs，如 笔试/机考） */
  examMethod: string | null;
  /** 重修标记（cxbj） */
  retakeFlag: string | null;
  /** 课程号（kch） */
  courseCode: string | null;
  /** 教学班名称（jxbmc） */
  teachingClass: string | null;
  /** 开课学院（kkxy / jgmc） */
  college: string | null;
  /** 场地简称或考试编号等备注 */
  note: string | null;
}

export interface ExamsQuery {
  academicYear?: string | null;
  termCode?: AcademicTermCode | null;
  examTypeId?: string | null;
}

export interface ExamsListResponse {
  semesterLabel: string | null;
  items: ExamItem[];
  lastSyncedAt: string | null;
}
