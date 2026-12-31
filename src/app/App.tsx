import { useCallback, useEffect, useMemo, useState } from "react";
import {
  AccountPage,
  SyncProgressToast,
  useAccountSync,
} from "../features/account";
import {
  BackupRestorePage,
  CloudAccountPage,
  getCloudStatus,
  McpAccessPage,
  SyncConflictsPage,
} from "../features/cloud";
import { useOptionalAnnouncements } from "../features/announcements/AnnouncementsProvider";
import { useScheduleRefresh } from "../features/schedule/useScheduleRefresh";
import { HomePage } from "../features/home";
import {
  deriveNavigationLayout,
  useNavigationPreferences,
} from "../features/navigation";
import {
  SyncSettingsPage,
  useAutoSyncScheduler,
} from "../features/sync-center";
import { ToolboxPage } from "../features/toolbox";
import { isToolboxFeatureEnabled } from "../features/toolbox/registry";
import { UpdateModal, useUpdater } from "../features/updater";
import { useNativeSafeAreaInsets } from "../platform/safeArea";
import { isTauriRuntime } from "../platform/tauriBridge";
import { useViewportMode } from "../platform/viewport";
import { setRouteBackHandler, setRouteHistory } from "../shared/backStack";
import { AppShell } from "./AppShell";
import { ErrorBoundary } from "./ErrorBoundary";
import type {
  AccountSubPageId,
  AppRoute,
  NavTabId,
  PinnableFeatureId,
  ShellNavItem,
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

function isDetailRoute(route: AppRoute): boolean {
  if (route.accountSubPage) return true;
  if (!route.toolboxFeature) return false;
  return route.toolboxOrigin !== "pinned";
}

function resolveRouteTransition(
  prev: AppRoute,
  next: AppRoute
): RouteTransitionKind {
  if (
    prev.tab === next.tab &&
    prev.toolboxFeature === next.toolboxFeature &&
    (prev.accountSubPage ?? null) === (next.accountSubPage ?? null) &&
    (prev.toolboxOrigin ?? null) === (next.toolboxOrigin ?? null)
  ) {
    return "none";
  }
  const prevDetail = isDetailRoute(prev);
  const nextDetail = isDetailRoute(next);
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
  const announcements = useOptionalAnnouncements();
  const [syncTab, setSyncTab] = useState<"cloud" | "logs" | undefined>();
  const [conflictReturnTo, setConflictReturnTo] =
    useState<AccountSubPageId>("cloud-account");
  const [autoReconcileCloud, setAutoReconcileCloud] = useState(false);

  const [sessionRevision, setSessionRevision] = useState(0);
  const [refreshRevision, setRefreshRevision] = useState(0);
  useAutoSyncScheduler(() => setRefreshRevision((value) => value + 1));

  const navPrefs = useNavigationPreferences(sessionRevision + refreshRevision);
  const derivedNav = useMemo(
    () => deriveNavigationLayout(navPrefs.snapshot, viewport),
    [navPrefs.snapshot, viewport]
  );

  const [initialQuestionBankId, setInitialQuestionBankId] = useState<
    string | null
  >(null);
  const [qbInSubView, setQbInSubView] = useState(false);

  const dataRevision =
    accountSync.dataRevision + sessionRevision + refreshRevision;
  const [routeState, setRouteState] = useState<RouteViewState>({
    route: {
      tab: "home",
      toolboxFeature: null,
      accountSubPage: null,
      toolboxOrigin: null,
    },
    transition: "none",
  });
  const { route, transition } = routeState;

  useEffect(() => {
    if (route.tab !== "toolbox" || route.toolboxFeature !== "question-bank") {
      setQbInSubView(false);
    }
  }, [route.tab, route.toolboxFeature]);

  const showRoute = useCallback((next: AppRoute) => {
    setRouteState((prev) => ({
      route: next,
      transition: resolveRouteTransition(prev.route, next),
    }));
    scrollMainToTop();
  }, []);

  useEffect(() => setRouteBackHandler(showRoute), [showRoute]);

  // 网页端从登录壳进入主应用后，自动检查是否需要引导恢复云端备份或比对合并数据。
  useEffect(() => {
    if (isTauriRuntime() || typeof window === "undefined") return;
    let flagged = false;
    try {
      if (window.sessionStorage?.getItem("superwzbc_post_login_reconcile") === "1") {
        window.sessionStorage.removeItem("superwzbc_post_login_reconcile");
        flagged = true;
      }
    } catch {
      return;
    }
    if (!flagged) return;
    let active = true;
    void getCloudStatus(true).then((res) => {
      if (!active || !res.ok || !res.data?.session) return;
      const ov = res.data;
      const latest = ov.backups[0] ?? null;
      const needsGuide =
        ov.hasUnclaimedLocalData ||
        (!ov.hasLocalData && Boolean(latest) && ov.localCloudVersion === 0) ||
        (ov.hasLocalData &&
          Boolean(latest) &&
          (ov.localCloudVersion === 0 || (latest != null && latest.version > ov.localCloudVersion)));
      if (!needsGuide) return;
      setAutoReconcileCloud(true);
      showRoute({
        tab: "account",
        toolboxFeature: null,
        accountSubPage: "cloud-account",
        toolboxOrigin: null,
      });
    });
    return () => {
      active = false;
    };
  }, [showRoute]);

  const navigate = useCallback(
    (next: AppRoute, fromToolbox = false) => {
      setRouteHistory(next, fromToolbox);
      showRoute(next);
    },
    [showRoute]
  );

  const handleSelectTab = useCallback(
    (tab: NavTabId) => {
      setInitialQuestionBankId(null);
      navigate({
        tab,
        toolboxFeature: null,
        accountSubPage: null,
        toolboxOrigin: null,
      });
    },
    [navigate]
  );

  const handleSelectNav = useCallback(
    (item: ShellNavItem) => {
      if (item.kind === "fixed") {
        handleSelectTab(item.id);
        return;
      }
      if (!isToolboxFeatureEnabled(item.id)) return;
      setInitialQuestionBankId(null);
      navigate({
        tab: "toolbox",
        toolboxFeature: item.id,
        accountSubPage: null,
        toolboxOrigin: "pinned",
      });
    },
    [handleSelectTab, navigate]
  );

  const handleOpenToolboxFeatureFromHome = useCallback(
    (
      feature: ToolboxFeatureId,
      options?: { questionBankId?: string | null }
    ) => {
      if (!isToolboxFeatureEnabled(feature)) return;
      setInitialQuestionBankId(
        feature === "question-bank" ? (options?.questionBankId ?? null) : null
      );
      navigate({
        tab: "toolbox",
        toolboxFeature: feature,
        accountSubPage: null,
        toolboxOrigin: "home",
      });
    },
    [navigate]
  );

  const handleOpenToolboxFeatureFromAccount = useCallback(
    (
      feature: ToolboxFeatureId,
      options?: { questionBankId?: string | null }
    ) => {
      if (!isToolboxFeatureEnabled(feature)) return;
      setInitialQuestionBankId(
        feature === "question-bank" ? (options?.questionBankId ?? null) : null
      );
      navigate({
        tab: "toolbox",
        toolboxFeature: feature,
        accountSubPage: null,
        toolboxOrigin: "account",
      });
    },
    [navigate]
  );

  const handleSelectToolboxFeature = useCallback(
    (feature: ToolboxFeatureId | null) => {
      setInitialQuestionBankId(null);
      if (feature !== null && !isToolboxFeatureEnabled(feature)) {
        return;
      }
      navigate(
        {
          tab: "toolbox",
          toolboxFeature: feature,
          accountSubPage: null,
          toolboxOrigin: feature ? "toolbox" : null,
        },
        Boolean(feature)
      );
    },
    [navigate]
  );

  const handleOpenAccountSubPage = useCallback(
    (subPage: AccountSubPageId | null) => {
      navigate({
        tab: "account",
        toolboxFeature: null,
        accountSubPage: subPage,
        toolboxOrigin: null,
      });
    },
    [navigate]
  );

  const handleOpenAccountCenter = useCallback(() => {
    handleSelectTab("account");
  }, [handleSelectTab]);

  const isPinnedRootPage = useMemo(() => {
    if (
      route.tab !== "toolbox" ||
      !route.toolboxFeature ||
      route.toolboxOrigin !== "pinned"
    ) {
      return false;
    }
    return derivedNav.displayedPinned.includes(
      route.toolboxFeature as PinnableFeatureId
    );
  }, [route.tab, route.toolboxFeature, route.toolboxOrigin, derivedNav.displayedPinned]);

  const activeNavId = useMemo(() => {
    if (route.tab === "home") return "home";
    if (route.tab === "account") return "account";
    if (route.toolboxFeature) {
      if (isPinnedRootPage) return route.toolboxFeature;
      if (route.toolboxOrigin === "home") return "home";
      if (route.toolboxOrigin === "account") return "account";
    }
    return "toolbox";
  }, [route.tab, route.toolboxFeature, route.toolboxOrigin, isPinnedRootPage]);

  const hideMobileTabbar = useMemo(() => {
    if (route.accountSubPage) return true;
    if (route.tab === "toolbox" && route.toolboxFeature !== null) {
      if (!isPinnedRootPage) return true;
      if (route.toolboxFeature === "question-bank" && qbInSubView) return true;
    }
    return false;
  }, [
    route.accountSubPage,
    route.tab,
    route.toolboxFeature,
    isPinnedRootPage,
    qbInSubView,
  ]);

  const toolboxBackLabel =
    route.toolboxOrigin === "home"
      ? "首页"
      : route.toolboxOrigin === "account"
        ? "云服务"
        : "功能";

  const handleToolboxBack = useCallback(() => {
    if (route.toolboxOrigin === "home") {
      handleSelectTab("home");
      return;
    }
    if (route.toolboxOrigin === "account") {
      handleOpenAccountSubPage("cloud-account");
      return;
    }
    handleSelectToolboxFeature(null);
  }, [
    route.toolboxOrigin,
    handleSelectTab,
    handleOpenAccountSubPage,
    handleSelectToolboxFeature,
  ]);

  const routeKey = `${route.tab}:${route.toolboxFeature ?? ""}:${route.accountSubPage ?? ""}`;

  return (
    <>
      <AppShell
        viewport={viewport}
        activeTab={route.tab}
        activeNavId={activeNavId}
        navItems={derivedNav.navItems}
        wideContent={route.tab === "home"}
        hideMobileTabbar={hideMobileTabbar}
        onSelectTab={handleSelectTab}
        onSelectNav={handleSelectNav}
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
                onOpenToolboxFeature={handleOpenToolboxFeatureFromHome}
                onOpenAccountCenter={handleOpenAccountCenter}
              />
            )}

            {route.tab === "toolbox" && (
              <ToolboxPage
                key={sessionRevision}
                viewport={viewport}
                activeFeature={route.toolboxFeature}
                dataRevision={dataRevision}
                initialQuestionBankId={initialQuestionBankId}
                showBackButton={!isPinnedRootPage}
                backLabel={toolboxBackLabel}
                navSnapshot={navPrefs.snapshot}
                derivedLayout={derivedNav}
                savingNavigation={navPrefs.saving}
                onSaveNavigationLayout={navPrefs.saveLayout}
                onBack={handleToolboxBack}
                onQuestionBankSubViewChange={setQbInSubView}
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
                onOpenSubPage={(sub) => {
                  setSyncTab(undefined);
                  handleOpenAccountSubPage(sub);
                }}
                onSessionChange={(providerId, loggedIn, electricityOnly, recommendedSyncSteps) => {
                  accountSync.clearProviderSync?.(providerId);
                  setSessionRevision((value) => value + 1);
                  if (loggedIn && providerId) {
                    if (recommendedSyncSteps && recommendedSyncSteps.length > 0) {
                      void accountSync.startSync({
                        providerId,
                        stepIds: recommendedSyncSteps,
                      });
                    } else if (recommendedSyncSteps === undefined) {
                      void accountSync.startSync({
                        providerId,
                        stepIds:
                          providerId === "chaoxing"
                            ? ["tasks_full"]
                            : electricityOnly
                              ? ["electricity", "library_seat"]
                              : undefined,
                      });
                    }
                  }
                }}
              />
            )}

            {route.tab === "account" &&
              route.accountSubPage === "sync-settings" && (
                <SyncSettingsPage
                  initialSegment={syncTab}
                  onBack={() =>
                    handleOpenAccountSubPage(syncTab ? "cloud-account" : null)
                  }
                  onOpenSubPage={(sub) => {
                    if (sub === "sync-conflicts")
                      setConflictReturnTo("sync-settings");
                    handleOpenAccountSubPage(sub);
                  }}
                  dataRevision={dataRevision}
                  onDataChanged={() => setRefreshRevision((value) => value + 1)}
                />
              )}

            {route.tab === "account" &&
              route.accountSubPage === "cloud-account" && (
                <CloudAccountPage
                  autoReconcileOnce={autoReconcileCloud}
                  onAutoReconcileConsumed={() => setAutoReconcileCloud(false)}
                  onOpenSync={(tab) => {
                    setSyncTab(tab);
                    handleOpenAccountSubPage("sync-settings");
                  }}
                  onOpenBank={(questionBankId) =>
                    handleOpenToolboxFeatureFromAccount("question-bank", {
                      questionBankId,
                    })
                  }
                  onBack={() => handleOpenAccountSubPage(null)}
                  onOpenSubPage={(sub) => {
                    if (sub === "sync-conflicts")
                      setConflictReturnTo("cloud-account");
                    handleOpenAccountSubPage(sub);
                  }}
                  onDataChanged={() => setSessionRevision((v) => v + 1)}
                />
              )}

            {route.tab === "account" &&
              route.accountSubPage === "backup-restore" && (
                <BackupRestorePage
                  onBack={() => handleOpenAccountSubPage("cloud-account")}
                  onRestored={() => setSessionRevision((v) => v + 1)}
                />
              )}

            {route.tab === "account" &&
              route.accountSubPage === "sync-conflicts" && (
                <SyncConflictsPage
                  backLabel={
                    conflictReturnTo === "sync-settings"
                      ? "自动获取与同步"
                      : "云服务"
                  }
                  onBack={() => handleOpenAccountSubPage(conflictReturnTo)}
                  onResolved={() => setSessionRevision((v) => v + 1)}
                />
              )}

            {route.tab === "account" &&
              route.accountSubPage === "mcp-access" && (
                <McpAccessPage
                  onBack={() => handleOpenAccountSubPage("cloud-account")}
                />
              )}
          </div>
        </ErrorBoundary>
      </AppShell>

      <SyncProgressToast viewport={viewport} controller={accountSync} />

      <UpdateModal
        open={
          updater.modalOpen &&
          (Boolean(updater.isForceUpdate) || !announcements?.modalOpen)
        }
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
