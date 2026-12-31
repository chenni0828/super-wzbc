import { Hono } from "hono";
import { gunzipSync } from "node:zlib";
import { createRemoteJWKSet, jwtVerify } from "jose";
import { beijingDateKey, billingCycleKey } from "../../../shared/constants.ts";
import type { CloudStore, McpGrantRecord } from "../../core-api/src/repositories/store.ts";

export interface McpTokenClaims {
  sub: string; // Appwrite userId
  iat: number; // Unix seconds
  exp: number; // Unix seconds
  scope: string; // space-separated OAuth 2.1 scopes
  aud?: string | string[];
  iss?: string;
}

export interface McpSnapshotDocument {
  schemaVersion?: number;
  generatedAt: string;
  schoolId?: string;
  study?: {
    reviewPlan?: unknown;
    weakTopics?: unknown;
    wrongQuestions?: unknown;
  };
  schedule?: unknown;
  exams?: unknown;
  tasks?: unknown;
  countdowns?: unknown;
}

export interface McpServerDeps {
  store: CloudStore;
  verifyBearerToken: (token: string) => Promise<McpTokenClaims | null>;
  resourceOrigin: string;
  authorizationServerOrigin: string;
  now?: () => Date;
}

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

const MCP_TOOLS = [
  {
    name: "get_review_plan",
    category: "study" as const,
    requiredScope: "study:read",
    description: "查询当前用户的今日复习计划、待复习题数及各题库学习进度摘要（只读）。",
    inputSchema: {
      type: "object",
      properties: {
        bankId: { type: "string", description: "可选：按题库 ID 过滤" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "get_weak_topics",
    category: "study" as const,
    requiredScope: "study:read",
    description: "查询当前用户的薄弱章节与错题高发知识点汇总（只读）。",
    inputSchema: {
      type: "object",
      properties: {
        bankId: { type: "string", description: "可选：按题库 ID 过滤" },
        limit: { type: "number", description: "最多返回条数（1-30）" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "get_wrong_questions",
    category: "study" as const,
    requiredScope: "study:read",
    description: "查询当前用户的错题摘要列表（含章节、题型、题干、解析与笔记，只读）。",
    inputSchema: {
      type: "object",
      properties: {
        bankId: { type: "string", description: "可选：按题库 ID 过滤" },
        limit: { type: "number", description: "最多返回题数（1-50）" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "get_schedule",
    category: "schedule" as const,
    requiredScope: "schedule:read",
    description: "查询用户已同步至云端的课表副本（需用户单独开启课表 MCP 授权，只读）。",
    inputSchema: {
      type: "object",
      properties: {
        weekday: { type: "number", description: "可选：按星期 1-7 过滤" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "get_exam_schedule",
    category: "exams" as const,
    requiredScope: "exams:read",
    description: "查询用户已同步至云端的考试安排副本（需用户单独开启考试 MCP 授权，只读）。",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "get_pending_tasks",
    category: "tasks" as const,
    requiredScope: "tasks:read",
    description: "查询用户已同步至云端的学习通待办脱敏列表（不含跳转认证链接，需单独开启待办 MCP 授权）。",
    inputSchema: {
      type: "object",
      properties: {
        status: { type: "string", enum: ["pending", "overdue", "all"] },
      },
      additionalProperties: false,
    },
  },
  {
    name: "get_countdowns",
    category: "countdowns" as const,
    requiredScope: "countdowns:read",
    description: "查询用户已同步的倒计时清单（需用户开启倒计时 MCP 授权，只读）。",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
] as const;

function hasScope(scopeStr: string, required: string): boolean {
  const scopes = new Set(scopeStr.split(/\s+/).filter(Boolean));
  return scopes.has(required) || scopes.has("all:read");
}

function isGrantAllowed(grant: McpGrantRecord, category: (typeof MCP_TOOLS)[number]["category"]): boolean {
  switch (category) {
    case "study":
      return grant.allowStudy;
    case "schedule":
      return grant.allowSchedule;
    case "exams":
      return grant.allowExams;
    case "tasks":
      return grant.allowTasks;
    case "countdowns":
      return grant.allowCountdowns;
  }
}

function rpcResult(id: string | number | null | undefined, result: unknown) {
  return {
    jsonrpc: "2.0",
    id: id ?? null,
    result,
  };
}

function rpcError(id: string | number | null | undefined, code: number, message: string) {
  return {
    jsonrpc: "2.0",
    id: id ?? null,
    error: { code, message },
  };
}

function setBearerChallenge(
  c: { header: (name: string, value: string) => unknown },
  resourceOrigin: string
) {
  c.header(
    "WWW-Authenticate",
    `Bearer resource_metadata="${resourceOrigin.replace(/\/$/, "")}/.well-known/oauth-protected-resource"`
  );
}

function jsonByteLength(payload: unknown): number {
  return Buffer.byteLength(JSON.stringify(payload), "utf8");
}

/**
 * 基于 Appwrite 2.0 OAuth 2.1 JWKS 的默认 Bearer JWT 校验器。
 */
export function createJwksTokenVerifier(
  jwksUrl: string,
  expectedIssuer: string,
  expectedAudience: string
) {
  const jwks = createRemoteJWKSet(new URL(jwksUrl));
  return async (token: string): Promise<McpTokenClaims | null> => {
    try {
      const { payload, protectedHeader } = await jwtVerify(token, jwks, {
        issuer: expectedIssuer,
        audience: expectedAudience,
      });
      const tokenType = protectedHeader.typ?.toLowerCase();
      if (tokenType !== "at+jwt" && tokenType !== "application/at+jwt") {
        return null;
      }
      if (typeof payload.sub !== "string" || typeof payload.iat !== "number" || typeof payload.exp !== "number") {
        return null;
      }
      return {
        sub: payload.sub,
        iat: payload.iat,
        exp: payload.exp,
        scope: typeof payload.scope === "string" ? payload.scope : "",
        aud: payload.aud,
        iss: payload.iss,
      };
    } catch {
      return null;
    }
  };
}

/**
 * SuperWZBC v0.3.0 Function 2 (`mcp-server`)：
 * - 无状态 Streamable HTTP JSON-RPC 2.0 MCP 服务器
 * - OAuth 2.1 Protected Resource Metadata (`/.well-known/oauth-protected-resource`)
 * - 1-read `mcp_grants.revokedBefore` 校验：彻底弥补 Appwrite OAuth 2.1 JWT 最长 1 小时撤销延迟
 * - 只读 `mcp_snapshot.json` 脱敏快照，绝不访问任何校园凭证、原始缓存或管理员表
 */
export function createMcpServerApp(deps: McpServerDeps) {
  const app = new Hono();
  const getNow = () => (deps.now ? deps.now() : new Date());

  // RFC 9728 OAuth 2.1 Protected Resource Metadata (MCP Discovery)
  app.get("/.well-known/oauth-protected-resource", (c) =>
    c.json({
      resource: `${deps.resourceOrigin.replace(/\/$/, "")}/mcp`,
      authorization_servers: [deps.authorizationServerOrigin.replace(/\/$/, "")],
      bearer_methods_supported: ["header"],
      scopes_supported: [
        "study:read",
        "schedule:read",
        "exams:read",
        "tasks:read",
        "countdowns:read",
      ],
    })
  );

  app.get("/health", (c) =>
    c.json({
      ok: true,
      service: "superwzbc-mcp-server",
      version: "0.3.10",
      protocolVersion: "2025-03-26",
      oauthConfigured:
        Boolean(deps.authorizationServerOrigin) &&
        deps.authorizationServerOrigin.includes("/oauth2/") &&
        /^https?:\/\//i.test(deps.resourceOrigin),
      timestamp: getNow().toISOString(),
    })
  );

  app.post("/mcp", async (c) => {
    const authHeader = c.req.header("authorization") ?? "";
    const bearer = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
    if (!bearer) {
      setBearerChallenge(c, deps.resourceOrigin);
      return c.json(rpcError(null, -32001, "缺少 OAuth Bearer 令牌"), 401);
    }

    const claims = await deps.verifyBearerToken(bearer);
    if (!claims) {
      setBearerChallenge(c, deps.resourceOrigin);
      return c.json(rpcError(null, -32001, "无效或已过期的 OAuth 令牌"), 401);
    }

    const now = getNow();
    if (claims.exp * 1000 <= now.getTime()) {
      setBearerChallenge(c, deps.resourceOrigin);
      return c.json(rpcError(null, -32001, "OAuth 令牌已过期"), 401);
    }

    const body = (await c.req.json().catch(() => null)) as JsonRpcRequest | null;
    if (!body || typeof body.method !== "string") {
      return c.json(rpcError(null, -32600, "无效的 JSON-RPC 请求"), 400);
    }

    // 1-read 检查用户资料 + MCP 即时撤权水位线（revokedBefore）
    const [profile, grant, policy] = await Promise.all([
      deps.store.getUserProfile(claims.sub),
      deps.store.getMcpGrant(claims.sub),
      deps.store.getActivePolicy(),
    ]);

    if (!profile || profile.status !== "active") {
      return c.json(rpcError(body.id, -32003, "账号不存在或已停用"), 403);
    }
    if (!grant) {
      return c.json(rpcError(body.id, -32003, "用户尚未开启 MCP 访问授权"), 403);
    }

    const revokedAtMs = Date.parse(grant.revokedBefore);
    const issuedAtMs = claims.iat * 1000;
    if (!Number.isNaN(revokedAtMs) && issuedAtMs <= revokedAtMs) {
      setBearerChallenge(c, deps.resourceOrigin);
      return c.json(
        rpcError(body.id, -32001, "该 MCP 授权已被用户立即撤销，请重新授权"),
        401
      );
    }

    // 检查全站预算是否触及 100% 熔断
    const period = billingCycleKey(now);
    await deps.store.incrementGlobalUsageShard(profile.userId, period, {
      functionExecutions: 1,
    });
    const recordResponseBytes = async (payload: unknown) => {
      await deps.store.incrementGlobalUsageShard(profile.userId, period, {
        bandwidthBytes: jsonByteLength(payload),
      });
    };
    const globalUsage = await deps.store.getAggregatedGlobalUsage(period, policy.budgetRatio);
    if (globalUsage.level === "block") {
      return c.json(
        rpcError(body.id, -32029, "云端服务本月业务预算已达上限，MCP 查询暂时暂停"),
        429
      );
    }

    switch (body.method) {
      case "initialize": {
        const responseBody = rpcResult(body.id, {
          protocolVersion: "2025-03-26",
          capabilities: {
            tools: { listChanged: false },
          },
          serverInfo: {
            name: "superwzbc-mcp",
            version: "0.3.10",
          },
        });
        await recordResponseBytes(responseBody);
        return c.json(responseBody);
      }

      case "notifications/initialized": {
        return c.body(null, 204);
      }

      case "ping": {
        const responseBody = rpcResult(body.id, {});
        await recordResponseBytes(responseBody);
        return c.json(responseBody);
      }

      case "tools/list": {
        // 仅暴露当前 OAuth Scope 与用户 MCP 开关同时允许的只读工具
        const visibleTools = MCP_TOOLS.filter(
          (tool) => hasScope(claims.scope, tool.requiredScope) && isGrantAllowed(grant, tool.category)
        ).map((tool) => ({
          name: tool.name,
          description: tool.description,
          inputSchema: tool.inputSchema,
          annotations: {
            readOnlyHint: true,
            destructiveHint: false,
            idempotentHint: true,
          },
        }));
        const responseBody = rpcResult(body.id, { tools: visibleTools });
        await recordResponseBytes(responseBody);
        return c.json(responseBody);
      }

      case "tools/call": {
        const toolName = typeof body.params?.name === "string" ? body.params.name : "";
        const args = (body.params?.arguments ?? {}) as Record<string, unknown>;
        const tool = MCP_TOOLS.find((t) => t.name === toolName);
        if (!tool) {
          const responseBody = rpcError(body.id, -32602, `未知或不支持的 MCP 工具：${toolName}`);
          await recordResponseBytes(responseBody);
          return c.json(responseBody, 400);
        }
        if (!hasScope(claims.scope, tool.requiredScope)) {
          const responseBody = rpcError(
            body.id,
            -32003,
            `当前 OAuth 令牌缺少权限范围 ${tool.requiredScope}`
          );
          await recordResponseBytes(responseBody);
          return c.json(responseBody, 403);
        }
        if (!isGrantAllowed(grant, tool.category)) {
          const responseBody = rpcError(
            body.id,
            -32003,
            `用户未开启「${tool.category}」类数据的 MCP 访问开关`
          );
          await recordResponseBytes(responseBody);
          return c.json(responseBody, 403);
        }

        const dateKey = beijingDateKey(now);
        const limit = profile.customMcpDaily ?? policy.normalMcpDaily;
        const quota = await deps.store.incrementMcpCallAtomically(
          profile.userId,
          dateKey,
          limit
        );
        if (!quota.allowed) {
          const responseBody = rpcError(
            body.id,
            -32029,
            `今日 MCP 调用额度已用完（上限 ${limit} 次/天）`
          );
          await recordResponseBytes(responseBody);
          return c.json(responseBody, 429);
        }
        await deps.store.incrementGlobalUsageShard(profile.userId, period, {
          dbReads: 3,
          dbWrites: 1,
        });

        const head = await deps.store.getSyncHead(profile.userId);
        if (!head || head.schoolId !== profile.schoolId || !head.mcpSnapshotFileId) {
          const responseBody = rpcResult(body.id, {
            content: [
              {
                type: "text",
                text: JSON.stringify(
                  {
                    syncedAt: null,
                    schoolId: profile.schoolId,
                    data: null,
                    message: "尚未有已同步到云端的快照数据，请先在客户端完成一次云同步",
                  },
                  null,
                  2
                ),
              },
            ],
          });
          await recordResponseBytes(responseBody);
          return c.json(responseBody);
        }

        const blob = await deps.store.getPrivateBlob(head.mcpSnapshotFileId);
        if (!blob || blob.ownerUserId !== profile.userId) {
          const responseBody = rpcError(body.id, -32003, "快照归属校验失败，拒绝读取");
          await recordResponseBytes(responseBody);
          return c.json(responseBody, 403);
        }

        let snapshot: McpSnapshotDocument;
        try {
          const isGzip = blob.bytes.length >= 2 && blob.bytes[0] === 0x1f && blob.bytes[1] === 0x8b;
          const rawText = (
            isGzip
              ? gunzipSync(blob.bytes, { maxOutputLength: 8 * 1024 * 1024 })
              : Buffer.from(blob.bytes)
          ).toString("utf8");
          snapshot = JSON.parse(rawText) as McpSnapshotDocument;
        } catch {
          const responseBody = rpcError(body.id, -32603, "云端 MCP 快照解析失败");
          await recordResponseBytes(responseBody);
          return c.json(responseBody, 500);
        }

        const payload = selectToolData(tool.name, snapshot, args, dateKey);
        const responseBody = rpcResult(body.id, {
          content: [
            {
              type: "text",
              text: JSON.stringify(
                {
                  tool: tool.name,
                  schoolId: profile.schoolId,
                  syncedAt: snapshot.generatedAt ?? head.updatedAt,
                  data: payload,
                },
                null,
                2
              ),
            },
          ],
        });
        await recordResponseBytes(responseBody);
        return c.json(responseBody);
      }

      default: {
        const responseBody = rpcError(body.id, -32601, `不支持的方法：${body.method}`);
        await recordResponseBytes(responseBody);
        return c.json(responseBody, 400);
      }
    }
  });

  return app;
}

export function selectToolData(
  toolName: (typeof MCP_TOOLS)[number]["name"],
  snapshot: McpSnapshotDocument,
  args: Record<string, unknown>,
  dateKey: string
): unknown {
  const bankId = typeof args.bankId === "string" && args.bankId.trim() ? args.bankId.trim() : null;
  const limit =
    typeof args.limit === "number" && Number.isFinite(args.limit)
      ? Math.max(1, Math.min(50, Math.floor(args.limit)))
      : 20;

  switch (toolName) {
    case "get_review_plan": {
      const plan = snapshot.study?.reviewPlan ?? null;
      if (!Array.isArray(plan)) return plan;
      return plan.filter(item => !bankId || item?.bankId === bankId).map(item => {
        if (!item || typeof item !== "object") return item;
        const { dueChanges, ...row } = item;
        if (Array.isArray(dueChanges)) {
          for (const change of dueChanges) {
            if (Array.isArray(change) && typeof change[0] === "string" && change[0] <= dateKey &&
                Number.isSafeInteger(change[1]) && change[1] >= 0) row.dueCount = change[1];
          }
        }
        return row;
      });
    }
    case "get_weak_topics": {
      const topics = Array.isArray(snapshot.study?.weakTopics) ? snapshot.study.weakTopics : [];
      const filtered = bankId
        ? topics.filter((item) => (item as Record<string, unknown>)?.bankId === bankId)
        : topics;
      return filtered.slice(0, limit);
    }
    case "get_wrong_questions": {
      const wrongs = Array.isArray(snapshot.study?.wrongQuestions)
        ? snapshot.study.wrongQuestions
        : [];
      const filtered = bankId
        ? wrongs.filter((item) => (item as Record<string, unknown>)?.bankId === bankId)
        : wrongs;
      return filtered.slice(0, limit);
    }
    case "get_schedule": {
      const schedule = snapshot.schedule ?? null;
      if (
        typeof args.weekday === "number" &&
        schedule &&
        typeof schedule === "object" &&
        Array.isArray((schedule as Record<string, unknown>).courses)
      ) {
        const s = schedule as Record<string, unknown>;
        return {
          ...s,
          courses: (s.courses as Array<Record<string, unknown>>).filter(
            (c) => c.weekday === args.weekday
          ),
        };
      }
      return schedule;
    }
    case "get_exam_schedule":
      return snapshot.exams ?? null;
    case "get_pending_tasks": {
      const tasks = snapshot.tasks ?? null;
      const status = typeof args.status === "string" ? args.status : "all";
      if (
        status !== "all" &&
        tasks &&
        typeof tasks === "object" &&
        Array.isArray((tasks as Record<string, unknown>).items)
      ) {
        const t = tasks as Record<string, unknown>;
        return {
          ...t,
          items: (t.items as Array<Record<string, unknown>>).filter((i) => i.status === status),
        };
      }
      return tasks;
    }
    case "get_countdowns":
      return snapshot.countdowns ?? [];
  }
}
