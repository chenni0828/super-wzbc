import { useCallback, useEffect, useState } from "react";
import {
  AccountPage,
  SyncProgressToast,
  useAccountSync,
} from "../features/account";
import {
  BackupRestorePage,
  CloudAccountPage,
  McpAccessPage,
  SyncConflictsPage,
} from "../features/cloud";
import { useScheduleRefresh } from "../features/schedule/useScheduleRefresh";
import { HomePage } from "../features/home";
import { runDueLocalFetches, SyncSettingsPage, useAutoSyncScheduler } from "../features/sync-center";
import { ToolboxPage } from "../features/toolbox";
import { UpdateModal, useUpdater } from "../features/updater";
import { useNativeSafeAreaInsets } from "../platform/safeArea";
import { useViewportMode } from "../platform/viewport";
import { setRouteBackHandler, setRouteHistory } from "../shared/backStack";
import { AppShell } from "./AppShell";
import { ErrorBoundary } from "./ErrorBoundary";
import type {
  AccountSubPageId,
  AppRoute,
  NavTabId,
  ToolboxFeatureId,
} from "./navigation";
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
  if (
    prev.tab === next.tab &&
    prev.toolboxFeature === next.toolboxFeature &&
    (prev.accountSubPage ?? null) === (next.accountSubPage ?? null)
  ) {
    return "none";
  }
  const prevDetail = Boolean(prev.toolboxFeature || prev.accountSubPage);
  const nextDetail = Boolean(next.toolboxFeature || next.accountSubPage);
  if (!prevDetail && nextDetail) {
    return "enter-detail";
  }
  if (prevDetail && !nextDetail) {
    return "exit-detail";
  }
  return "tab";
}

export function App() {
  useNativeSafeAreaInsets();
  useScheduleRefresh();
  const viewport = useViewportMode();
  const { preference, setPreference } = useThemePreference();
  const updater = useUpdater();
  const accountSync = useAccountSync();

  const [sessionRevision, setSessionRevision] = useState(0);
  useAutoSyncScheduler(() => setSessionRevision(value => value + 1));
  const [initialQuestionBankId, setInitialQuestionBankId] = useState<
    string | null
  >(null);
  const dataRevision = accountSync.dataRevision + sessionRevision;
  const [routeState, setRouteState] = useState<RouteViewState>({
    route: {
      tab: "home",
      toolboxFeature: null,
      accountSubPage: null,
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
    navigate({ tab, toolboxFeature: null, accountSubPage: null });
  }, [navigate]);

  const handleOpenToolboxFeature = useCallback(
    (
      feature: ToolboxFeatureId,
      options?: { questionBankId?: string | null }
    ) => {
      setInitialQuestionBankId(
        feature === "question-bank" ? (options?.questionBankId ?? null) : null
      );
      navigate({ tab: "toolbox", toolboxFeature: feature, accountSubPage: null });
    },
    [navigate]
  );

  const handleSelectToolboxFeature = useCallback(
    (feature: ToolboxFeatureId | null) => {
      setInitialQuestionBankId(null);
      navigate({ tab: "toolbox", toolboxFeature: feature, accountSubPage: null }, true);
    },
    [navigate]
  );

  const handleOpenAccountSubPage = useCallback(
    (subPage: AccountSubPageId | null) => {
      navigate({ tab: "account", toolboxFeature: null, accountSubPage: subPage });
    },
    [navigate]
  );

  const handleOpenAccountCenter = useCallback(() => {
    handleSelectTab("account");
  }, [handleSelectTab]);

  const routeKey = `${route.tab}:${route.toolboxFeature ?? ""}:${route.accountSubPage ?? ""}`;

  return (
    <>
      <AppShell
        viewport={viewport}
        activeTab={route.tab}
        wideContent={route.tab === "home"}
        hideMobileTabbar={route.toolboxFeature !== null || Boolean(route.accountSubPage)}
        onSelectTab={handleSelectTab}
      >
        <ErrorBoundary
          resetKey={routeKey}
          onResetToHome={() => handleSelectTab("home")}
        >
          <div
            key={routeKey}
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

            {route.tab === "account" && !route.accountSubPage && (
              <AccountPage
                themePreference={preference}
                onChangeThemePreference={setPreference}
                updater={updater}
                dataRevision={dataRevision}
                onOpenSubPage={(sub) => handleOpenAccountSubPage(sub)}
                onSessionChange={(providerId, loggedIn) => {
                  accountSync.clearProviderSync?.(providerId);
                  setSessionRevision(value => value + 1);
                  if (loggedIn) void runDueLocalFetches(
                    providerId === "chaoxing" ? "chaoxing_login" : "portal_login"
                  ).then(result => {
                    if (result.data?.executedModules.length) setSessionRevision(value => value + 1);
                  });
                }}
              />
            )}

            {route.tab === "account" && route.accountSubPage === "sync-settings" && (
              <SyncSettingsPage
                onBack={() => handleOpenAccountSubPage(null)}
                onOpenSubPage={(sub) => handleOpenAccountSubPage(sub)}
                dataRevision={sessionRevision}
                onDataChanged={() => setSessionRevision((value) => value + 1)}
              />
            )}

            {route.tab === "account" && route.accountSubPage === "cloud-account" && (
              <CloudAccountPage
                  onOpenBank={questionBankId => handleOpenToolboxFeature("question-bank", { questionBankId })}
                onBack={() => handleOpenAccountSubPage(null)}
                onOpenSubPage={(sub) => handleOpenAccountSubPage(sub)}
                onDataChanged={() => setSessionRevision((v) => v + 1)}
              />
            )}

            {route.tab === "account" && route.accountSubPage === "backup-restore" && (
              <BackupRestorePage
                onBack={() => handleOpenAccountSubPage(null)}
                onRestored={() => setSessionRevision((v) => v + 1)}
              />
            )}

            {route.tab === "account" && route.accountSubPage === "sync-conflicts" && (
              <SyncConflictsPage
                onBack={() => handleOpenAccountSubPage(null)}
                onResolved={() => setSessionRevision((v) => v + 1)}
              />
            )}

            {route.tab === "account" && route.accountSubPage === "mcp-access" && (
              <McpAccessPage onBack={() => handleOpenAccountSubPage(null)} />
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
