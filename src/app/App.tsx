import { useState } from "react";
import {
  AccountPage,
  SyncProgressToast,
  useAccountSync,
} from "../features/account";
import { HomePage } from "../features/home";
import { ToolboxPage } from "../features/toolbox";
import { UpdateModal, useUpdater } from "../features/updater";
import { useViewportMode } from "../platform/viewport";
import { AppShell } from "./AppShell";
import type { AppRoute, NavTabId, ToolboxFeatureId } from "./navigation";
import { useThemePreference } from "./theme";

export function App() {
  const viewport = useViewportMode();
  const { preference, resolvedTheme, setPreference, toggleTheme } =
    useThemePreference();
  const updater = useUpdater();
  const accountSync = useAccountSync();

  const [route, setRoute] = useState<AppRoute>({
    tab: "home",
    toolboxFeature: null,
  });

  const handleSelectTab = (tab: NavTabId) => {
    setRoute((prev) => ({
      tab,
      // 再次点击「功能」主导航时回到功能箱总览，其余切页保持简洁
      toolboxFeature: tab === "toolbox" ? (prev.tab === "toolbox" ? null : prev.toolboxFeature) : null,
    }));
  };

  const handleOpenToolboxFeature = (featureId: ToolboxFeatureId) => {
    setRoute({
      tab: "toolbox",
      toolboxFeature: featureId,
    });
  };

  const handleOpenAccountCenter = () => {
    setRoute({
      tab: "account",
      toolboxFeature: null,
    });
  };

  return (
    <>
      <AppShell
        viewport={viewport}
        activeTab={route.tab}
        resolvedTheme={resolvedTheme}
        onSelectTab={handleSelectTab}
        onToggleTheme={toggleTheme}
      >
        {route.tab === "home" && (
          <HomePage
            viewport={viewport}
            dataRevision={accountSync.dataRevision}
            onOpenToolboxFeature={handleOpenToolboxFeature}
            onOpenAccountCenter={handleOpenAccountCenter}
          />
        )}

        {route.tab === "toolbox" && (
          <ToolboxPage
            activeFeature={route.toolboxFeature}
            dataRevision={accountSync.dataRevision}
            onSelectFeature={(feature) =>
              setRoute({ tab: "toolbox", toolboxFeature: feature })
            }
            onOpenAccountCenter={handleOpenAccountCenter}
          />
        )}

        {route.tab === "account" && (
          <AccountPage
            themePreference={preference}
            onChangeThemePreference={setPreference}
            updater={updater}
            dataRevision={accountSync.dataRevision}
            onStartDataSync={accountSync.startSync}
          />
        )}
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
