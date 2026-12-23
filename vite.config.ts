import path from "node:path";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

const host = process.env.TAURI_DEV_HOST;
const schoolProfile = (process.env.SCHOOL_PROFILE || "wzbc").trim() || "wzbc";
const schoolManifestPath = path.resolve(
  __dirname,
  "schools",
  schoolProfile,
  "school.manifest.json"
);

export default defineConfig({
  plugins: [react()],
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
