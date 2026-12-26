import { randomUUID } from "node:crypto";
import { z } from "zod";
import {
  ANNOUNCEMENT_BODY_MAX_LEN,
  ANNOUNCEMENT_TITLE_MAX_LEN,
  applyAnnouncementMutation,
  buildPublicFeedFromEntries,
  isValidSchoolId,
  toAnnouncementAdminView,
  type AnnouncementAdminView,
  type AnnouncementMutationAction,
  type AnnouncementRecord,
  type PublicFeed,
} from "../../../../../shared/announcements.ts";
import { apiErr, apiOk, type ApiResponse } from "../../../../../shared/contracts.ts";
import {
  AnnouncementRepositoryError,
  type AnnouncementRepository,
} from "./repository.ts";

const DEFAULT_ADMIN_PAGE_LIMIT = 50;
const MAX_ADMIN_PAGE_LIMIT = 100;

export const AdminAnnouncementMutationSchema = z
  .object({
    id: z.string().min(5).max(36),
    schoolId: z.string().min(2).max(32),
    expectedRevision: z.number().int().min(0),
    mutationId: z.string().min(4).max(64),
    action: z.enum([
      "save_draft",
      "publish_now",
      "publish_scheduled",
      "withdraw",
      "discard_draft",
      "cancel_scheduled",
    ]),
    title: z.string().max(ANNOUNCEMENT_TITLE_MAX_LEN + 20).optional(),
    body: z.string().max(ANNOUNCEMENT_BODY_MAX_LEN + 50).optional(),
    important: z.boolean().optional(),
    startsAt: z.string().max(64).nullable().optional(),
    endsAt: z.string().max(64).nullable().optional(),
  })
  .strict();

export interface AnnouncementServiceResult<T> {
  status: number;
  body: ApiResponse<T>;
}

export interface AdminAnnouncementsListData {
  schoolId: string;
  items: AnnouncementAdminView[];
  nextCursor: string | null;
  total: number;
}

export async function getPublicAnnouncementsFeed(
  repo: AnnouncementRepository,
  rawSchoolId: string | undefined,
  now: Date
): Promise<AnnouncementServiceResult<PublicFeed>> {
  const schoolId = rawSchoolId?.trim() ?? "";
  if (!isValidSchoolId(schoolId)) {
    return {
      status: 400,
      body: apiErr("VALIDATION_ERROR", "请提供有效的学校标识 schoolId"),
    };
  }

  const feedDoc = await repo.getFeed(schoolId);
  if (!feedDoc) {
    return {
      status: 200,
      body: apiOk<PublicFeed>({ schoolId, items: [] }, "获取公告成功"),
    };
  }

  const publicFeed = buildPublicFeedFromEntries(schoolId, feedDoc.entries, now.getTime());
  return {
    status: 200,
    body: apiOk(publicFeed, "获取公告成功"),
  };
}

export async function listAdminAnnouncements(
  repo: AnnouncementRepository,
  adminSchoolId: string,
  query: { schoolId?: string; limit?: string; cursor?: string }
): Promise<AnnouncementServiceResult<AdminAnnouncementsListData>> {
  const targetSchoolId = query.schoolId?.trim() || adminSchoolId;
  if (!isValidSchoolId(targetSchoolId)) {
    return {
      status: 400,
      body: apiErr("VALIDATION_ERROR", "学校标识格式无效"),
    };
  }
  if (targetSchoolId !== adminSchoolId) {
    return {
      status: 403,
      body: apiErr("FORBIDDEN", "只能查看本校公告"),
    };
  }

  let limit = DEFAULT_ADMIN_PAGE_LIMIT;
  if (query.limit !== undefined && query.limit !== "") {
    const parsedLimit = Number(query.limit);
    if (
      !Number.isInteger(parsedLimit) ||
      parsedLimit < 1 ||
      parsedLimit > MAX_ADMIN_PAGE_LIMIT
    ) {
      return {
        status: 400,
        body: apiErr(
          "VALIDATION_ERROR",
          `分页数量 limit 须为 1–${MAX_ADMIN_PAGE_LIMIT} 的整数`
        ),
      };
    }
    limit = parsedLimit;
  }

  const cursor = query.cursor?.trim() || undefined;
  const page = await repo.listAnnouncements({
    schoolId: targetSchoolId,
    limit,
    cursor,
  });

  return {
    status: 200,
    body: apiOk(
      {
        schoolId: targetSchoolId,
        items: page.items.map(toAnnouncementAdminView),
        nextCursor: page.nextCursor,
        total: page.total,
      },
      "获取管理公告列表成功"
    ),
  };
}

