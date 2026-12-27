import type { CSSProperties, ReactNode } from "react";
import { CalendarDays, LayoutGrid, User } from "lucide-react";
import { renderToolboxFeatureIcon } from "../features/toolbox/featureIcons";
import type { ViewportMode } from "../platform/viewport";
import {
  DEFAULT_SHELL_NAV_ITEMS,
  type NavTabId,
  type ShellNavItem,
} from "./navigation";
import "./AppShell.css";

interface AppShellProps {
  viewport: ViewportMode;
  activeTab?: NavTabId;
  activeNavId?: string;
  navItems?: readonly ShellNavItem[];
  wideContent?: boolean;
  hideMobileTabbar?: boolean;
  onSelectTab?: (tab: NavTabId) => void;
  onSelectNav?: (item: ShellNavItem) => void;
  children: ReactNode;
}

function renderNavIcon(item: ShellNavItem, active: boolean) {
  const strokeWidth = active ? 2.1 : 1.7;
  if (item.kind === "feature") {
    return renderToolboxFeatureIcon(item.id, { size: 19, strokeWidth });
  }
  switch (item.id) {
    case "home":
      return <CalendarDays size={19} strokeWidth={strokeWidth} aria-hidden="true" />;
    case "toolbox":
      return <LayoutGrid size={19} strokeWidth={strokeWidth} aria-hidden="true" />;
    case "account":
      return <User size={19} strokeWidth={strokeWidth} aria-hidden="true" />;
  }
}

export function AppShell({
  viewport,
  activeTab = "home",
  activeNavId,
  navItems = DEFAULT_SHELL_NAV_ITEMS,
  wideContent = false,
  hideMobileTabbar = false,
  onSelectTab,
  onSelectNav,
  children,
}: AppShellProps) {
  const isDesktop = viewport === "desktop";
  const showMobileTabbar = !isDesktop && !hideMobileTabbar;
  const resolvedActiveId = activeNavId ?? activeTab;
  const accountNavItem = navItems.find(
    (item) => item.kind === "fixed" && item.id === "account"
  );
  const desktopMainItems = navItems.filter(
    (item) => !(item.kind === "fixed" && item.id === "account")
  );

  const handleSelect = (item: ShellNavItem) => {
    if (onSelectNav) {
      onSelectNav(item);
      return;
    }
    if (item.kind === "fixed" && onSelectTab) {
      onSelectTab(item.id);
    }
  };

  const mobileTabbarStyle = {
    "--mobile-tab-count": String(Math.max(3, Math.min(5, navItems.length))),
  } as CSSProperties;

  return (
    <div
      className={`app-shell ${isDesktop ? "app-shell--desktop" : "app-shell--mobile"}${!showMobileTabbar && !isDesktop ? " app-shell--no-tabbar" : ""}`}
      data-viewport={viewport}
    >
      {isDesktop && (
        <aside className="desktop-rail" aria-label="主导航">
          <div className="desktop-rail__brand">
            <span className="desktop-rail__mark" aria-hidden="true">
              <svg
                width="15"
                height="15"
                viewBox="0 0 24 24"
                fill="none"
                aria-hidden="true"
              >
                <rect
                  x="2.5"
                  y="2.5"
                  width="19"
                  height="19"
                  rx="4"
                  stroke="currentColor"
                  strokeWidth="2.4"
                />
                <path
                  d="M12 3V21M3 12H21"
                  stroke="currentColor"
                  strokeWidth="2"
                />
              </svg>
            </span>
            <span className="desktop-rail__wordmark">SuperWZBC</span>
          </div>

          <nav className="desktop-rail__nav" aria-label="主导航列表">
            {desktopMainItems.map((item) => {
              const active = item.id === resolvedActiveId;
              return (
                <button
                  key={`${item.kind}:${item.id}`}
                  type="button"
                  className={`desktop-rail__item ${active ? "is-active" : ""}`}
                  aria-current={active ? "page" : undefined}
                  data-testid={`nav-item-${item.id}`}
                  onClick={() => handleSelect(item)}
                >
                  {renderNavIcon(item, active)}
                  <span className="desktop-rail__label">{item.label}</span>
                </button>
              );
            })}
          </nav>

          <div className="desktop-rail__footer">
            {accountNavItem && (
              <button
                type="button"
                className={`desktop-rail__item ${
                  resolvedActiveId === accountNavItem.id ? "is-active" : ""
                }`}
                aria-current={
                  resolvedActiveId === accountNavItem.id ? "page" : undefined
                }
                data-testid={`nav-item-${accountNavItem.id}`}
                onClick={() => handleSelect(accountNavItem)}
              >
                {renderNavIcon(
                  accountNavItem,
                  resolvedActiveId === accountNavItem.id
                )}
                <span className="desktop-rail__label">{accountNavItem.label}</span>
              </button>
            )}
          </div>
        </aside>
      )}

      <main className="app-shell__main">
        <div
          className={`app-shell__container${wideContent ? " app-shell__container--wide" : ""}`}
        >
          {children}
        </div>
      </main>

      {showMobileTabbar && (
        <nav
          className={`mobile-tabbar${navItems.length >= 5 ? " mobile-tabbar--dense" : ""}`}
          style={mobileTabbarStyle}
          aria-label="底部主导航"
          data-testid="mobile-tabbar"
        >
          {navItems.map((item) => {
            const active = item.id === resolvedActiveId;
            return (
              <button
                key={`${item.kind}:${item.id}`}
                type="button"
                className={`mobile-tabbar__item ${active ? "is-active" : ""}`}
                aria-current={active ? "page" : undefined}
                data-testid={`nav-item-${item.id}`}
                onClick={() => handleSelect(item)}
              >
                <span className="mobile-tabbar__icon">
                  {renderNavIcon(item, active)}
                </span>
                <span className="mobile-tabbar__label">{item.label}</span>
              </button>
            );
          })}
        </nav>
      )}
    </div>
  );
}
