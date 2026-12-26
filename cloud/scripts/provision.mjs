#!/usr/bin/env node
/**
 * SuperWZBC Appwrite Cloud 幂等初始化脚本（IaC Provisioner）
 *
 * 包含私有表 `announcements`（recordJson 为 text）与 `announcement_feeds`（entriesJson 为 mediumtext），
 * 权限均设为 `[]`（仅服务端 API Key 访问，不开放给 Appwrite Client SDK）。
 * 上线顺序：获授权后先运行本脚本建表 -> 再部署 core-api -> 最后发布三端客户端。
 *
 * 环境变量：
 *   APPWRITE_ENDPOINT   默认 https://sgp.cloud.appwrite.io/v1
 *   APPWRITE_PROJECT_ID 必填：Appwrite 项目 ID
 *   APPWRITE_API_KEY    必填：具备 databases/tables/storage/teams 写权限的 Server API Key
 *   SCHOOL_ID           默认 wzbc（用于生成首批试点邀请码）
 *   SEED_INVITES        可选，默认 0（明确需要首次引导时再设置数量，避免重跑重复签发）
 */
import {
  Client,
  Compression,
  Permission,
  Role,
  Storage,
  TablesDB,
  TablesDBIndexType as IndexType,
  Teams,
} from "node-appwrite";
import { createHash, randomBytes } from "node:crypto";

const ENDPOINT = process.env.APPWRITE_ENDPOINT || "https://sgp.cloud.appwrite.io/v1";
const PROJECT_ID = process.env.APPWRITE_PROJECT_ID || "";
const API_KEY = process.env.APPWRITE_API_KEY || "";
const SCHOOL_ID = process.env.SCHOOL_ID || "wzbc";
const SEED_INVITES = Number(process.env.SEED_INVITES || "0");

const DATABASE_ID = "superwzbc_v3";
const BUCKET_ID = "sync_blobs";
const ADMINS_TEAM_ID = "admins";

if (!PROJECT_ID || !API_KEY) {
  console.error("缺少必填环境变量：APPWRITE_PROJECT_ID 与 APPWRITE_API_KEY");
  process.exit(1);
}

const client = new Client().setEndpoint(ENDPOINT).setProject(PROJECT_ID).setKey(API_KEY);
const tablesDb = new TablesDB(client);
const storage = new Storage(client);
const teams = new Teams(client);

async function ensure(label, fn) {
  try {
    await fn();
    console.log(`[created] ${label}`);
  } catch (err) {
    if (err?.code === 409) {
      console.log(`[exists]  ${label}`);
      return;
    }
    throw err;
  }
}

