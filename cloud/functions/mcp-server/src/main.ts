import { AppwriteCloudStore } from "../../core-api/src/repositories/appwriteStore.ts";
import { createJwksTokenVerifier, createMcpServerApp } from "./server.ts";

interface AppwriteFunctionContext {
  req: {
    method: string;
    path: string;
    queryString?: string;
    headers: Record<string, string>;
    bodyRaw?: string;
  };
  res: {
    send: (body: string, statusCode?: number, headers?: Record<string, string>) => unknown;
  };
}

export default async function main(context: AppwriteFunctionContext) {
  const endpoint = process.env.APPWRITE_FUNCTION_API_ENDPOINT || "https://sgp.cloud.appwrite.io/v1";
  const projectId = process.env.APPWRITE_FUNCTION_PROJECT_ID || "";
  const apiKey =
    context.req.headers["x-appwrite-key"] ||
    context.req.headers["X-Appwrite-Key"] ||
    process.env.APPWRITE_API_KEY ||
    "";
  const configuredResource =
    process.env.MCP_RESOURCE_ORIGIN ||
    `https://${context.req.headers.host || "mcp.superwzbc.local"}`;
  const resourceOrigin = configuredResource.endsWith("/mcp")
    ? configuredResource.slice(0, -4)
    : configuredResource;
  const resourceAudience = `${resourceOrigin.replace(/\/$/, "")}/mcp`;
  const appwriteOrigin = endpoint.replace(/\/v1\/?$/, "");
  const authServerOrigin =
    process.env.OAUTH_AUTH_SERVER_ORIGIN ||
    `${appwriteOrigin}/v1/oauth2/${projectId}`;
  const expectedIssuer = process.env.OAUTH_ISSUER || authServerOrigin;
  const jwksUrl =
    process.env.OAUTH_JWKS_URL ||
    `${authServerOrigin.replace(/\/$/, "")}/.well-known/jwks.json`;

  const store = new AppwriteCloudStore({ endpoint, projectId, apiKey });
  const app = createMcpServerApp({
    store,
    verifyBearerToken: createJwksTokenVerifier(
      jwksUrl,
      expectedIssuer,
      resourceAudience
    ),
    resourceOrigin,
    authorizationServerOrigin: authServerOrigin,
  });

  const qs = context.req.queryString ? `?${context.req.queryString}` : "";
  const url = `https://mcp.internal${context.req.path || "/"}${qs}`;
  const method = context.req.method.toUpperCase();
  const webReq = new Request(url, {
    method,
    headers: context.req.headers,
    body: method === "GET" || method === "HEAD" ? undefined : context.req.bodyRaw,
  });

  const webRes = await app.fetch(webReq);
  const text = await webRes.text();
  const outHeaders: Record<string, string> = {};
  webRes.headers.forEach((v, k) => {
    outHeaders[k] = v;
  });
  return context.res.send(text, webRes.status, outHeaders);
}
