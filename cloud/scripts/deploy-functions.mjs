#!/usr/bin/env node
/**
 * SuperWZBC v0.3.0 Appwrite Functions 打包与部署脚本
 *
 * 将 Function 1 (core-api) 与 Function 2 (mcp-server) 使用 esbuild 打包为自包含 ESM 单文件
 * (`dist/main.mjs`，仅保留 `node-appwrite` 外部依赖)，并幂等创建/部署到指定 Appwrite Cloud 项目。
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client, Functions, Runtime } from "node-appwrite";
import { InputFile } from "node-appwrite/file";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLOUD_DIR = path.resolve(__dirname, "..");

const ENDPOINT = process.env.APPWRITE_ENDPOINT || "https://sgp.cloud.appwrite.io/v1";
const PROJECT_ID = process.env.APPWRITE_PROJECT_ID || "";
const API_KEY = process.env.APPWRITE_API_KEY || "";
const BUNDLE_ONLY =
  process.argv.includes("--bundle-only") || process.env.BUNDLE_ONLY === "1";
const ONLY =
  (process.argv.find((arg) => arg.startsWith("--only=")) || "").slice("--only=".length) ||
  process.env.ONLY_FUNCTION ||
  "";

const FUNCTION_SPECS = [
  {
    id: "core-api",
    name: "SuperWZBC Core Sync & Admin API",
    dir: path.join(CLOUD_DIR, "functions/core-api"),
    entryTs: path.join(CLOUD_DIR, "functions/core-api/src/main.ts"),
    outMjs: path.join(CLOUD_DIR, "functions/core-api/dist/main.mjs"),
    // Appwrite Free 套餐不支持 Function Cron Schedule，改由核心接口懒清理 + /admin/maintenance 触发
    schedule: "",
    timeout: 60,
    scopes: [
      "users.read",
      "users.write",
      "teams.read",
      "databases.read",
      "databases.write",
      "tables.read",
      "tables.write",
      "rows.read",
      "rows.write",
      "files.read",
      "files.write",
    ],
  },
  {
    id: "mcp-server",
    name: "SuperWZBC Read-Only MCP Server",
    dir: path.join(CLOUD_DIR, "functions/mcp-server"),
    entryTs: path.join(CLOUD_DIR, "functions/mcp-server/src/main.ts"),
    outMjs: path.join(CLOUD_DIR, "functions/mcp-server/dist/main.mjs"),
    schedule: "",
    timeout: 25,
    scopes: ["rows.read", "rows.write", "files.read"],
  },
];

function bundleFunction(spec) {
  fs.mkdirSync(path.dirname(spec.outMjs), { recursive: true });
  const esbuildCli = path.join(CLOUD_DIR, "node_modules/esbuild/bin/esbuild");
  execFileSync(
    process.execPath,
    [
      esbuildCli,
      spec.entryTs,
      "--bundle",
      "--platform=node",
      "--format=esm",
      "--target=node22",
      "--external:node-appwrite",
      `--outfile=${spec.outMjs}`,
    ],
    { cwd: CLOUD_DIR, stdio: "inherit" }
  );
  console.log(`[bundled] ${spec.id} -> ${path.relative(CLOUD_DIR, spec.outMjs)}`);

  const tarPath = path.join(spec.dir, `${spec.id}.tar.gz`);
  execFileSync("tar", ["-czf", tarPath, "-C", spec.dir, "dist/main.mjs", "package.json"], {
    stdio: "inherit",
  });
  return tarPath;
}

async function deployAll() {
  const specs = ONLY ? FUNCTION_SPECS.filter((spec) => spec.id === ONLY) : FUNCTION_SPECS;
  if (ONLY && specs.length === 0) {
    console.error(`未知函数：${ONLY}（可选：${FUNCTION_SPECS.map((s) => s.id).join(", ")}）`);
    process.exit(1);
  }
  const tarballs = new Map();
  for (const spec of specs) {
    tarballs.set(spec.id, bundleFunction(spec));
  }

  if (BUNDLE_ONLY) {
    console.log("已完成函数打包（bundle-only，不发布）。");
    return;
  }

  if (!PROJECT_ID || !API_KEY) {
    console.error("缺少环境变量 APPWRITE_PROJECT_ID 或 APPWRITE_API_KEY");
    process.exit(1);
  }

  const client = new Client().setEndpoint(ENDPOINT).setProject(PROJECT_ID).setKey(API_KEY);
  const functions = new Functions(client);

  for (const spec of specs) {
    try {
      await functions.create({
        functionId: spec.id,
        name: spec.name,
        runtime: Runtime.Node22,
        execute: ["any"],
        schedule: spec.schedule || undefined,
        timeout: spec.timeout,
        enabled: true,
        logging: true,
        entrypoint: "dist/main.mjs",
        commands: "npm install --omit=dev",
        scopes: spec.scopes,
        specification: "s-0.5vcpu-512mb",
      });
      console.log(`[created] Function ${spec.id}`);
    } catch (err) {
      if (err?.code === 409) {
        console.log(`[exists]  Function ${spec.id}`);
      } else {
        throw err;
      }
    }

    const tarPath = tarballs.get(spec.id);
    const tarBuf = fs.readFileSync(tarPath);
    const dep = await functions.createDeployment({
      functionId: spec.id,
      code: InputFile.fromBuffer(tarBuf, `${spec.id}.tar.gz`),
      activate: true,
      entrypoint: "dist/main.mjs",
      commands: "npm install --omit=dev",
    });
    console.log(`[deploy]  ${spec.id} deployment=${dep.$id} status=${dep.status}`);

    // 轮询等待 Appwrite 云端构建就绪
    let finalDep = dep;
    for (let i = 0; i < 40; i++) {
      finalDep = await functions.getDeployment({
        functionId: spec.id,
        deploymentId: dep.$id,
      });
      if (finalDep.status === "ready" || finalDep.status === "failed") break;
      await new Promise((r) => setTimeout(r, 3000));
    }
    console.log(`[result]  ${spec.id} status=${finalDep.status}`);
    if (finalDep.status === "failed") {
      console.error(`[buildLogs] ${spec.id}:\n${finalDep.buildLogs}`);
    }

    // 清理临时打包文件
    try {
      fs.unlinkSync(tarPath);
    } catch {
      // ignore
    }
  }

  // 查询并输出分配的访问域名（Appwrite 会在部署就绪后提供默认 *.appwrite.global 域名或函数详情）
  for (const spec of specs) {
    const fnInfo = await functions.get({ functionId: spec.id });
    console.log(
      `[ready]   ${spec.id} deploymentId=${fnInfo.deploymentId} live=${fnInfo.live}`
    );
  }
}

deployAll().catch((err) => {
  console.error("部署失败：", err);
  process.exit(1);
});
