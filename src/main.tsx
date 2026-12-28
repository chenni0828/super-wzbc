import { StrictMode, useEffect, useState } from "react";
import { isTauri } from "@tauri-apps/api/core";
import { verifyWebSession } from "./platform/webBackend";
import { CloudAccountPage } from "./features/cloud/CloudAccountPage";
import { createRoot } from "react-dom/client";
import "./app/tokens.css";
import { App } from "./app/App";
import { AdminPortalPage } from "./features/admin/AdminPortalPage";
import { AnnouncementsProvider } from "./features/announcements/AnnouncementsProvider";
import { OAuthConsentPage } from "./features/cloud/OAuthConsentPage";
import { installGlobalErrorLogger } from "./shared/clientLogger";
import { clearMemorySnapshots } from "./shared/snapshotCache";

installGlobalErrorLogger();

function WebEntry() {
  const [phase, setPhase] = useState("checking");
  useEffect(() => {
    let active = true;
    let lastVerified = Date.now();
    const login = () => {
      lastVerified = Date.now();
      setPhase("ready");
    };
    const reset = () => window.location.reload();
    const storage = (event: StorageEvent) => {
      if (!event.key || event.key === "superwzbc_v3_web_meta") reset();
    };
    const onSpaceChanged = () => {
      clearMemorySnapshots();
    };
    window.addEventListener("web-login", login);
    window.addEventListener("web-lock", reset);
    window.addEventListener("storage", storage);
    window.addEventListener("web-space-changed", onSpaceChanged);
    const check = async () => {
      lastVerified = Date.now();
      try {
        const ok = await verifyWebSession();
        if (active) setPhase(ok ? "ready" : "login");
      } catch {
        if (active) setPhase("retry");
      }
    };
    const resume = () => {
      if (document.visibilityState === "visible") {
        clearMemorySnapshots();
        if (Date.now() - lastVerified > 300000) void check();
      }
    };
    void check();
    document.addEventListener("visibilitychange", resume);
    return () => {
      active = false;
      document.removeEventListener("visibilitychange", resume);
      window.removeEventListener("web-login", login);
      window.removeEventListener("web-lock", reset);
      window.removeEventListener("storage", storage);
      window.removeEventListener("web-space-changed", onSpaceChanged);
    };
  }, []);
  if (phase === "checking") return <p>正在验证登录状态…</p>;
  if (phase === "retry") return <button onClick={() => location.reload()}>无法验证登录，点击重试</button>;
  if (phase === "login") return <CloudAccountPage webEntry />;
  return <App />;
}

function RootEntry() {
  const pathname = typeof window !== "undefined" ? window.location.pathname : "/";
  if (pathname === "/admin" || pathname.startsWith("/admin/")) {
    return <AdminPortalPage />;
  }
  if (pathname === "/oauth/consent" || pathname.startsWith("/oauth/consent/")) {
    return <OAuthConsentPage />;
  }
  return (
    <AnnouncementsProvider>
      {isTauri() ? <App /> : <WebEntry />}
    </AnnouncementsProvider>
  );
}

const rootEl = document.getElementById("root");
if (rootEl) {
  createRoot(rootEl).render(
    <StrictMode>
      <RootEntry />
    </StrictMode>
  );
}
