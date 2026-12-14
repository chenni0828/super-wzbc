import type { ToolboxFeatureId } from "../../app/navigation";
import type { EntryStatus } from "../../shared/entryStatus";
import { useElectricityEntryStatus } from "../electricity";
import { useExamsEntryStatus } from "../exams";
import { useLibrarySeatEntryStatus } from "../library-seat";
import {
  useScheduleEntryStatus,
  useScheduleSettingsEntryStatus,
} from "../schedule";
import { useTasksEntryStatus } from "../tasks";

export type ToolboxGroupId = "study" | "life" | "settings";

export interface ToolboxGroupDescriptor {
  id: ToolboxGroupId;
  label: string;
}

export interface ToolboxFeatureDescriptor {
  id: ToolboxFeatureId;
  title: string;
  group: ToolboxGroupId;
  useEntryStatus: (refreshKey?: number) => EntryStatus | null;
  /** 保留定义但不渲染于入口行，详情页页脚按需呈现来源说明 */
  description: string;
  sourceLabel: string;
}

export const TOOLBOX_GROUPS: readonly ToolboxGroupDescriptor[] = [
  { id: "study", label: "学业" },
  { id: "life", label: "生活" },
  { id: "settings", label: "设置" },
];

export const TOOLBOX_FEATURES: readonly ToolboxFeatureDescriptor[] = [
  {
    id: "courses",
    title: "课程管理",
    group: "study",
    useEntryStatus: useScheduleEntryStatus,
    description: "查看教务排课、未排课实践课并管理本地自建课程",
    sourceLabel: "教务系统",
  },
  {
    id: "exams",
    title: "考试",
    group: "study",
    useEntryStatus: useExamsEntryStatus,
    description: "查看期末集中与分散考试的日期、考场地点与考核方式",
    sourceLabel: "教务系统",
  },
  {
    id: "tasks",
    title: "任务",
    group: "study",
    useEntryStatus: useTasksEntryStatus,
    description: "跟进学习通作业与考试，实时倒计时并支持忽略管理",
    sourceLabel: "学习通",
  },
  {
    id: "electricity",
    title: "电费",
    group: "life",
    useEntryStatus: useElectricityEntryStatus,
    description: "查看剩余电量、近 7 日均耗、预计可用天数与充值记录",
    sourceLabel: "智慧门户电控",
  },
  {
    id: "library-seat",
    title: "座位",
    group: "life",
    useEntryStatus: useLibrarySeatEntryStatus,
    description: "固定座位每日考勤守座、分楼层余座查询与预约辅助",
    sourceLabel: "智慧门户图书馆",
  },
  {
    id: "schedule-editor",
    title: "课表与学期设置",
    group: "settings",
    useEntryStatus: useScheduleSettingsEntryStatus,
    description: "配置开学日期、周次、周末显示、节数与上下课时间",
    sourceLabel: "教务系统",
  },
];
