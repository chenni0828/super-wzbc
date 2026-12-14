import type { ReactNode } from "react";
import { CalendarDays, LayoutGrid, Moon, Sun, User } from "lucide-react";
import type { ViewportMode } from "../platform/viewport";
import { PRIMARY_NAV_ITEMS, type NavTabId } from "./navigation";
import type { ResolvedTheme } from "./theme";
import "./AppShell.css";

interface AppShellProps {
  viewport: ViewportMode;
  activeTab: NavTabId;
  resolvedTheme: ResolvedTheme;
  wideContent?: boolean;
  hideMobileTabbar?: boolean;
  onSelectTab: (tab: NavTabId) => void;
  onToggleTheme: () => void;
  children: ReactNode;
}

function renderNavIcon(id: NavTabId, active: boolean) {
  const strokeWidth = active ? 2.1 : 1.7;
  switch (id) {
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
  activeTab,
  resolvedTheme,
  wideContent = false,
  hideMobileTabbar = false,
  onSelectTab,
  onToggleTheme,
  children,
}: AppShellProps) {
  const isDesktop = viewport === "desktop";
  const showMobileTabbar = !isDesktop && !hideMobileTabbar;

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

          <nav className="desktop-rail__nav">
            {PRIMARY_NAV_ITEMS.map((item) => {
              const active = item.id === activeTab;
              return (
                <button
                  key={item.id}
                  type="button"
                  className={`desktop-rail__item ${active ? "is-active" : ""}`}
                  aria-current={active ? "page" : undefined}
                  onClick={() => onSelectTab(item.id)}
                >
                  {renderNavIcon(item.id, active)}
                  <span>{item.label}</span>
                </button>
              );
            })}
          </nav>

          <div className="desktop-rail__footer">
            <button
              type="button"
              className="desktop-rail__theme"
              onClick={onToggleTheme}
              aria-label={resolvedTheme === "light" ? "切换到深色模式" : "切换到浅色模式"}
            >
              {resolvedTheme === "light" ? (
                <>
                  <Moon size={16} strokeWidth={1.8} aria-hidden="true" />
                  <span>深色模式</span>
                </>
              ) : (
                <>
                  <Sun size={16} strokeWidth={1.8} aria-hidden="true" />
                  <span>浅色模式</span>
                </>
              )}
            </button>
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
        <nav className="mobile-tabbar" aria-label="底部主导航">
          {PRIMARY_NAV_ITEMS.map((item) => {
            const active = item.id === activeTab;
            return (
              <button
                key={item.id}
                type="button"
                className={`mobile-tabbar__item ${active ? "is-active" : ""}`}
                aria-current={active ? "page" : undefined}
                onClick={() => onSelectTab(item.id)}
              >
                <span className="mobile-tabbar__icon">
                  {renderNavIcon(item.id, active)}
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
