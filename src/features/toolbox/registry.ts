import type { ToolboxFeatureId } from "../../app/navigation";
import {
  isCapabilityEnabled,
  SCHOOL_MANIFEST,
  type SchoolCapabilities,
} from "../../platform/schoolConfig";
import type { EntryStatus } from "../../shared/entryStatus";
import { useCountdownEntryStatus } from "../countdown";
import { useElectricityEntryStatus } from "../electricity";
import { useExamsEntryStatus } from "../exams";
import { useLibrarySeatEntryStatus } from "../library-seat";
import { useQuestionBankEntryStatus } from "../question-bank";
import { useScheduleEntryStatus } from "../schedule";
import { useTasksEntryStatus } from "../tasks";

export type ToolboxGroupId = "study" | "life";

export interface ToolboxGroupDescriptor {
  id: ToolboxGroupId;
  label: string;
}

export interface ToolboxFeatureDescriptor {
  id: ToolboxFeatureId;
  title: string;
  group: ToolboxGroupId;
  capability: keyof SchoolCapabilities;
  useEntryStatus: (refreshKey?: number) => EntryStatus | null;
  /** 保留定义但不渲染于入口行，详情页页脚按需呈现来源说明 */
  description: string;
  sourceLabel: string;
}

export const TOOLBOX_GROUPS: readonly ToolboxGroupDescriptor[] = [
  { id: "study", label: "学业" },
  { id: "life", label: "生活" },
];

const ALL_TOOLBOX_FEATURES: readonly ToolboxFeatureDescriptor[] = [
  {
    id: "courses",
    title: "课程管理",
    group: "study",
    capability: "schedule",
    useEntryStatus: useScheduleEntryStatus,
    description: "查看教务排课、未排课实践课、管理本地课程与课表学期设置",
    sourceLabel: "教务系统",
  },
  {
    id: "exams",
    title: "考试",
    group: "study",
    capability: "exams",
    useEntryStatus: useExamsEntryStatus,
    description: "查看期末集中与分散考试的日期、考场地点与考核方式",
    sourceLabel: "教务系统",
  },
  {
    id: "tasks",
    title: "任务",
    group: "study",
    capability: "tasks",
    useEntryStatus: useTasksEntryStatus,
    description: "跟进学习通作业与考试，实时倒计时并支持忽略管理",
    sourceLabel: "学习通",
  },
  {
    id: "question-bank",
    title: "题库",
    group: "study",
    capability: "questionBank",
    useEntryStatus: useQuestionBankEntryStatus,
    description: "本地与云端刷题、背题、模拟考试、错题本与艾宾浩斯记忆曲线复习",
    sourceLabel: "题库",
  },
  {
    id: "electricity",
    title: "电费",
    group: "life",
    capability: "electricity",
    useEntryStatus: useElectricityEntryStatus,
    description: "查看剩余电量、近 7 日均耗、预计可用天数与充值记录",
    sourceLabel: SCHOOL_MANIFEST.electricity?.sourceLabel ?? "校园电控",
  },
  {
    id: "library-seat",
    title: "座位",
    group: "life",
    capability: "librarySeat",
    useEntryStatus: useLibrarySeatEntryStatus,
    description: "固定座位每日考勤守座、分楼层余座查询与预约辅助",
    sourceLabel: SCHOOL_MANIFEST.librarySeat?.sourceLabel ?? "校园图书馆",
  },
  {
    id: "countdown",
    title: "倒计时",
    group: "life",
    capability: "countdown",
    useEntryStatus: useCountdownEntryStatus,
    description: "记录考试、放假、生日与纪念日等关键日子，支持正倒数与周期重复",
    sourceLabel: "本地与云同步",
  },
];

/** 按学校能力开关自动裁剪功能箱条目，避免外校接入时出现无接口空模块。 */
export const TOOLBOX_FEATURES: readonly ToolboxFeatureDescriptor[] =
  ALL_TOOLBOX_FEATURES.filter((feature) =>
    isCapabilityEnabled(feature.capability)
  );
