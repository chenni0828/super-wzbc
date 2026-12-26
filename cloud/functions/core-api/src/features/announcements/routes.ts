import type { Hono } from "hono";
import type { ApiResponse } from "../../../../../shared/contracts.ts";
import type { AuthenticatedActor, UserProfileRecord } from "../../repositories/store.ts";
import type { AnnouncementRepository } from "./repository.ts";
import {
  getPublicAnnouncementsFeed,
  listAdminAnnouncements,
  mutateAdminAnnouncement,
} from "./service.ts";

export type AdminGuardResult =
  | { ok: true; actor: AuthenticatedActor; profile: UserProfileRecord }
  | { ok: false; status: number; response: ApiResponse<null> };

export interface AnnouncementRouteDeps {
  repo: AnnouncementRepository;
  requireAdmin: (req: Request) => Promise<AdminGuardResult>;
  getNow: () => Date;
}

function jsonResponse(
  c: { json: (body: unknown, status?: number) => Response; header: (k: string, v: string) => void },
  body: unknown,
  status: number
) {
  c.header("Cache-Control", "no-store");
  return c.json(body, status as never);
}

/**
 * 挂载公告域全部路由：
 * - `GET /announcements` 完全位于用户鉴权中间件之外，不调用 resolveActor，只读单校 feed 行；
 * - `GET /admin/announcements` 与 `POST /admin/announcements` 复用管理员 + MFA 强鉴权。
 */
export function registerAnnouncementRoutes(app: Hono, deps: AnnouncementRouteDeps) {
  app.get("/announcements", async (c) => {
    const result = await getPublicAnnouncementsFeed(
      deps.repo,
      c.req.query("schoolId"),
      deps.getNow()
    );
    return jsonResponse(c, result.body, result.status);
  });

  app.get("/admin/announcements", async (c) => {
    const admin = await deps.requireAdmin(c.req.raw);
    if (!admin.ok) {
      return jsonResponse(c, admin.response, admin.status);
    }
    const result = await listAdminAnnouncements(deps.repo, admin.profile.schoolId, {
      schoolId: c.req.query("schoolId"),
      limit: c.req.query("limit"),
      cursor: c.req.query("cursor"),
    });
    return jsonResponse(c, result.body, result.status);
  });

  app.post("/admin/announcements", async (c) => {
    const admin = await deps.requireAdmin(c.req.raw);
    if (!admin.ok) {
      return jsonResponse(c, admin.response, admin.status);
    }
    const rawBody = await c.req.json().catch(() => null);
    const result = await mutateAdminAnnouncement(
      deps.repo,
      admin.profile.userId,
      admin.profile.schoolId,
      rawBody,
      deps.getNow()
    );
    return jsonResponse(c, result.body, result.status);
  });
}
