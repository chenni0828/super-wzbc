import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "./app/tokens.css";
import { App } from "./app/App";
import { AdminPortalPage } from "./features/admin/AdminPortalPage";
import { OAuthConsentPage } from "./features/cloud/OAuthConsentPage";
import { installGlobalErrorLogger } from "./shared/clientLogger";

installGlobalErrorLogger();

function RootEntry() {
  const pathname = typeof window !== "undefined" ? window.location.pathname : "/";
  if (pathname === "/admin" || pathname.startsWith("/admin/")) {
    return <AdminPortalPage />;
  }
  if (pathname === "/oauth/consent" || pathname.startsWith("/oauth/consent/")) {
    return <OAuthConsentPage />;
  }
  return <App />;
}

const rootEl = document.getElementById("root");
if (rootEl) {
  createRoot(rootEl).render(
    <StrictMode>
      <RootEntry />
    </StrictMode>
  );
}
