import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "..");

const ANDROID_RES_DIR = path.join(
  REPO_ROOT,
  "src-tauri",
  "gen",
  "android",
  "app",
  "src",
  "main",
  "res",
);

function buildThemeXml({ dark }) {
  const comment = dark
    ? "Base application theme (night)."
    : "Base application theme (light).";
  const background = dark ? "#000000" : "#FFFFFF";
  const lightBars = dark ? "false" : "true";

  return `<resources xmlns:tools="http://schemas.android.com/tools">
    <!-- ${comment} -->
    <style name="Theme.superwzbc" parent="Theme.Material3.DayNight.NoActionBar">
        <item name="android:windowBackground">${background}</item>
        <item name="android:windowLightStatusBar">${lightBars}</item>
        <item name="android:windowLightNavigationBar" tools:targetApi="o_mr1">${lightBars}</item>
    </style>
</resources>
`;
}

function writeFileEnsuringDir(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, "utf8");
}

function main() {
  if (!fs.existsSync(ANDROID_RES_DIR)) {
    console.error(
      `未检测到 Android 工程资源目录 (${ANDROID_RES_DIR})，请先执行 npx tauri android init`,
    );
    process.exit(1);
  }

  const lightThemePath = path.join(ANDROID_RES_DIR, "values", "themes.xml");
  const darkThemePath = path.join(ANDROID_RES_DIR, "values-night", "themes.xml");

  writeFileEnsuringDir(lightThemePath, buildThemeXml({ dark: false }));
  writeFileEnsuringDir(darkThemePath, buildThemeXml({ dark: true }));

  console.log(
    "已同步 SuperWZBC Android 浅色 / 深色原生冷启动主题（values/themes.xml 与 values-night/themes.xml）。",
  );
}

main();
