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

function loadCloudLockPackages() {
  const candidates = [
    path.join(CLOUD_DIR, "package-lock.json"),
    path.join(CLOUD_DIR, "node_modules/.package-lock.json"),
  ];
  for (const candidate of candidates) {
    if (!fs.existsSync(candidate)) continue;
    const parsed = JSON.parse(fs.readFileSync(candidate, "utf8"));
    if (parsed && typeof parsed.packages === "object") {
      return { source: path.relative(CLOUD_DIR, candidate), packages: parsed.packages };
    }
  }
  throw new Error(
    "未找到 cloud/package-lock.json 或 cloud/node_modules/.package-lock.json，无法生成锁定依赖树"
  );
}

function buildLockedRuntimeFiles(spec) {
  const { source, packages } = loadCloudLockPackages();
  const rootPkg = JSON.parse(fs.readFileSync(path.join(spec.dir, "package.json"), "utf8"));
  const runtimeExternals = ["node-appwrite"];
  const lockedPackages = {};
  const pinnedDeps = {};
  const queue = [];

  for (const name of runtimeExternals) {
    const key = `node_modules/${name}`;
    const entry = packages[key];
    if (!entry || !entry.version) {
      throw new Error(`锁文件 ${source} 中缺少运行时依赖 ${name} 的精确解析信息`);
    }
    pinnedDeps[name] = entry.version;
    queue.push(key);
  }

  while (queue.length > 0) {
    const key = queue.shift();
    if (lockedPackages[key]) continue;
    const entry = packages[key];
    if (!entry) continue;
    lockedPackages[key] = entry;
    const depNames = [
      ...Object.keys(entry.dependencies ?? {}),
      ...Object.keys(entry.optionalDependencies ?? {}),
    ];
    for (const depName of depNames) {
      const nestedKey = `${key}/node_modules/${depName}`;
      const topKey = `node_modules/${depName}`;
      if (packages[nestedKey]) queue.push(nestedKey);
      else if (packages[topKey]) queue.push(topKey);
    }
  }

  const deployPackageJson = {
    name: rootPkg.name,
    version: rootPkg.version,
    private: true,
    type: "module",
    main: "dist/main.mjs",
    dependencies: pinnedDeps,
  };
  const deployLockJson = {
    name: rootPkg.name,
    version: rootPkg.version,
    lockfileVersion: 3,
    requires: true,
    packages: {
      "": {
        name: rootPkg.name,
        version: rootPkg.version,
        dependencies: pinnedDeps,
      },
      ...lockedPackages,
    },
  };
  const summary = Object.entries(lockedPackages)
    .map(([k, v]) => `${k.replace(/^node_modules\//, "")}@${v.version}`)
    .sort()
    .join(", ");
  return { deployPackageJson, deployLockJson, summary, lockSource: source };
}

