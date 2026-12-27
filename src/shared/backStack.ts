import type { AppRoute } from "../app/navigation";

interface BackLayerEntry {
  canDismiss: () => boolean;
  onBack: () => void;
  priority: number;
}

interface HistoryEntry {
  __superwzbcRoute: AppRoute;
  depth: number;
  isModal?: boolean;
}

const home: AppRoute = { tab: "home", toolboxFeature: null };
const modalLayers: BackLayerEntry[] = [];
const idleListeners = new Set<() => void>();
let route: AppRoute = home;
let routeDepth = 0;
let onRouteBack: ((next: AppRoute) => void) | null = null;
let traversing = false;
let traversingTimer: number | null = null;
let listenerBound = false;

function clearTraversingGuard(): void {
  if (traversingTimer !== null && typeof window !== "undefined") {
    window.clearTimeout(traversingTimer);
    traversingTimer = null;
  }
}

function getTopModalLayer(): BackLayerEntry | undefined {
  let best: BackLayerEntry | undefined;
  for (const entry of modalLayers) {
    if (!best || entry.priority >= best.priority) {
      best = entry;
    }
  }
  return best;
}

export function hasActiveModalLayers(): boolean {
  return modalLayers.length > 0;
}

export function onModalStackEmpty(listener: () => void): () => void {
  idleListeners.add(listener);
  return () => { idleListeners.delete(listener); };
}

function removeLayer(entry: BackLayerEntry): void {
  const index = modalLayers.indexOf(entry);
  if (index < 0) return;
  modalLayers.splice(index, 1);
  if (!modalLayers.length && idleListeners.size) {
    // 等同一轮中替换的弹窗注册完成，避免在两个对话框之间插入公告。
    queueMicrotask(() => {
      if (!modalLayers.length) idleListeners.forEach(listener => listener());
    });
  }
}

function isSameRoute(a: AppRoute, b: AppRoute): boolean {
  return (
    a.tab === b.tab &&
    a.toolboxFeature === b.toolboxFeature &&
    (a.accountSubPage ?? null) === (b.accountSubPage ?? null) &&
    (a.toolboxOrigin ?? null) === (b.toolboxOrigin ?? null)
  );
}

function resolveRouteDepth(targetRoute: AppRoute, candidateDepth?: number): number {
  if (targetRoute.tab === "home") return 0;
  if (targetRoute.tab === "toolbox" && targetRoute.toolboxFeature) {
    if (
      targetRoute.toolboxOrigin === "toolbox" ||
      targetRoute.toolboxOrigin === "account"
    ) {
      return 2;
    }
    if (
      targetRoute.toolboxOrigin === "pinned" ||
      targetRoute.toolboxOrigin === "home"
    ) {
      return 1;
    }
    return candidateDepth === 2 ? 2 : 1;
  }
  if (targetRoute.tab === "account" && targetRoute.accountSubPage) {
    return 2;
  }
  return 1;
}

// 主导航只占一层。从功能箱或个人中心进入二级详情时保留父级总览。
function syncHistory(): void {
  if (typeof window === "undefined" || traversing) return;
  const history = window.history;
  const current = history.state as unknown;
  const depth = routeDepth + modalLayers.length;
  const previous =
    current &&
    typeof current === "object" &&
    "__superwzbcRoute" in current &&
    typeof (current as HistoryEntry).depth === "number"
      ? (current as HistoryEntry).depth
      : 0;
  const target: HistoryEntry = {
    __superwzbcRoute: route,
    depth,
    isModal: modalLayers.length > 0,
  };

  try {
    if (previous > depth) {
      if (history.length <= previous - depth) {
        history.replaceState(target, "");
        return;
      }
      // go 是异步操作。完成前的连续点击只需同步最后一次选择。
      traversing = true;
      clearTraversingGuard();
      traversingTimer = window.setTimeout(() => {
        traversing = false;
        traversingTimer = null;
      }, 350);
      history.go(depth - previous);
      return;
    }
    if (previous === depth) {
      history.replaceState(target, "");
      return;
    }
    const parentRoute: AppRoute =
      route.toolboxOrigin === "account"
        ? { tab: "account", toolboxFeature: null, accountSubPage: "cloud-account" }
        : route.tab === "account"
          ? { tab: "account", toolboxFeature: null, accountSubPage: null }
          : { tab: "toolbox", toolboxFeature: null };
    for (let level = previous + 1; level <= depth; level++) {
      history.pushState({
        __superwzbcRoute: level < routeDepth ? parentRoute : route,
        depth: level,
        isModal: level > routeDepth,
      }, "");
    }
  } catch {
    // 受限 WebView 仍可通过页面按钮导航。
    clearTraversingGuard();
    traversing = false;
  }
}

function handlePopState(event: PopStateEvent): void {
  if (traversing) {
    clearTraversingGuard();
    traversing = false;
    syncHistory();
    return;
  }

  const top = getTopModalLayer();
  if (top) {
    if (top.canDismiss()) {
      removeLayer(top);
      top.onBack();
    }
    syncHistory();
    return;
  }

  const entry = event.state as HistoryEntry | null;
  if (entry?.isModal) {
    route = entry.__superwzbcRoute ?? home;
    routeDepth = resolveRouteDepth(route, routeDepth);
    onRouteBack?.(route);
    syncHistory();
    return;
  }

  route = entry?.__superwzbcRoute ?? home;
  routeDepth = entry?.depth ?? 0;
  onRouteBack?.(route);
}

function ensurePopStateListener(): void {
  if (listenerBound || typeof window === "undefined") return;
  listenerBound = true;
  window.addEventListener("popstate", handlePopState);
}

export function registerBackLayer(
  onBack: () => void,
  canDismiss: () => boolean = () => true,
  priority = 0
) {
  ensurePopStateListener();
  const entry: BackLayerEntry = { canDismiss, onBack, priority };
  modalLayers.push(entry);
  // 合并 React StrictMode 的重复挂载以及同一帧内的弹窗替换。
  queueMicrotask(syncHistory);

  return {
    isTop: () => getTopModalLayer() === entry,
    unregister() {
      removeLayer(entry);
      queueMicrotask(syncHistory);
    },
  };
}

export function setRouteBackHandler(handler: (next: AppRoute) => void): () => void {
  ensurePopStateListener();
  onRouteBack = handler;
  setRouteHistory(home);
  return () => {
    if (onRouteBack === handler) onRouteBack = null;
  };
}

export function setRouteHistory(next: AppRoute, fromToolbox = false): void {
  const nextDepth =
    next.tab === "home"
      ? 0
      : next.toolboxOrigin === "toolbox" ||
          next.toolboxOrigin === "account" ||
          (fromToolbox && Boolean(next.toolboxFeature)) ||
          (next.tab === "account" && Boolean(next.accountSubPage))
        ? 2
        : 1;
  if (isSameRoute(route, next) && routeDepth === nextDepth) {
    return;
  }
  route = next;
  routeDepth = nextDepth;
  syncHistory();
}
