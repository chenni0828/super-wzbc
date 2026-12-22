export type NavTabId = "home" | "toolbox" | "account";

export type ToolboxFeatureId =
  | "courses"
  | "schedule-editor"
  | "exams"
  | "electricity"
  | "library-seat"
  | "tasks"
  | "question-bank"
  | "countdown";

export interface AppRoute {
  tab: NavTabId;
  toolboxFeature: ToolboxFeatureId | null;
}

export interface NavItemDescriptor {
  id: NavTabId;
  label: string;
}

export const PRIMARY_NAV_ITEMS: readonly NavItemDescriptor[] = [
  { id: "home", label: "首页" },
  { id: "toolbox", label: "功能" },
  { id: "account", label: "个人中心" },
];
