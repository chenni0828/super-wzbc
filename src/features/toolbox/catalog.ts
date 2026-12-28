import type { PinnableFeatureId } from "../../app/navigation";
import {
  isCapabilityEnabled,
  SCHOOL_MANIFEST,
  type SchoolCapabilities,
} from "../../platform/schoolConfig";

export type ToolboxGroupId = "study" | "life";

export interface ToolboxGroupDescriptor {
  id: ToolboxGroupId;
  label: string;
}

export interface ToolboxFeatureMeta {
  id: PinnableFeatureId;
  title: string;
  group: ToolboxGroupId;
  capability: keyof SchoolCapabilities;
  /** 保留定义但不渲染于入口行，详情页页脚按需呈现来源说明 */
  description: string;
  sourceLabel: string;
}

export const TOOLBOX_GROUPS: readonly ToolboxGroupDescriptor[] = [
  { id: "study", label: "学业" },
  { id: "life", label: "生活" },
];

export const ALL_TOOLBOX_FEATURE_METAS: readonly ToolboxFeatureMeta[] = [
  {
    id: "courses",
    title: "课程管理",
    group: "study",
    capability: "schedule",
    description: "查看教务排课、未排课实践课、管理本地课程与课表学期设置",
    sourceLabel: "教务系统",
  },
  {
    id: "exams",
    title: "考试",
    group: "study",
    capability: "exams",
    description: "查看期末集中与分散考试的日期、考场地点与考核方式",
    sourceLabel: "教务系统",
  },
  {
    id: "tasks",
    title: "任务",
    group: "study",
    capability: "tasks",
    description: "跟进学习通作业与考试，实时倒计时并支持忽略管理",
    sourceLabel: "学习通",
  },
  {
    id: "question-bank",
    title: "题库",
    group: "study",
    capability: "questionBank",
    description: "本地与云端刷题、背题、模拟考试、错题本与艾宾浩斯记忆曲线复习",
    sourceLabel: "题库",
  },
  {
    id: "electricity",
    title: "电费",
    group: "life",
    capability: "electricity",
    description: "查看剩余电量、近 7 日均耗、预计可用天数与充值记录",
    sourceLabel: SCHOOL_MANIFEST.electricity?.sourceLabel ?? "校园电控",
  },
  {
    id: "library-seat",
    title: "座位",
    group: "life",
    capability: "librarySeat",
    description: "固定座位每日考勤守座、分楼层余座查询与预约辅助",
    sourceLabel: SCHOOL_MANIFEST.librarySeat?.sourceLabel ?? "校园图书馆",
  },
  {
    id: "countdown",
    title: "倒计时",
    group: "life",
    capability: "countdown",
    description: "记录考试、放假、生日与纪念日等关键日子，支持正倒数与周期重复",
    sourceLabel: "本地与云同步",
  },
];

export function resolveEnabledToolboxFeatureMetas(
  capabilities?: Partial<SchoolCapabilities>
): readonly ToolboxFeatureMeta[] {
  if (!capabilities) {
    return ALL_TOOLBOX_FEATURE_METAS.filter((feature) =>
      isCapabilityEnabled(feature.capability)
    );
  }
  return ALL_TOOLBOX_FEATURE_METAS.filter(
    (feature) => capabilities[feature.capability] === true
  );
}

export function isToolboxFeatureEnabled(
  featureId: string | null | undefined,
  capabilities?: Partial<SchoolCapabilities>
): boolean {
  if (!featureId) return false;
  if (featureId === "schedule-editor" || featureId === "schedule-preview") {
    return capabilities
      ? capabilities.schedule === true
      : isCapabilityEnabled("schedule");
  }
  return resolveEnabledToolboxFeatureMetas(capabilities).some(
    (feature) => feature.id === featureId
  );
}
