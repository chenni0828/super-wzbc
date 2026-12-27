import type { PinnableFeatureId, ShellNavItem } from "../../app/navigation";
import type {
  ToolboxFeatureMeta,
  ToolboxGroupId,
} from "../toolbox/catalog";

export const NAV_MOBILE_PREF_KEY = "navigationMobileV1";
export const NAV_DESKTOP_PREF_KEY = "navigationDesktopV1";
export const MOBILE_PINNED_LIMIT = 2;
export const NAVIGATION_LAYOUT_SCHEMA_VERSION = 1;

export type NavigationLayoutKind = "mobile" | "desktop";

export type NavigationLayoutRawState =
  | "unset"
  | "valid"
  | "unsupported"
  | "corrupt";

export interface StoredNavigationSlotState {
  state: NavigationLayoutRawState;
  pinned: string[];
  revision: number;
  updatedAt: string | null;
  unsupportedVersion?: number | null;
}

export interface NavigationPreferencesSnapshot {
  ownerSpaceId: string;
  mobile: StoredNavigationSlotState;
  desktop: StoredNavigationSlotState;
}

export interface SaveNavigationLayoutInput {
  layout: NavigationLayoutKind;
  pinned: PinnableFeatureId[];
  expectedOwnerSpaceId?: string;
  expectedRevision?: number;
}

export interface DerivedNavigationGroup {
  id: ToolboxGroupId;
  label: string;
  items: ToolboxFeatureMeta[];
}

export interface DerivedNavigationLayout {
  layout: NavigationLayoutKind;
  capacity: number;
  displayedPinned: PinnableFeatureId[];
  navItems: ShellNavItem[];
  remainingGroups: DerivedNavigationGroup[];
  borrowedFrom: NavigationLayoutKind | null;
  hasUnsupportedVersion: boolean;
  hasCorruptData: boolean;
}