async function run() {
  console.log(`正在初始化 Appwrite 项目 ${PROJECT_ID} (${ENDPOINT})...`);

  await ensure(`Database ${DATABASE_ID}`, () =>
    tablesDb.create({ databaseId: DATABASE_ID, name: "SuperWZBC v3" })
  );

  await ensure(`Bucket ${BUCKET_ID}`, () =>
    storage.createBucket({
      bucketId: BUCKET_ID,
      name: "Sync Blobs (Private)",
      permissions: [],
      fileSecurity: true,
      enabled: true,
      maximumFileSize: 5 * 1024 * 1024,
      compression: Compression.None,
      encryption: true,
      antivirus: false,
    })
  );

  await ensure(`Team ${ADMINS_TEAM_ID}`, () =>
    teams.create({ teamId: ADMINS_TEAM_ID, name: "SuperWZBC Admins" })
  );

  const tableSpecs = [
    {
      id: "invite_codes",
      name: "Invite Codes",
      rowSecurity: true,
      columns: [
        ["string", "codeHash", 64, true],
        ["string", "codePreview", 24, true],
        ["string", "schoolId", 32, true],
        ["integer", "maxUses", true],
        ["integer", "usedCount", true],
        ["string", "expiresAt", 40, true],
        ["boolean", "revoked", true],
        ["string", "note", 160, false],
        ["string", "createdBy", 64, true],
        ["string", "createdAt", 40, true],
      ],
      indexes: [["idx_school", IndexType.Key, ["schoolId"]]],
    },
    {
      id: "user_profiles",
      name: "User Profiles",
      rowSecurity: true,
      columns: [
        ["string", "userId", 64, true],
        ["string", "email", 180, true],
        ["string", "displayName", 64, false],
        ["string", "schoolId", 32, true],
        ["string", "status", 24, true],
        ["string", "inviteCodeHash", 64, true],
        ["string", "tier", 24, true],
        ["integer", "customFullDaily", false],
        ["integer", "customProgressDaily", false],
        ["integer", "customMcpDaily", false],
        ["string", "createdAt", 40, true],
      ],
      indexes: [["idx_email", IndexType.Unique, ["email"]]],
    },
    {
      id: "quota_policies",
      name: "Quota Policies",
      rowSecurity: true,
      columns: [
        ["string", "policyId", 32, true],
        ["integer", "version", true],
        ["boolean", "writePaused", true],
        ["integer", "normalFullDaily", true],
        ["integer", "normalProgressDaily", true],
        ["integer", "normalMcpDaily", true],
        ["boolean", "adminBypassPersonalQuota", true],
        ["boolean", "adminFollowGlobalBudget", true],
        ["integer", "backupRetentionCount", true],
        ["integer", "maxChunkBytes", true],
        ["float", "budgetRatio", true],
        ["string", "updatedBy", 64, true],
        ["string", "updatedAt", 40, true],
      ],
      indexes: [],
    },
    {
      id: "global_usage_shards",
      name: "Global Usage Shards",
      rowSecurity: true,
      columns: [
        ["string", "shardKey", 32, true],
        ["string", "period", 16, true],
        ["integer", "shardIndex", true],
        ["integer", "dbReads", true],
        ["integer", "dbWrites", true],
        ["integer", "storageBytes", true],
        ["integer", "bandwidthBytes", true],
        ["integer", "functionExecutions", true],
        ["float", "functionGbHours", true],
      ],
      indexes: [["idx_period", IndexType.Key, ["period"]]],
    },
    {
      id: "user_daily_usage",
      name: "User Daily Usage",
      rowSecurity: true,
      columns: [
        ["string", "key", 80, true],
        ["string", "userId", 64, true],
        ["string", "date", 16, true],
        ["integer", "fullCount", true],
        ["integer", "progressCount", true],
        ["integer", "mcpCalls", true],
      ],
      indexes: [["idx_user_date", IndexType.Unique, ["userId", "date"]]],
    },
    {
      id: "sync_heads",
      name: "Sync Heads",
      rowSecurity: true,
      columns: [
        ["string", "userId", 64, true],
        ["string", "schoolId", 32, true],
        ["integer", "headVersion", true],
        ["string", "manifestFileId", 64, false],
        ["string", "contentSha256", 64, false],
        ["string", "mcpSnapshotFileId", 64, false],
        ["string", "backupRefsJson", 4096, false],
        ["integer", "totalStorageBytes", true],
        ["string", "updatedAt", 40, true],
      ],
      indexes: [],
    },
    {
      id: "sync_batches",
      name: "Sync Batches",
      rowSecurity: true,
      columns: [
        ["string", "batchId", 64, true],
        ["string", "userId", 64, true],
        ["string", "schoolId", 32, true],
        ["string", "kind", 24, true],
        ["string", "contentSha256", 64, true],
        ["string", "status", 24, true],
        ["string", "stagingFileId", 64, false],
        ["string", "receiptJson", 2048, false],
        ["string", "createdAt", 40, true],
      ],
      indexes: [["idx_status_created", IndexType.Key, ["status", "createdAt"]]],
    },
    {
      id: "mcp_grants",
      name: "MCP Grants",
      rowSecurity: true,
      columns: [
        ["string", "userId", 64, true],
        ["string", "schoolId", 32, true],
        ["string", "revokedBefore", 40, true],
        ["boolean", "allowStudy", true],
        ["boolean", "allowSchedule", true],
        ["boolean", "allowExams", true],
        ["boolean", "allowTasks", true],
        ["boolean", "allowCountdowns", true],
        ["string", "updatedAt", 40, true],
      ],
      indexes: [],
    },
    {
      id: "official_catalog",
      name: "Official Catalog",
      rowSecurity: true,
      columns: [
        ["string", "itemId", 64, true],
        ["string", "schoolId", 32, true],
        ["string", "kind", 24, true],
        ["integer", "version", true],
        ["string", "title", 128, true],
        ["string", "summary", 600, false],
        ["boolean", "active", true],
        ["string", "startsAt", 40, false],
        ["string", "endsAt", 40, false],
        ["string", "fileId", 64, false],
        ["string", "contentSha256", 64, false],
        ["integer", "questionCount", false],
        ["integer", "byteLength", false],
        ["string", "externalUrl", 512, false],
        ["string", "updatedBy", 64, true],
        ["string", "updatedAt", 40, true],
      ],
      indexes: [["idx_school_kind", IndexType.Key, ["schoolId", "kind"]]],
    },
    {
      id: "official_bank_feeds",
      name: "Official Bank Feeds",
      // 每校一行公开云题库汇总；仅服务端 API Key 可读，公开访问统一经 Core API GET /official-banks
      permissions: [],
      rowSecurity: true,
      columns: [
        ["string", "schoolId", 32, true],
        ["integer", "revision", true],
        ["mediumtext", "entriesJson", true],
        ["string", "updatedAt", 40, true],
      ],
      indexes: [],
    },
    {
      id: "announcements",
      name: "Announcements",
      // 仅服务端 API Key 可访问，禁止开放给 Appwrite Client SDK
      permissions: [],
      rowSecurity: true,
      columns: [
        ["string", "schoolId", 32, true],
        ["integer", "revision", true],
        ["text", "recordJson", true],
        ["string", "lastMutationId", 64, false],
        ["string", "updatedAt", 40, true],
      ],
      indexes: [["idx_school_updated", IndexType.Key, ["schoolId", "updatedAt"]]],
    },
    {
      id: "announcement_feeds",
      name: "Announcement Feeds",
      // 每校一行公开汇总；仅服务端 API Key 可读，公开访问一律经 Core API GET /announcements 白名单输出
      permissions: [],
      rowSecurity: true,
      columns: [
        ["string", "schoolId", 32, true],
        ["integer", "revision", true],
        ["mediumtext", "entriesJson", true],
        ["string", "updatedAt", 40, true],
      ],
      indexes: [],
    },
    {
      id: "admin_audit_logs",
      name: "Admin Audit Logs",
      rowSecurity: true,
      columns: [
        ["string", "logId", 64, true],
        ["string", "operatorId", 64, true],
        ["string", "action", 64, true],
        ["string", "target", 128, true],
        ["string", "beforeJson", 4096, false],
        ["string", "afterJson", 4096, false],
        ["string", "createdAt", 40, true],
      ],
      indexes: [["idx_created", IndexType.Key, ["createdAt"]]],
    },
  ];

  for (const spec of tableSpecs) {
    await ensure(`Table ${spec.id}`, () =>
      tablesDb.createTable({
        databaseId: DATABASE_ID,
        tableId: spec.id,
        name: spec.name,
        permissions: spec.permissions ?? [Permission.read(Role.team(ADMINS_TEAM_ID))],
        rowSecurity: spec.rowSecurity,
      })
    );

    for (const col of spec.columns) {
      const [type, key, arg3, arg4] = col;
      await ensure(`  Column ${spec.id}.${key}`, () => {
        if (type === "string") {
          return tablesDb.createStringColumn({
            databaseId: DATABASE_ID,
            tableId: spec.id,
            key,
            size: arg3,
            required: arg4,
          });
        }
        if (type === "text") {
          return tablesDb.createTextColumn({
            databaseId: DATABASE_ID,
            tableId: spec.id,
            key,
            required: arg3,
          });
        }
        if (type === "mediumtext") {
          return tablesDb.createMediumtextColumn({
            databaseId: DATABASE_ID,
            tableId: spec.id,
            key,
            required: arg3,
          });
        }
        if (type === "integer") {
          return tablesDb.createIntegerColumn({
            databaseId: DATABASE_ID,
            tableId: spec.id,
            key,
            required: arg3,
          });
        }
        if (type === "float") {
          return tablesDb.createFloatColumn({
            databaseId: DATABASE_ID,
            tableId: spec.id,
            key,
            required: arg3,
          });
        }
        return tablesDb.createBooleanColumn({
          databaseId: DATABASE_ID,
          tableId: spec.id,
          key,
          required: arg3,
        });
      });
    }

    // 等待异步列全部进入 available 状态后再创建索引与初始行
    for (let attempt = 0; attempt < 30; attempt++) {
      const colList = await tablesDb.listColumns({
        databaseId: DATABASE_ID,
        tableId: spec.id,
      });
      const cols = colList.columns ?? [];
      if (cols.length >= spec.columns.length && cols.every((c) => c.status === "available")) {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 600));
    }

    for (const [idxKey, idxType, columns] of spec.indexes) {
      await ensure(`  Index ${spec.id}.${idxKey}`, () =>
        tablesDb.createIndex({
          databaseId: DATABASE_ID,
          tableId: spec.id,
          key: idxKey,
          type: idxType,
          columns,
        })
      );
    }
  }

  // 写入默认全站额度策略
  await ensure("Seed active quota policy", () =>
    tablesDb.createRow({
      databaseId: DATABASE_ID,
      tableId: "quota_policies",
      rowId: "active",
      data: {
        policyId: "active",
        version: 1,
        writePaused: false,
        normalFullDaily: 1,
        normalProgressDaily: 3,
        normalMcpDaily: 60,
        adminBypassPersonalQuota: true,
        adminFollowGlobalBudget: true,
        backupRetentionCount: 2,
        maxChunkBytes: 2 * 1024 * 1024,
        budgetRatio: 0.8,
        updatedBy: "provision",
        updatedAt: new Date().toISOString(),
      },
    })
  );
  await ensure("Seed quota policy history v1", () =>
    tablesDb.createRow({
      databaseId: DATABASE_ID,
      tableId: "quota_policies",
      rowId: "v_1",
      data: {
        policyId: "v_1",
        version: 1,
        writePaused: false,
        normalFullDaily: 1,
        normalProgressDaily: 3,
        normalMcpDaily: 60,
        adminBypassPersonalQuota: true,
        adminFollowGlobalBudget: true,
        backupRetentionCount: 2,
        maxChunkBytes: 2 * 1024 * 1024,
        budgetRatio: 0.8,
        updatedBy: "provision",
        updatedAt: new Date().toISOString(),
      },
    })
  );

  // 可选生成首批试点邀请码
  if (SEED_INVITES > 0) {
    const alphabet = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";
    const createdCodes = [];
    const now = new Date();
    const expiresAt = new Date(now.getTime() + 30 * 86400 * 1000).toISOString();
    for (let i = 0; i < SEED_INVITES; i++) {
      const seg = () =>
        Array.from(randomBytes(4))
          .map((b) => alphabet[b % alphabet.length])
          .join("");
      const code = `${SCHOOL_ID.slice(0, 4).toUpperCase()}-${seg()}-${seg()}`;
      const codeHash = createHash("sha256")
        .update(`superwzbc:invite:v3:${code.trim().toUpperCase().replace(/\s+/g, "")}`)
        .digest("hex");
      await tablesDb.createRow({
        databaseId: DATABASE_ID,
        tableId: "invite_codes",
        rowId: codeHash.slice(0, 36),
        data: {
          codeHash,
          codePreview: `${code.slice(0, 9)}****`,
          schoolId: SCHOOL_ID,
          maxUses: 1,
          usedCount: 0,
          expiresAt,
          revoked: false,
          note: "pilot-bootstrap",
          createdBy: "provision",
          createdAt: now.toISOString(),
        },
      });
      createdCodes.push(code);
    }
    console.log("\n已生成首批试点邀请码（请妥善保存，数据库仅保存哈希）：");
    for (const c of createdCodes) console.log(`  - ${c}`);
  }

  console.log("\nAppwrite Cloud v0.3.0 初始化完成！");
}

run().catch((err) => {
  console.error("初始化失败：", err);
  process.exit(1);
});