function summarizeRecordForAudit(record: AnnouncementRecord | null): string | null {
  if (!record) return null;
  return JSON.stringify({
    id: record.id,
    revision: record.revision,
    withdrawn: record.withdrawn,
    hasDraft: Boolean(record.draft),
    publishedAt: record.published?.publishedAt ?? null,
    publishedEndsAt: record.published?.endsAt ?? null,
    publishedImportant: record.published?.important ?? null,
    scheduledAt: record.scheduled?.publishedAt ?? null,
    scheduledEndsAt: record.scheduled?.endsAt ?? null,
    title:
      record.draft?.title ??
      record.scheduled?.title ??
      record.published?.title ??
      "",
  });
}

function successMessageForAction(action: AnnouncementMutationAction): string {
  switch (action) {
    case "save_draft":
      return "草稿已保存";
    case "publish_now":
      return "公告已发布";
    case "publish_scheduled":
      return "定时发布已安排";
    case "withdraw":
      return "公告已撤回";
    case "discard_draft":
      return "已放弃未发布草稿";
    case "cancel_scheduled":
      return "已取消定时发布计划";
  }
}

export async function mutateAdminAnnouncement(
  repo: AnnouncementRepository,
  adminUserId: string,
  adminSchoolId: string,
  rawBody: unknown,
  now: Date
): Promise<AnnouncementServiceResult<AnnouncementAdminView | null>> {
  const parsed = AdminAnnouncementMutationSchema.safeParse(rawBody);
  if (!parsed.success) {
    return {
      status: 400,
      body: apiErr(
        "VALIDATION_ERROR",
        `公告请求参数无效：${parsed.error.issues[0]?.message ?? "格式错误"}`
      ),
    };
  }

  const input = parsed.data;
  if (input.schoolId !== adminSchoolId) {
    return {
      status: 403,
      body: apiErr("FORBIDDEN", "只能管理本校公告"),
    };
  }

  const existing = await repo.getAnnouncement(input.id);
  if (existing && existing.schoolId !== adminSchoolId) {
    return {
      status: 403,
      body: apiErr("FORBIDDEN", "只能管理本校公告"),
    };
  }

  const transition = applyAnnouncementMutation(existing, input, adminUserId, now);
  if (!transition.ok) {
    if (transition.code === "VERSION_CONFLICT") {
      return {
        status: 409,
        body: apiErr("VERSION_CONFLICT", transition.message, transition.current ?? null),
      };
    }
    if (transition.code === "FORBIDDEN") {
      return {
        status: 403,
        body: apiErr("FORBIDDEN", transition.message),
      };
    }
    if (transition.code === "NOT_FOUND") {
      return {
        status: 404,
        body: apiErr("VALIDATION_ERROR", transition.message),
      };
    }
    return {
      status: 400,
      body: apiErr("VALIDATION_ERROR", transition.message),
    };
  }

  if (transition.idempotent) {
    return {
      status: 200,
      body: apiOk(
        toAnnouncementAdminView(transition.record),
        successMessageForAction(input.action)
      ),
    };
  }

  const auditLog = {
    logId: `aud_${randomUUID().replace(/-/g, "").slice(0, 16)}`,
    operatorId: adminUserId,
    action: `ANNOUNCEMENT_${input.action.toUpperCase()}`,
    target: transition.record.id,
    beforeJson: summarizeRecordForAudit(existing),
    afterJson: summarizeRecordForAudit(transition.record),
    createdAt: now.toISOString(),
  };

  try {
    const saved = await repo.commitMutation({
      expectedRevision: input.expectedRevision,
      nextRecord: transition.record,
      feedChanged: transition.feedChanged,
      nowMs: now.getTime(),
      auditLog,
    });
    return {
      status: 200,
      body: apiOk(
        toAnnouncementAdminView(saved),
        successMessageForAction(input.action)
      ),
    };
  } catch (err) {
    if (err instanceof AnnouncementRepositoryError) {
      if (err.code === "VERSION_CONFLICT") {
        return {
          status: 409,
          body: apiErr("VERSION_CONFLICT", err.message, err.current ?? null),
        };
      }
      if (err.code === "FEED_CAPACITY_EXCEEDED" || err.code === "RECORD_CAPACITY_EXCEEDED") {
        return {
          status: 413,
          body: apiErr("VALIDATION_ERROR", err.message),
        };
      }
      return {
        status: 500,
        body: apiErr("INTERNAL_ERROR", err.message),
      };
    }
    return {
      status: 500,
      body: apiErr("INTERNAL_ERROR", "保存公告失败，请稍后重试"),
    };
  }
}
