#!/usr/bin/env node
/**
 * SuperWZBC v0.3.0 静态网页端（/app, /admin, /oauth/consent）一键部署至 Appwrite Sites
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client, Sites } from "node-appwrite";
import { InputFile } from "node-appwrite/file";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, "../..");
const DIST_DIR = path.join(ROOT_DIR, "dist");

const ENDPOINT = process.env.APPWRITE_ENDPOINT || "https://sgp.cloud.appwrite.io/v1";
const PROJECT_ID = process.env.APPWRITE_PROJECT_ID || "";
const API_KEY = process.env.APPWRITE_API_KEY || "";
const SITE_ID = process.env.APPWRITE_SITE_ID || "superwzbc-web";

if (!PROJECT_ID || !API_KEY) {
  console.error("缺少 APPWRITE_PROJECT_ID 或 APPWRITE_API_KEY");
  process.exit(1);
}
if (!fs.existsSync(path.join(DIST_DIR, "index.html"))) {
  console.error("未找到 dist/index.html，请先在项目根目录执行 npm run build");
  process.exit(1);
}

const tarPath = path.join(ROOT_DIR, "cloud", `${SITE_ID}.tar.gz`);
execFileSync("tar", ["-czf", tarPath, "-C", DIST_DIR, "."], { stdio: "inherit" });

const client = new Client().setEndpoint(ENDPOINT).setProject(PROJECT_ID).setKey(API_KEY);
const sites = new Sites(client);

async function run() {
  const tarBuf = fs.readFileSync(tarPath);
  const dep = await sites.createDeployment({
    siteId: SITE_ID,
    code: InputFile.fromBuffer(tarBuf, `${SITE_ID}.tar.gz`),
    activate: true,
    outputDirectory: ".",
  });
  console.log(`[deploy] ${SITE_ID} deployment=${dep.$id} status=${dep.status}`);

  let finalDep = dep;
  for (let i = 0; i < 40; i++) {
    finalDep = await sites.getDeployment({ siteId: SITE_ID, deploymentId: dep.$id });
    if (finalDep.status === "ready" || finalDep.status === "failed") break;
    await new Promise((r) => setTimeout(r, 2500));
  }
  console.log(`[result] ${SITE_ID} status=${finalDep.status}`);
  if (finalDep.status === "failed") {
    console.error(finalDep.buildLogs);
    process.exit(1);
  }
  try {
    fs.unlinkSync(tarPath);
  } catch {
    // ignore
  }
}

run().catch((err) => {
  console.error("网页端部署失败：", err);
  process.exit(1);
});
