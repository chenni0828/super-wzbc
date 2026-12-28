export type NavTabId = "home" | "toolbox" | "account";

export type ToolboxFeatureId =
  | "courses"
  | "schedule-editor"
  | "schedule-preview"
  | "exams"
  | "electricity"
  | "library-seat"
  | "tasks"
  | "question-bank"
  | "countdown";

export type PinnableFeatureId = Exclude<
  ToolboxFeatureId,
  "schedule-editor" | "schedule-preview"
>;

export type ToolboxEntryOrigin = "pinned" | "toolbox" | "home" | "account";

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
  toolboxOrigin?: ToolboxEntryOrigin | null;
}

export interface NavItemDescriptor {
  id: NavTabId;
  label: string;
}

export type ShellNavItem =
  | { kind: "fixed"; id: NavTabId; label: string }
  | { kind: "feature"; id: PinnableFeatureId; label: string };

export const PRIMARY_NAV_ITEMS: readonly NavItemDescriptor[] = [
  { id: "home", label: "首页" },
  { id: "toolbox", label: "功能" },
  { id: "account", label: "个人中心" },
];

export const DEFAULT_SHELL_NAV_ITEMS: readonly ShellNavItem[] =
  PRIMARY_NAV_ITEMS.map((item) => ({
    kind: "fixed",
    id: item.id,
    label: item.label,
  }));
