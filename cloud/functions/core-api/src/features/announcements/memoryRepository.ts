import {
  MAX_ANNOUNCEMENT_FEED_JSON_BYTES,
  MAX_ANNOUNCEMENT_RECORD_JSON_BYTES,
  toAnnouncementAdminView,
  updateAnnouncementFeedEntries,
  utf8ByteLength,
  type AnnouncementFeedEntry,
  type AnnouncementRecord,
} from "../../../../../shared/announcements.ts";
import type { AdminAuditLogRecord } from "../../repositories/store.ts";
import {
  AnnouncementRepositoryError,
  type AnnouncementCommitInput,
  type AnnouncementFeedDoc,
  type AnnouncementRepository,
  type ListAdminAnnouncementsOptions,
  type ListAdminAnnouncementsPage,
} from "./repository.ts";

export type MemoryAnnouncementFaultStep =
  | "record"
  | "feed"
  | "audit"
  | "commit"
  | "uncertain_after_commit";

function cloneRecord(record: AnnouncementRecord): AnnouncementRecord {
  return {
    ...record,
    draft: record.draft ? { ...record.draft } : null,
    published: record.published ? { ...record.published } : null,
    scheduled: record.scheduled ? { ...record.scheduled } : null,
  };
}

function cloneEntries(entries: readonly AnnouncementFeedEntry[]): AnnouncementFeedEntry[] {
  return entries.map((entry) => ({
    id: entry.id,
    published: entry.published ? { ...entry.published } : null,
    scheduled: entry.scheduled ? { ...entry.scheduled } : null,
  }));
}

function cloneFeed(feed: AnnouncementFeedDoc): AnnouncementFeedDoc {
  return {
    ...feed,
    entries: cloneEntries(feed.entries),
  };
}

/**
 * 内存事务公告仓储：与 Appwrite TablesDB 事务语义保持一致，支持容量校验、乐观锁、
 * 幂等检查与步骤级故障注入回滚，供后端单测与离线模拟使用。
 */
export class InMemoryAnnouncementRepository implements AnnouncementRepository {
  public readonly records = new Map<string, AnnouncementRecord>();
  public readonly feeds = new Map<string, AnnouncementFeedDoc>();
  public readonly auditLogs: AdminAuditLogRecord[];
  public nextFault: MemoryAnnouncementFaultStep | null = null;
  public feedReadCount = 0;
  public announcementReadCount = 0;
  public announcementListCount = 0;

  constructor(sharedAuditLogs?: AdminAuditLogRecord[]) {
    this.auditLogs = sharedAuditLogs ?? [];
  }

  async getFeed(schoolId: string): Promise<AnnouncementFeedDoc | null> {
    this.feedReadCount += 1;
    const feed = this.feeds.get(schoolId);
    return feed ? cloneFeed(feed) : null;
  }

  async getAnnouncement(id: string): Promise<AnnouncementRecord | null> {
    this.announcementReadCount += 1;
    const rec = this.records.get(id);
    return rec ? cloneRecord(rec) : null;
  }

  async listAnnouncements(
    options: ListAdminAnnouncementsOptions
  ): Promise<ListAdminAnnouncementsPage> {
    this.announcementListCount += 1;
    const all = Array.from(this.records.values())
      .filter((r) => r.schoolId === options.schoolId)
      .sort((a, b) => {
        if (a.updatedAt !== b.updatedAt) {
          return a.updatedAt < b.updatedAt ? 1 : -1;
        }
        return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
      });
    let startIndex = 0;
    if (options.cursor) {
      const idx = all.findIndex((r) => r.id === options.cursor);
      if (idx >= 0) startIndex = idx + 1;
    }
    const slice = all.slice(startIndex, startIndex + options.limit);
    const hasMore = startIndex + slice.length < all.length;
    const nextCursor = hasMore && slice.length > 0 ? slice[slice.length - 1].id : null;
    return {
      items: slice.map(cloneRecord),
      nextCursor,
      total: all.length,
    };
  }

