import {
  PRIMARY_NAV_ITEMS,
  type PinnableFeatureId,
  type ShellNavItem,
} from "../../app/navigation";
import type { ViewportMode } from "../../platform/viewport";
import {
  ALL_TOOLBOX_FEATURE_METAS,
  resolveEnabledToolboxFeatureMetas,
  TOOLBOX_GROUPS,
  type ToolboxFeatureMeta,
} from "../toolbox/catalog";
import {
  MOBILE_PINNED_LIMIT,
  NAV_DESKTOP_PREF_KEY,
  NAV_MOBILE_PREF_KEY,
  NAVIGATION_LAYOUT_SCHEMA_VERSION,
  type DerivedNavigationLayout,
  type NavigationLayoutKind,
  type NavigationLayoutRawState,
  type NavigationPreferencesSnapshot,
  type StoredNavigationSlotState,
} from "./types";

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export function prefKeyForLayout(layout: NavigationLayoutKind): string {
  return layout === "mobile" ? NAV_MOBILE_PREF_KEY : NAV_DESKTOP_PREF_KEY;
}

export function layoutForPrefKey(prefKey: string): NavigationLayoutKind | null {
  if (prefKey === NAV_MOBILE_PREF_KEY) return "mobile";
  if (prefKey === NAV_DESKTOP_PREF_KEY) return "desktop";
  return null;
}

export function createUnsetNavigationSlot(): StoredNavigationSlotState {
  return {
    state: "unset",
    pinned: [],
    revision: 0,
    updatedAt: null,
    unsupportedVersion: null,
  };
}

export function createEmptyNavigationPreferencesSnapshot(
  ownerSpaceId = "local"
): NavigationPreferencesSnapshot {
  return {
    ownerSpaceId,
    mobile: createUnsetNavigationSlot(),
    desktop: createUnsetNavigationSlot(),
  };
}

/**
 * 解析存储在 `preferences` 下的单个布局值。
 * 区分：缺键（unset）、有效（valid）、更高版本（unsupported）、损坏（corrupt）。
 * 解析过程不丢弃未知/禁用项，也不产生任何写回。
 */
export function parseStoredNavigationValue(raw: unknown): {
  state: NavigationLayoutRawState;
  pinned: string[];
  unsupportedVersion: number | null;
} {
  if (raw === undefined) {
    return { state: "unset", pinned: [], unsupportedVersion: null };
  }
  if (!isPlainObject(raw)) {
    return { state: "corrupt", pinned: [], unsupportedVersion: null };
  }

  const versionCandidate =
    raw.schemaVersion !== undefined ? raw.schemaVersion : raw.version;
  if (versionCandidate !== undefined) {
    if (
      typeof versionCandidate !== "number" ||
      !Number.isInteger(versionCandidate) ||
      versionCandidate < 1
    ) {
      return { state: "corrupt", pinned: [], unsupportedVersion: null };
    }
    if (versionCandidate > NAVIGATION_LAYOUT_SCHEMA_VERSION) {
      const fallbackPinned = Array.isArray(raw.pinned)
        ? raw.pinned.filter((item): item is string => typeof item === "string")
        : [];
      return {
        state: "unsupported",
        pinned: fallbackPinned,
        unsupportedVersion: versionCandidate,
      };
    }
  }

  if (!Array.isArray(raw.pinned)) {
    return { state: "corrupt", pinned: [], unsupportedVersion: null };
  }
  if (!raw.pinned.every((item) => typeof item === "string")) {
    return { state: "corrupt", pinned: [], unsupportedVersion: null };
  }

  return {
    state: "valid",
    pinned: raw.pinned.slice(),
    unsupportedVersion: null,
  };
}

export function isValidNavigationPreferencePayload(raw: unknown): boolean {
  const parsed = parseStoredNavigationValue(raw);
  return parsed.state === "valid" || parsed.state === "unsupported";
}

/**
 * 过滤掉未知、禁用或不可固定项，按首次出现去重，并按当前容量截取。
 */
