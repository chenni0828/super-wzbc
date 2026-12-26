import { Account, Client, Teams } from "node-appwrite";
import { ADMINS_TEAM_ID } from "../../../shared/constants.ts";
import { createCoreApiApp, runScheduledMaintenance, type PublicDownloadGuardCache } from "./app.ts";
import { AppwriteCloudStore } from "./repositories/appwriteStore.ts";
import type { AuthenticatedActor } from "./repositories/store.ts";

interface AppwriteFunctionContext {
  req: {
    method: string;
    path: string;
    queryString?: string;
    headers: Record<string, string>;
    bodyBinary?: Buffer;
    bodyRaw?: string;
  };
  res: {
    send: (body: string | Buffer, statusCode?: number, headers?: Record<string, string>) => unknown;
    binary?: (bytes: Buffer, statusCode?: number, headers?: Record<string, string>) => unknown;
    empty?: () => unknown;
  };
  log: (msg: string) => void;
  error: (msg: string) => void;
}

function createActorResolver(endpoint: string, projectId: string, apiKey: string) {
  const adminClient = new Client().setEndpoint(endpoint).setProject(projectId).setKey(apiKey);
  const teams = new Teams(adminClient);
  const adminsTeamId = process.env.ADMINS_TEAM_ID || ADMINS_TEAM_ID;

  return async (req: Request, checkAdmin = true): Promise<AuthenticatedActor | null> => {
    const jwt =
      req.headers.get("x-appwrite-user-jwt") ||
      (req.headers.get("authorization")?.startsWith("Bearer ")
        ? req.headers.get("authorization")!.slice(7).trim()
        : "");
    const session = req.headers.get("x-appwrite-session") || "";
    if (!jwt && !session) return null;

    try {
      const userClient = new Client().setEndpoint(endpoint).setProject(projectId);
      if (jwt) userClient.setJWT(jwt);
      else userClient.setSession(session);

      const account = new Account(userClient);
      const user = await account.get();
      let isAdmin = false;
      if (checkAdmin) {
        try {
          const memberships = await teams.listMemberships({ teamId: adminsTeamId });
          isAdmin = memberships.memberships.some(
            (m) => m.userId === user.$id && m.confirm
          );
        } catch {
          isAdmin = false;
        }
      }

      const mfaVerified = Boolean(user.mfa);
      return {
        userId: user.$id,
        email: user.email,
        isAdmin,
        mfaVerified,
      };
    } catch (error) {
      if ((error as { code?: number }).code === 401) return null;
      // 网络、限流或服务异常不能作为凭据失效的证据。
      throw error;
    }
  };
}

// 同一部署的热实例只复用公开下载策略，不缓存请求凭据或用户会话。
const publicGuardCache: PublicDownloadGuardCache = {};

export default async function main(context: AppwriteFunctionContext) {
  const endpoint = process.env.APPWRITE_FUNCTION_API_ENDPOINT || "https://sgp.cloud.appwrite.io/v1";
  const projectId = process.env.APPWRITE_FUNCTION_PROJECT_ID || "";
  const apiKey =
    context.req.headers["x-appwrite-key"] ||
    context.req.headers["X-Appwrite-Key"] ||
    process.env.APPWRITE_API_KEY ||
    "";

  const store = new AppwriteCloudStore({ endpoint, projectId, apiKey });

  if (context.req.headers["x-appwrite-trigger"] === "schedule") {
    const summary = await runScheduledMaintenance(store);
    context.log(`Maintenance completed: ${JSON.stringify(summary)}`);
    return context.res.send(JSON.stringify({ ok: true, data: summary }), 200, {
      "content-type": "application/json",
    });
  }

  const app = createCoreApiApp({
    store,
    announcementsRepo: store.createAnnouncementRepository(),
    resolveActor: createActorResolver(endpoint, projectId, apiKey),
    publicCacheTtlMs: 30_000,
    publicGuardCache,
  });

  const path = context.req.path || "/";
  const qs = context.req.queryString ? `?${context.req.queryString}` : "";
  const url = `https://core-api.internal${path}${qs}`;
  const method = context.req.method.toUpperCase();
  const body =
    method === "GET" || method === "HEAD"
      ? undefined
      : context.req.bodyRaw ?? context.req.bodyBinary?.toString("utf8");

  const webReq = new Request(url, {
    method,
    headers: context.req.headers,
    body,
  });

  const webRes = await app.fetch(webReq);
  const outHeaders: Record<string, string> = {};
  webRes.headers.forEach((v, k) => {
    outHeaders[k] = v;
  });
  if (webRes.status === 204 || webRes.status === 304) {
    return context.res.send("", webRes.status, outHeaders);
  }
  const contentType = (webRes.headers.get("content-type") ?? "").toLowerCase();
  if (
    contentType.startsWith("application/gzip") ||
    contentType.startsWith("application/octet-stream")
  ) {
    const buf = Buffer.from(await webRes.arrayBuffer());
    return typeof context.res.binary === "function"
      ? context.res.binary(buf, webRes.status, outHeaders)
      : context.res.send(buf, webRes.status, outHeaders);
  }
  const text = await webRes.text();
  return context.res.send(text, webRes.status, outHeaders);
}
