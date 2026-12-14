import type { ToolboxFeatureId } from "../../app/navigation";

export interface ToolboxFeatureDescriptor {
  id: ToolboxFeatureId;
  title: string;
  description: string;
  sourceLabel: string;
}

/**
 * 功能箱注册表：后续新增校园工具时，仅需补充对应功能模块并在此注册。
 */
export const TOOLBOX_FEATURES: readonly ToolboxFeatureDescriptor[] = [
  {
    id: "schedule-editor",
    title: "课表管理",
    description: "设置开学周与作息时间，同步教务课表、手动添加课程及查看实践课",
    sourceLabel: "教务系统",
  },
  {
    id: "exams",
    title: "考试安排",
    description: "查看期末集中与分散考试的日期、考场地点与考核方式",
    sourceLabel: "教务系统",
  },
  {
    id: "electricity",
    title: "宿舍电费",
    description: "查看剩余电量、近 7 日均耗、预计可用天数与充值记录",
    sourceLabel: "智慧门户电控",
  },
  {
    id: "library-seat",
    title: "图书馆座位",
    description: "固定座位每日守座提醒、分楼层余座查询、预约与捡漏辅助",
    sourceLabel: "智慧门户图书馆",
  },
  {
    id: "tasks",
    title: "临近任务",
    description: "跟进学习通作业与考试，实时倒计时并支持按条目或课程忽略",
    sourceLabel: "学习通",
  },
];
