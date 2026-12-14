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
    description: "配置学期时间轴、同步教务课表、手工录入并查看未排课实践课",
    sourceLabel: "教务系统",
  },
  {
    id: "exams",
    title: "考试安排",
    description: "查询教务期末集中考试与分散考试的日期、考场地点与考试方式",
    sourceLabel: "教务系统",
  },
  {
    id: "electricity",
    title: "宿舍电费",
    description: "查看剩余电量、近 7 日均耗、预计可用天数与独立人民币充值记录",
    sourceLabel: "智慧门户电控",
  },
  {
    id: "library-seat",
    title: "图书馆座位",
    description: "固定专座考勤守座、分楼层余座查询、安全预约与受控半自动辅助",
    sourceLabel: "智慧门户图书馆",
  },
  {
    id: "tasks",
    title: "临近任务",
    description: "跟进学习通临近待办与完整课程作业考试，基于绝对时间计算倒计时",
    sourceLabel: "学习通",
  },
];
