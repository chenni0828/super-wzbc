import { useCallback, useEffect, useState } from "react";
import {
  AccountPage,
  SyncProgressToast,
  useAccountSync,
} from "../features/account";
import { useScheduleRefresh } from "../features/schedule/useScheduleRefresh";
import { HomePage } from "../features/home";
import { ToolboxPage } from "../features/toolbox";
import { UpdateModal, useUpdater } from "../features/updater";
import { useNativeSafeAreaInsets } from "../platform/safeArea";
import { useViewportMode } from "../platform/viewport";
import { setRouteBackHandler, setRouteHistory } from "../shared/backStack";
import { AppShell } from "./AppShell";
import { ErrorBoundary } from "./ErrorBoundary";
import type { AppRoute, NavTabId, ToolboxFeatureId } from "./navigation";
import { useThemePreference } from "./theme";

function scrollMainToTop() {
  if (typeof document === "undefined") return;
  const main = document.querySelector<HTMLElement>(".app-shell__main");
  if (main) {
    main.scrollTop = 0;
  }
  document.documentElement.scrollTop = 0;
  document.body.scrollTop = 0;
  if (
    typeof window !== "undefined" &&
    typeof window.scrollTo === "function" &&
    !/jsdom/i.test(window.navigator?.userAgent ?? "")
  ) {
    window.scrollTo({ top: 0 });
  }
}

type RouteTransitionKind = "none" | "enter-detail" | "exit-detail" | "tab";

interface RouteViewState {
  route: AppRoute;
  transition: RouteTransitionKind;
}

function resolveRouteTransition(
  prev: AppRoute,
  next: AppRoute
): RouteTransitionKind {
  if (prev.tab === next.tab && prev.toolboxFeature === next.toolboxFeature) {
    return "none";
  }
  if (!prev.toolboxFeature && next.toolboxFeature) {
    return "enter-detail";
  }
  if (prev.toolboxFeature && !next.toolboxFeature) {
    return "exit-detail";
  }
  return "tab";
}

export function App() {
  useNativeSafeAreaInsets();
  useScheduleRefresh();
  const viewport = useViewportMode();
  const { preference, resolvedTheme, setPreference, toggleTheme } =
    useThemePreference();
  const updater = useUpdater();
  const accountSync = useAccountSync();

  const [sessionRevision, setSessionRevision] = useState(0);
  const [initialQuestionBankId, setInitialQuestionBankId] = useState<
    string | null
  >(null);
  const dataRevision = accountSync.dataRevision + sessionRevision;
  const [routeState, setRouteState] = useState<RouteViewState>({
    route: {
      tab: "home",
      toolboxFeature: null,
    },
    transition: "none",
  });
  const { route, transition } = routeState;
  const showRoute = useCallback((next: AppRoute) => {
    setRouteState((prev) => ({
      route: next,
      transition: resolveRouteTransition(prev.route, next),
    }));
    scrollMainToTop();
  }, []);

  useEffect(() => setRouteBackHandler(showRoute), [showRoute]);

  const navigate = useCallback((next: AppRoute, fromToolbox = false) => {
    setRouteHistory(next, fromToolbox);
    showRoute(next);
  }, [showRoute]);

  const handleSelectTab = useCallback((tab: NavTabId) => {
    setInitialQuestionBankId(null);
    navigate({ tab, toolboxFeature: null });
  }, [navigate]);

  const handleOpenToolboxFeature = useCallback(
    (
      feature: ToolboxFeatureId,
      options?: { questionBankId?: string | null }
    ) => {
      setInitialQuestionBankId(
        feature === "question-bank" ? (options?.questionBankId ?? null) : null
      );
      navigate({ tab: "toolbox", toolboxFeature: feature });
    },
    [navigate]
  );

  const handleSelectToolboxFeature = useCallback(
    (feature: ToolboxFeatureId | null) => {
      setInitialQuestionBankId(null);
      navigate({ tab: "toolbox", toolboxFeature: feature }, true);
    },
    [navigate]
  );

  const handleOpenAccountCenter = useCallback(() => {
    handleSelectTab("account");
  }, [handleSelectTab]);

  return (
    <>
      <AppShell
        viewport={viewport}
        activeTab={route.tab}
        resolvedTheme={resolvedTheme}
        wideContent={route.tab === "home"}
        hideMobileTabbar={route.toolboxFeature !== null}
        onSelectTab={handleSelectTab}
        onToggleTheme={toggleTheme}
      >
        <ErrorBoundary
          resetKey={`${route.tab}:${route.toolboxFeature ?? ""}`}
          onResetToHome={() => handleSelectTab("home")}
        >
          <div
            key={`${route.tab}:${route.toolboxFeature ?? ""}`}
            className={`route-stage${transition !== "none" ? ` route-stage--${transition}` : ""}`}
          >
            {route.tab === "home" && (
              <HomePage
                key={sessionRevision}
                viewport={viewport}
                dataRevision={dataRevision}
                onOpenToolboxFeature={handleOpenToolboxFeature}
                onOpenAccountCenter={handleOpenAccountCenter}
              />
            )}

            {route.tab === "toolbox" && (
              <ToolboxPage
                key={sessionRevision}
                activeFeature={route.toolboxFeature}
                dataRevision={dataRevision}
                initialQuestionBankId={initialQuestionBankId}
                onSelectFeature={handleSelectToolboxFeature}
                onOpenAccountCenter={handleOpenAccountCenter}
              />
            )}

            {route.tab === "account" && (
              <AccountPage
                themePreference={preference}
                onChangeThemePreference={setPreference}
                updater={updater}
                dataRevision={dataRevision}
                onStartDataSync={accountSync.startSync}
                onSessionChange={(providerId) => {
                  accountSync.clearProviderSync?.(providerId);
                  setSessionRevision((value) => value + 1);
                }}
              />
            )}
          </div>
        </ErrorBoundary>
      </AppShell>

      <SyncProgressToast viewport={viewport} controller={accountSync} />

      <UpdateModal
        open={updater.modalOpen}
        updateInfo={updater.lastCheck}
        progress={updater.progress}
        updating={updater.updating}
        onStartUpdate={() => void updater.startUpdate()}
        onRelaunch={() => void updater.relaunch()}
        onIgnoreVersion={updater.ignoreLatestVersion}
        onClose={updater.closeModal}
      />
    </>
  );
}
