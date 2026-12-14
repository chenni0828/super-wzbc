import type { AppRoute } from "../app/navigation";

interface BackLayerEntry {
  canDismiss: () => boolean;
  onBack: () => void;
}

interface HistoryEntry {
  __superwzbcRoute: AppRoute;
  depth: number;
}

const home: AppRoute = { tab: "home", toolboxFeature: null };
const modalLayers: BackLayerEntry[] = [];
let route: AppRoute = home;
let routeDepth = 0;
let onRouteBack: ((next: AppRoute) => void) | null = null;
let traversing = false;
let listenerBound = false;

// 主导航只占一层。从功能箱进入详情时保留总览，从首页直达时直接返回首页。
function syncHistory(): void {
  if (typeof window === "undefined" || traversing) return;
  const history = window.history;
  const current = history.state as HistoryEntry | null;
  const depth = routeDepth + modalLayers.length;
  const previous = current?.depth ?? 0;
  const target: HistoryEntry = { __superwzbcRoute: route, depth };

  try {
    if (previous > depth) {
      // go 是异步操作。完成前的连续点击只需同步最后一次选择。
      traversing = true;
      history.go(depth - previous);
      return;
    }
    if (previous === depth) {
      history.replaceState(target, "");
      return;
    }
    for (let level = previous + 1; level <= depth; level++) {
      history.pushState({
        __superwzbcRoute: level < routeDepth ? { tab: "toolbox", toolboxFeature: null } : route,
        depth: level,
      }, "");
    }
  } catch {
    // 受限 WebView 仍可通过页面按钮导航。
    traversing = false;
  }
}

function handlePopState(event: PopStateEvent): void {
  if (traversing) {
    traversing = false;
    syncHistory();
    return;
  }

  const top = modalLayers.at(-1);
  if (top) {
    if (top.canDismiss()) {
      modalLayers.pop();
      top.onBack();
    }
    syncHistory();
    return;
  }

  const entry = event.state as HistoryEntry | null;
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
  canDismiss: () => boolean = () => true
) {
  ensurePopStateListener();
  const entry = { canDismiss, onBack };
  modalLayers.push(entry);
  // 合并 React StrictMode 的重复挂载以及同一帧内的弹窗替换。
  queueMicrotask(syncHistory);

  return {
    isTop: () => modalLayers.at(-1) === entry,
    unregister() {
      const index = modalLayers.indexOf(entry);
      if (index < 0) return;
      modalLayers.splice(index, 1);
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
  route = next;
  routeDepth = next.tab === "home" ? 0 : fromToolbox && next.toolboxFeature ? 2 : 1;
  syncHistory();
}
