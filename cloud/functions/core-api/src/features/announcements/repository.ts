import type {
  AnnouncementAdminView,
  AnnouncementFeedEntry,
  AnnouncementRecord,
} from "../../../../../shared/announcements.ts";
import type { AdminAuditLogRecord } from "../../repositories/store.ts";

export interface AnnouncementFeedDoc {
  schoolId: string;
  revision: number;
  entries: AnnouncementFeedEntry[];
  updatedAt: string;
}

export interface ListAdminAnnouncementsOptions {
  schoolId: string;
  limit: number;
  cursor?: string;
}

export interface ListAdminAnnouncementsPage {
  items: AnnouncementRecord[];
  nextCursor: string | null;
  total: number;
}

export interface AnnouncementCommitInput {
  expectedRevision: number;
  nextRecord: AnnouncementRecord;
  feedChanged: boolean;
  nowMs: number;
  auditLog: AdminAuditLogRecord;
}

export type AnnouncementRepoErrorCode =
  | "VERSION_CONFLICT"
  | "FEED_CAPACITY_EXCEEDED"
  | "RECORD_CAPACITY_EXCEEDED"
  | "INTERNAL_ERROR";

export class AnnouncementRepositoryError extends Error {
  readonly code: AnnouncementRepoErrorCode;
  readonly current?: AnnouncementAdminView | null;

  constructor(
    code: AnnouncementRepoErrorCode,
    message: string,
    current?: AnnouncementAdminView | null
  ) {
    super(message);
    this.name = "AnnouncementRepositoryError";
    this.code = code;
    this.current = current;
  }
}

export interface AnnouncementRepository {
  /** 公开读取路径：只允许按学校读取 announcement_feeds 的单行汇总。 */
  getFeed(schoolId: string): Promise<AnnouncementFeedDoc | null>;
  getAnnouncement(id: string): Promise<AnnouncementRecord | null>;
  listAnnouncements(
    options: ListAdminAnnouncementsOptions
  ): Promise<ListAdminAnnouncementsPage>;
  /**
   * 原子事务写入：在单次事务内完成公告管理记录、学校公开汇总（如变更）与审计日志写入。
   * 任一步失败必须完整回滚，结果不确定时须按 lastMutationId 重读确认。
   */
  commitMutation(input: AnnouncementCommitInput): Promise<AnnouncementRecord>;
}
