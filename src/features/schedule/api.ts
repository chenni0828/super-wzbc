import type { ApiResponse } from "../../platform/contracts";
import { invokeBackend } from "../../platform/tauriBridge";
import type {
  CourseMutationInput,
  ScheduleQuery,
  ScheduleChange,
  ScheduleOverview,
  ScheduleSettings,
  ScheduleSnapshot,
  ScheduleSyncInput,
} from "./types";

function createEmptyScheduleSnapshot(): ScheduleSnapshot {
  return {
    academicYear: null,
    termCode: null,
    semesterLabel: null,
    semesterStartDate: null,
    currentWeek: null,
    totalWeeks: null,
    maxSections: 12,
    showWeekend: true,
    showNonCurrentWeek: false,
    morningSections: 4,
    afternoonSections: 4,
    eveningSections: 4,
    weekStartDay: 1,
    courses: [],
    unscheduledCourses: [],
    periodTimes: [],
    lastSyncedAt: null,
  };
}

export function createDefaultScheduleSettings(): ScheduleSettings {
  return {
    academicYear: null,
    termCode: null,
    semesterLabel: null,
    semesterStartDate: null,
    totalWeeks: 18,
    currentWeekOverride: null,
    showWeekend: true,
    showNonCurrentWeek: false,
    morningSections: 4,
    afternoonSections: 4,
    eveningSections: 4,
    weekStartDay: 1,
    uniformPeriodDuration: false,
    periodDurationMinutes: 45,
    periodTimes: [],
  };
}

export function getScheduleSnapshot(
  query: ScheduleQuery
): Promise<ApiResponse<ScheduleSnapshot>> {
  return invokeBackend<ScheduleSnapshot>(
    "schedule_get_snapshot",
    { query },
    () => ({
      ok: true,
      code: "EMPTY",
      message: "课表数据尚未同步，当前显示占位结构",
      data: createEmptyScheduleSnapshot(),
    })
  );
}

export function getScheduleSettings(): Promise<ApiResponse<ScheduleSettings>> {
  return invokeBackend<ScheduleSettings>(
    "schedule_get_settings",
    undefined,
    () => ({
      ok: true,
      code: "EMPTY",
      message: "尚未初始化当前学期时间轴参数",
      data: createDefaultScheduleSettings(),
    })
  );
}

export function saveScheduleSettings(
  settings: ScheduleSettings
): Promise<ApiResponse<ScheduleSettings>> {
  return invokeBackend<ScheduleSettings>(
    "schedule_save_settings",
    { settings },
    () => ({
      ok: false,
      code: "NOT_IMPLEMENTED",
      message: "学期时间轴保存接口已预留，待接入本地持久化存储",
      data: null,
    })
  );
}

export function upsertCourse(
  input: CourseMutationInput
): Promise<ApiResponse<boolean>> {
  return invokeBackend<boolean>(
    "schedule_upsert_course",
    { input },
    () => ({
      ok: false,
      code: "NOT_IMPLEMENTED",
      message: "课表写入接口已预留，待接入后端持久化存储",
      data: null,
    })
  );
}

export function deleteCourse(courseId: string): Promise<ApiResponse<boolean>> {
  return invokeBackend<boolean>(
    "schedule_delete_course",
    { courseId },
    () => ({
      ok: false,
      code: "NOT_IMPLEMENTED",
      message: "课表删除接口已预留，待接入后端持久化存储",
      data: null,
    })
  );
}

export function syncSchedule(
  input?: ScheduleSyncInput
): Promise<ApiResponse<ScheduleSnapshot>> {
  return invokeBackend<ScheduleSnapshot>(
    "schedule_sync",
    input ? { input } : undefined,
    () => ({
      ok: false,
      code: "NOT_IMPLEMENTED",
      message: "教务系统课表同步接口已预留，待接入 Cookie 会话与 kbList 解析服务",
      data: null,
    })
  );
}

export function scheduleOverview() {
  return invokeBackend<ScheduleOverview>("schedule_overview", undefined, () => ({
    ok: true, code: "EMPTY", message: "", data: { terms: [], changes: [] },
  }));
}

const unavailable = (): ApiResponse<never> => ({
  ok: false, code: "NOT_IMPLEMENTED", message: "请在客户端操作", data: null,
});

export function resolveChange({ id, year, term }: ScheduleChange, pair: [number, number] | null) {
  return invokeBackend<boolean>("schedule_resolve", { id, year, term, pair }, unavailable);
}

export function retrySchedule() {
  return invokeBackend<ScheduleSnapshot>("schedule_retry", undefined, unavailable);
}