  async commitMutation(input: AnnouncementCommitInput): Promise<AnnouncementRecord> {
    const fault = this.nextFault;
    this.nextFault = null;

    // 事务前快照，用于任一步异常时原子回滚
    const prevRecord = this.records.get(input.nextRecord.id);
    const prevRecordSnapshot = prevRecord ? cloneRecord(prevRecord) : undefined;
    const prevFeed = this.feeds.get(input.nextRecord.schoolId);
    const prevFeedSnapshot = prevFeed ? cloneFeed(prevFeed) : undefined;
    const prevAuditLen = this.auditLogs.length;

    const rollback = () => {
      if (prevRecordSnapshot) this.records.set(input.nextRecord.id, prevRecordSnapshot);
      else this.records.delete(input.nextRecord.id);
      if (prevFeedSnapshot) this.feeds.set(input.nextRecord.schoolId, prevFeedSnapshot);
      else this.feeds.delete(input.nextRecord.schoolId);
      const inserted = this.auditLogs.length - prevAuditLen;
      if (inserted > 0) {
        this.auditLogs.splice(0, inserted);
      }
    };

    try {
      const current = this.records.get(input.nextRecord.id) ?? null;
      if (current) {
        if (current.lastMutationId === input.nextRecord.lastMutationId) {
          return cloneRecord(current);
        }
        if (current.revision !== input.expectedRevision) {
          throw new AnnouncementRepositoryError(
            "VERSION_CONFLICT",
            "该公告已被其他管理操作修改，请刷新后确认最新版本",
            toAnnouncementAdminView(current)
          );
        }
      } else if (input.expectedRevision !== 0) {
        throw new AnnouncementRepositoryError(
          "VERSION_CONFLICT",
          "公告不存在或版本号已过期，请刷新列表",
          null
        );
      }

      const recordJson = JSON.stringify(input.nextRecord);
      if (utf8ByteLength(recordJson) > MAX_ANNOUNCEMENT_RECORD_JSON_BYTES) {
        throw new AnnouncementRepositoryError(
          "RECORD_CAPACITY_EXCEEDED",
          "单条公告存储体超过容量上限，请精简后重试"
        );
      }

      // 步骤 1：写入公告管理记录
      if (fault === "record") {
        throw new Error("SIMULATED_RECORD_WRITE_FAILURE");
      }
      this.records.set(input.nextRecord.id, cloneRecord(input.nextRecord));

      // 步骤 2：如公开或定时内容变更，增量维护本校 feed 单行
      if (input.feedChanged) {
        const currentFeed = this.feeds.get(input.nextRecord.schoolId) ?? null;
        const nextEntries = updateAnnouncementFeedEntries(
          currentFeed?.entries ?? [],
          input.nextRecord,
          input.nowMs
        );
        const entriesJson = JSON.stringify(nextEntries);
        if (utf8ByteLength(entriesJson) > MAX_ANNOUNCEMENT_FEED_JSON_BYTES) {
          throw new AnnouncementRepositoryError(
            "FEED_CAPACITY_EXCEEDED",
            "本校公开公告汇总已达容量上限，请先撤回部分不再展示的公告后再发布"
          );
        }
        if (fault === "feed") {
          throw new Error("SIMULATED_FEED_WRITE_FAILURE");
        }
        this.feeds.set(input.nextRecord.schoolId, {
          schoolId: input.nextRecord.schoolId,
          revision: (currentFeed?.revision ?? 0) + 1,
          entries: nextEntries,
          updatedAt: input.nextRecord.updatedAt,
        });
      }

      // 步骤 3：写入管理审计日志
      if (fault === "audit") {
        throw new Error("SIMULATED_AUDIT_WRITE_FAILURE");
      }
      this.auditLogs.unshift({ ...input.auditLog });

      // 步骤 4：模拟提交阶段失败（回滚）或提交后回执丢失（重读幂等确认）
      if (fault === "commit") {
        throw new Error("SIMULATED_COMMIT_FAILURE");
      }
      if (fault === "uncertain_after_commit") {
        // 模拟事务实际已落库但网络连接中断：随后按 mutationId 重读确认，避免重放
        const confirmed = await this.getAnnouncement(input.nextRecord.id);
        if (confirmed && confirmed.lastMutationId === input.nextRecord.lastMutationId) {
          return confirmed;
        }
        throw new Error("UNCERTAIN_COMMIT_NOT_FOUND");
      }

      return cloneRecord(input.nextRecord);
    } catch (err) {
      rollback();
      if (err instanceof AnnouncementRepositoryError) throw err;
      throw new AnnouncementRepositoryError(
        "INTERNAL_ERROR",
        "保存公告事务失败，已回滚全部变更"
      );
    }
  }
}
