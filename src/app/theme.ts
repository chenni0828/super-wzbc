import { useEffect, useState } from "react";
import { invokeBackend, isTauriRuntime } from "../platform/tauriBridge";

export type ThemePreference = "light" | "dark" | "system";
export type ResolvedTheme = "light" | "dark";

const STORAGE_KEY = "superwzbc.theme";

function syncNativeTheme(theme: ResolvedTheme): void {
  if (!isTauriRuntime()) {
    return;
  }
  void invokeBackend<null>(
    "app_set_native_theme",
    { theme },
    () => ({ ok: true, code: "OK", message: "", data: null })
  );
}

function readStoredPreference(): ThemePreference {
  if (typeof window === "undefined") {
    return "light";
  }
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (raw === "light" || raw === "dark" || raw === "system") {
      return raw;
    }
  } catch {
    // 忽略受限环境存储异常
  }
  return "light";
}

function detectSystemTheme(): ResolvedTheme {
  if (typeof window === "undefined" || !window.matchMedia) {
    return "light";
  }
  return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

export function useThemePreference() {
  const [preference, setPreference] = useState<ThemePreference>(readStoredPreference);
  const [systemTheme, setSystemTheme] = useState<ResolvedTheme>(detectSystemTheme);

  const resolvedTheme: ResolvedTheme =
    preference === "system" ? systemTheme : preference;

  useEffect(() => {
    if (typeof window === "undefined" || !window.matchMedia) {
      return;
    }
    const media = window.matchMedia("(prefers-color-scheme: dark)");
    const handleChange = (event: MediaQueryListEvent) => {
      setSystemTheme(event.matches ? "dark" : "light");
    };
    media.addEventListener("change", handleChange);
    return () => media.removeEventListener("change", handleChange);
  }, []);

  useEffect(() => {
    document.documentElement.setAttribute("data-theme", resolvedTheme);
    const themeColor = resolvedTheme === "dark" ? "#000000" : "#ffffff";
    const meta = document.querySelector<HTMLMetaElement>(
      'meta[name="theme-color"]'
    );
    if (meta) {
      meta.setAttribute("content", themeColor);
    }
    syncNativeTheme(resolvedTheme);
    try {
      window.localStorage.setItem(STORAGE_KEY, preference);
    } catch {
      // 忽略受限环境存储异常
    }
  }, [preference, resolvedTheme]);

  const toggleTheme = () => {
    setPreference((prev) => {
      const current = prev === "system" ? systemTheme : prev;
      return current === "light" ? "dark" : "light";
    });
  };

  return {
    preference,
    resolvedTheme,
    setPreference,
    toggleTheme,
  };
}