export function normalizePinnedForRegistry(
  rawIds: readonly string[],
  enabledFeatures: readonly ToolboxFeatureMeta[],
  capacity: number
): PinnableFeatureId[] {
  const maxItems = Math.max(0, capacity);
  if (maxItems === 0 || rawIds.length === 0) return [];
  const allowed = new Set<string>(enabledFeatures.map((item) => item.id));
  const out: PinnableFeatureId[] = [];
  const seen = new Set<string>();
  for (const id of rawIds) {
    if (!allowed.has(id) || seen.has(id)) continue;
    seen.add(id);
    out.push(id as PinnableFeatureId);
    if (out.length >= maxItems) break;
  }
  return out;
}

/**
 * 纯函数：结合已保存布局、视口宽度模式与当前学校可用功能注册表，
 * 推导主导航条目与「功能」页剩余分组。绝不触发任何写操作。
 */
export function deriveNavigationLayout(
  snapshot: NavigationPreferencesSnapshot,
  viewport: ViewportMode,
  enabledFeatures: readonly ToolboxFeatureMeta[] = resolveEnabledToolboxFeatureMetas()
): DerivedNavigationLayout {
  const layout: NavigationLayoutKind = viewport;
  const otherLayout: NavigationLayoutKind =
    layout === "mobile" ? "desktop" : "mobile";
  const capacity =
    layout === "mobile" ? MOBILE_PINNED_LIMIT : enabledFeatures.length;

  const currentSlot = snapshot[layout];
  const otherSlot = snapshot[otherLayout];

  let displayedPinned: PinnableFeatureId[] = [];
  let borrowedFrom: NavigationLayoutKind | null = null;
  let hasUnsupportedVersion = false;
  let hasCorruptData = false;

  if (currentSlot.state === "valid") {
    displayedPinned = normalizePinnedForRegistry(
      currentSlot.pinned,
      enabledFeatures,
      capacity
    );
  } else if (currentSlot.state === "unset") {
    if (otherSlot.state === "valid" || otherSlot.state === "unsupported") {
      const borrowed = normalizePinnedForRegistry(
        otherSlot.pinned,
        enabledFeatures,
        capacity
      );
      if (borrowed.length > 0) {
        displayedPinned = borrowed;
        borrowedFrom = otherLayout;
      }
    }
  } else if (currentSlot.state === "unsupported") {
    hasUnsupportedVersion = true;
    displayedPinned = normalizePinnedForRegistry(
      currentSlot.pinned,
      enabledFeatures,
      capacity
    );
  } else {
    hasCorruptData = true;
  }

  const featureById = new Map<PinnableFeatureId, ToolboxFeatureMeta>(
    enabledFeatures.map((item) => [item.id, item])
  );

  const homeItem = PRIMARY_NAV_ITEMS[0];
  const toolboxItem = PRIMARY_NAV_ITEMS[1];
  const accountItem = PRIMARY_NAV_ITEMS[2];

  const navItems: ShellNavItem[] = [
    { kind: "fixed", id: homeItem.id, label: homeItem.label },
    { kind: "fixed", id: toolboxItem.id, label: toolboxItem.label },
    ...displayedPinned.map((id) => ({
      kind: "feature" as const,
      id,
      label: featureById.get(id)?.title ?? id,
    })),
    { kind: "fixed", id: accountItem.id, label: accountItem.label },
  ];

  const displayedSet = new Set<string>(displayedPinned);
  const remainingGroups = TOOLBOX_GROUPS.map((group) => ({
    id: group.id,
    label: group.label,
    items: enabledFeatures.filter(
      (item) => item.group === group.id && !displayedSet.has(item.id)
    ),
  })).filter((group) => group.items.length > 0);

  return {
    layout,
    capacity,
    displayedPinned,
    navItems,
    remainingGroups,
    borrowedFrom,
    hasUnsupportedVersion,
    hasCorruptData,
  };
}

/**
 * 将导航布局列表转为人类可读的中文摘要，供备份预览与冲突对比使用。
 */
export function formatNavigationPinnedSummary(
  pinned: readonly string[] | null | undefined,
  catalog: readonly ToolboxFeatureMeta[] = ALL_TOOLBOX_FEATURE_METAS
): string {
  if (pinned == null) return "未单独配置";
  if (pinned.length === 0) return "默认布局（首页、功能、个人中心）";
  const titles = new Map<string, string>(
    catalog.map((item) => [item.id, item.title])
  );
  return pinned.map((id) => titles.get(id) ?? id).join("、");
}