function bundleFunction(spec) {
  fs.mkdirSync(path.dirname(spec.outMjs), { recursive: true });
  const extraFiles = [];
  if (spec.id === "core-api") {
    const root = path.resolve(CLOUD_DIR, "../packages/qb-core");
    execFileSync("cargo", ["build", "--locked", "--release", "--target", "wasm32-unknown-unknown",
      "--target-dir", path.join(root, "target")], { cwd: root, stdio: "inherit" });
    const wasm = path.join(root, "target/wasm32-unknown-unknown/release/superwzbc_qb_core.wasm");
    fs.copyFileSync(wasm, path.join(spec.dir, "dist/review.wasm"));
    extraFiles.push("dist/review.wasm");
  }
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

  const { deployPackageJson, deployLockJson, summary, lockSource } = buildLockedRuntimeFiles(spec);
  console.log(`[locked]  ${spec.id} (${lockSource}): ${summary}`);

  const stageDir = path.join(spec.dir, ".deploy-stage");
  fs.rmSync(stageDir, { recursive: true, force: true });
  fs.mkdirSync(path.join(stageDir, "dist"), { recursive: true });
  fs.copyFileSync(spec.outMjs, path.join(stageDir, "dist/main.mjs"));
  for (const file of extraFiles) fs.copyFileSync(path.join(spec.dir, file), path.join(stageDir, file));
  fs.writeFileSync(
    path.join(stageDir, "package.json"),
    `${JSON.stringify(deployPackageJson, null, 2)}\n`,
    "utf8"
  );
  fs.writeFileSync(
    path.join(stageDir, "package-lock.json"),
    `${JSON.stringify(deployLockJson, null, 2)}\n`,
    "utf8"
  );

  const tarPath = path.join(spec.dir, `${spec.id}.tar.gz`);
  try {
    execFileSync(
      "tar",
      ["-czf", tarPath, "-C", stageDir, "dist/main.mjs", ...extraFiles, "package.json", "package-lock.json"],
      { stdio: "inherit" }
    );
  } finally {
    fs.rmSync(stageDir, { recursive: true, force: true });
  }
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

  const deployed = [];
  const failures = [];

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
        commands: "npm ci --omit=dev",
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
    try {
      const tarBuf = fs.readFileSync(tarPath);
      const dep = await functions.createDeployment({
        functionId: spec.id,
        code: InputFile.fromBuffer(tarBuf, `${spec.id}.tar.gz`),
        activate: true,
        entrypoint: "dist/main.mjs",
        commands: "npm ci --omit=dev",
      });
      console.log(`[deploy]  ${spec.id} deployment=${dep.$id} status=${dep.status}`);

      // 轮询等待 Appwrite 云端构建就绪（严格校验终态为 ready，failed 或超时均视为失败）
      let finalDep = dep;
      for (let i = 0; i < 40; i++) {
        finalDep = await functions.getDeployment({
          functionId: spec.id,
          deploymentId: dep.$id,
        });
        if (finalDep.status === "ready" || finalDep.status === "failed") break;
        await new Promise((r) => setTimeout(r, 3000));
      }
      console.log(`[result]  ${spec.id} deployment=${dep.$id} status=${finalDep.status}`);
      if (finalDep.status !== "ready") {
        const reason =
          finalDep.status === "failed"
            ? "远端构建失败"
            : `等待部署就绪超时（最终状态：${finalDep.status}）`;
        console.error(`[error]   ${spec.id} ${reason}`);
        if (finalDep.buildLogs) {
          console.error(`[buildLogs] ${spec.id}:\n${finalDep.buildLogs}`);
        }
        failures.push(`${spec.id}: ${reason}`);
        continue;
      }
      deployed.push({ spec, deploymentId: dep.$id });
    } finally {
      // 清理临时打包文件
      try {
        fs.unlinkSync(tarPath);
      } catch {
        // ignore
      }
    }
  }

  // 逐个复核函数当前激活 deploymentId 与本次新建部署一致且 live=true，防止误报旧部署就绪
  for (const { spec, deploymentId } of deployed) {
    const fnInfo = await functions.get({ functionId: spec.id });
    if (fnInfo.deploymentId !== deploymentId || fnInfo.live !== true) {
      const msg = `激活部署校验失败（期望 deploymentId=${deploymentId} 且 live=true，实际 deploymentId=${fnInfo.deploymentId} live=${fnInfo.live}）`;
      console.error(`[error]   ${spec.id} ${msg}`);
      failures.push(`${spec.id}: ${msg}`);
    } else {
      console.log(
        `[ready]   ${spec.id} deploymentId=${fnInfo.deploymentId} live=${fnInfo.live}`
      );
    }
  }

  if (failures.length > 0) {
    console.error(`\n部署存在失败项：\n- ${failures.join("\n- ")}`);
    process.exit(1);
  }
}

deployAll().catch((err) => {
  console.error("部署失败：", err);
  process.exit(1);
});
