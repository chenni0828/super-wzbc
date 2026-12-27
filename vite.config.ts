import path from "node:path";
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";

const host = process.env.TAURI_DEV_HOST;
const schoolProfile = (process.env.SCHOOL_PROFILE || "wzbc").trim() || "wzbc";
const schoolManifestPath = path.resolve(
  __dirname,
  "schools",
  schoolProfile,
  "school.manifest.json"
);

// Tauri 已直接链接 Rust。浏览器按需加载同一题库核心，构建失败不能降级到不同的算法。
function collectWatchFiles(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...collectWatchFiles(full));
    } else if (entry.isFile()) {
      files.push(full);
    }
  }
  return files;
}

function questionBankStudy(): Plugin {
  const id = "virtual:qb-study";
  let build = false;
  return {
    name: "question-bank-study",
    configResolved(config) { build = config.command === "build"; },
    resolveId(source) { return source === id ? "\0" + id : null; },
    load(source) {
      if (source !== "\0" + id) return null;
      if (process.env.TAURI_ENV_PLATFORM) return 'export default "";';
      const root = path.resolve(__dirname, "packages/qb-core");
      const target = path.join(root, "target");
      this.addWatchFile(path.join(root, "Cargo.toml"));
      for (const file of collectWatchFiles(path.join(root, "src"))) {
        this.addWatchFile(file);
      }
      try {
        execFileSync("cargo", [
          "build", "--manifest-path", path.join(root, "Cargo.toml"), "--release",
          "--target", "wasm32-unknown-unknown", "--target-dir", target,
        ], { stdio: "inherit", windowsHide: true });
      } catch {
        this.error("编译题库核心失败，请检查 Rust 及 rustup target add wasm32-unknown-unknown 的安装结果。");
      }
      const wasm = readFileSync(path.join(target, "wasm32-unknown-unknown/release/superwzbc_qb_core.wasm"));
      if (!build) return "export default " + JSON.stringify("data:application/wasm;base64," + wasm.toString("base64"));
      const ref = this.emitFile({ type: "asset", name: "qb-study.wasm", source: wasm });
      return "export default import.meta.ROLLUP_FILE_URL_" + ref + ";";
    },
  };
}

export default defineConfig({
  plugins: [react(), questionBankStudy()],
  resolve: {
    alias: {
      "@school-manifest": schoolManifestPath,
    },
  },
  clearScreen: false,
  server: {
    port: 1420,
    strictPort: true,
    host: host || false,
    hmr: host
      ? {
          protocol: "ws",
          host,
          port: 1421,
        }
      : undefined,
    watch: {
      ignored: ["**/src-tauri/**"],
    },
  },
});
