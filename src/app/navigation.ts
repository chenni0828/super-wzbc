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

export type AccountSubPageId =
  | "sync-settings"
  | "cloud-account"
  | "backup-restore"
  | "sync-conflicts"
  | "mcp-access";

export interface AppRoute {
  tab: NavTabId;
  toolboxFeature: ToolboxFeatureId | null;
  accountSubPage?: AccountSubPageId | null;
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
