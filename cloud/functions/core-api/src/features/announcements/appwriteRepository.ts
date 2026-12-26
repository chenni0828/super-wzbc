import { Query, type TablesDB } from "node-appwrite";
import {
  MAX_ANNOUNCEMENT_FEED_JSON_BYTES,
  MAX_ANNOUNCEMENT_RECORD_JSON_BYTES,
  toAnnouncementAdminView,
  updateAnnouncementFeedEntries,
  utf8ByteLength,
  type AnnouncementFeedEntry,
  type AnnouncementRecord,
} from "../../../../../shared/announcements.ts";
import { TABLES } from "../../../../../shared/constants.ts";
import { sha256Hex } from "../../../../../shared/crypto.ts";
import {
  AnnouncementRepositoryError,
  type AnnouncementCommitInput,
  type AnnouncementFeedDoc,
  type AnnouncementRepository,
  type ListAdminAnnouncementsOptions,
  type ListAdminAnnouncementsPage,
} from "./repository.ts";

const MAX_FEED_RETRY_ATTEMPTS = 3;

function isNotFound(err: unknown): boolean {
  const e = err as { code?: number; type?: string };
  return (
    e?.code === 404 ||
    e?.type === "document_not_found" ||
    e?.type === "row_not_found"
  );
}

function isConflictLike(err: unknown): boolean {
  const e = err as { code?: number; type?: string; message?: string };
  return (
    e?.code === 409 ||
    e?.code === 400 ||
    e?.type === "document_already_exists" ||
    e?.type === "row_already_exists" ||
    Boolean(e?.message && /max|limit|conflict|already exists|transaction/i.test(e.message))
  );
}

/** 按学校确定性生成单行公开汇总的 Appwrite rowId（固定 29 字符，满足 <=36 字符要求）。 */
export function announcementFeedRowId(schoolId: string): string {
  return `feed_${sha256Hex(schoolId).slice(0, 24)}`;
}

function parseStoredRecord(row: Record<string, unknown>): AnnouncementRecord | null {
  try {
    const rawJson = typeof row.recordJson === "string" ? row.recordJson : "";
    if (!rawJson) return null;
    const parsed = JSON.parse(rawJson) as Partial<AnnouncementRecord>;
    if (!parsed || typeof parsed !== "object" || typeof parsed.id !== "string") {
      return null;
    }
    return {
      id: String(parsed.id),
      schoolId: String(row.schoolId ?? parsed.schoolId ?? ""),
      revision: Number(row.revision ?? parsed.revision ?? 1),
      withdrawn: Boolean(parsed.withdrawn),
      draft: parsed.draft ?? null,
      published: parsed.published ?? null,
      scheduled: parsed.scheduled ?? null,
      lastMutationId:
        typeof row.lastMutationId === "string"
          ? row.lastMutationId
          : (parsed.lastMutationId ?? null),
      updatedBy: String(parsed.updatedBy ?? ""),
      updatedAt: String(row.updatedAt ?? parsed.updatedAt ?? ""),
    };
  } catch {
    return null;
  }
}

function parseFeedEntries(rawJson: unknown): AnnouncementFeedEntry[] {
  if (typeof rawJson !== "string" || !rawJson.trim()) return [];
  try {
    const parsed = JSON.parse(rawJson);
    return Array.isArray(parsed) ? (parsed as AnnouncementFeedEntry[]) : [];
  } catch {
    return [];
  }
}

/**
 * 基于 Appwrite TablesDB 事务的正式公告仓储：
 * - 公开读只访问 `announcement_feeds` 单行，绝不扫描 `announcements` 表；
 * - 公告管理记录、学校 feed 单行、审计日志放入同一个 TablesDB 事务，失败整体回滚；
 * - 事务结果不确定时，先按 `lastMutationId` 重读记录确认，再决定是否重试。
 */
export class AppwriteAnnouncementRepository implements AnnouncementRepository {
  private readonly tablesDb: TablesDB;
  private readonly dbId: string;

  constructor(tablesDb: TablesDB, dbId: string) {
    this.tablesDb = tablesDb;
    this.dbId = dbId;
  }

  async getFeed(schoolId: string, transactionId?: string): Promise<AnnouncementFeedDoc | null> {
    try {
      const row = (await this.tablesDb.getRow({
        databaseId: this.dbId,
        tableId: TABLES.announcementFeeds,
        rowId: announcementFeedRowId(schoolId),
        transactionId,
      })) as unknown as Record<string, unknown>;
      return {
        schoolId: String(row.schoolId ?? schoolId),
        revision: Number(row.revision ?? 0),
        entries: parseFeedEntries(row.entriesJson),
        updatedAt: String(row.updatedAt ?? ""),
      };
    } catch (err) {
      if (isNotFound(err)) return null;
      throw err;
    }
  }

  async getAnnouncement(
    id: string,
    transactionId?: string
  ): Promise<AnnouncementRecord | null> {
    try {
      const row = (await this.tablesDb.getRow({
        databaseId: this.dbId,
        tableId: TABLES.announcements,
        rowId: id,
        transactionId,
      })) as unknown as Record<string, unknown>;
      return parseStoredRecord(row);
    } catch (err) {
      if (isNotFound(err)) return null;
      throw err;
    }
  }

  async listAnnouncements(
    options: ListAdminAnnouncementsOptions
  ): Promise<ListAdminAnnouncementsPage> {
    const queries = [
      Query.equal("schoolId", options.schoolId),
      Query.orderDesc("updatedAt"),
      Query.limit(options.limit + 1),
    ];
    if (options.cursor) {
      queries.push(Query.cursorAfter(options.cursor));
    }
    const res = await this.tablesDb.listRows({
      databaseId: this.dbId,
      tableId: TABLES.announcements,
      queries,
    });
    const rawRows = res.rows as unknown as Array<Record<string, unknown>>;
    const hasMore = rawRows.length > options.limit;
    const pageRows = hasMore ? rawRows.slice(0, options.limit) : rawRows;
    const items: AnnouncementRecord[] = [];
    for (const row of pageRows) {
      const parsed = parseStoredRecord(row);
      if (parsed) items.push(parsed);
    }
    const lastRow = pageRows[pageRows.length - 1];
    const nextCursor = hasMore && lastRow ? String(lastRow.$id ?? "") || null : null;
    return {
      items,
      nextCursor,
      total: Number(res.total ?? items.length),
    };
  }

  async commitMutation(input: AnnouncementCommitInput): Promise<AnnouncementRecord> {
    const recordJson = JSON.stringify(input.nextRecord);
    if (utf8ByteLength(recordJson) > MAX_ANNOUNCEMENT_RECORD_JSON_BYTES) {
      throw new AnnouncementRepositoryError(
        "RECORD_CAPACITY_EXCEEDED",
        "单条公告存储体超过容量上限，请精简后重试"
      );
    }

    for (let attempt = 1; attempt <= MAX_FEED_RETRY_ATTEMPTS; attempt++) {
      const { $id: transactionId } = await this.tablesDb.createTransaction();
      try {
        const current = await this.getAnnouncement(input.nextRecord.id, transactionId);
        if (current) {
          if (current.lastMutationId === input.nextRecord.lastMutationId) {
            await this.tablesDb
              .updateTransaction({ transactionId, rollback: true })
              .catch(() => {});
            return current;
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

        const recordPayload = {
          schoolId: input.nextRecord.schoolId,
          recordJson,
          lastMutationId: input.nextRecord.lastMutationId ?? "",
          updatedAt: input.nextRecord.updatedAt,
        };

        if (input.nextRecord.revision === 1) {
          await this.tablesDb.createRow({
            databaseId: this.dbId,
            tableId: TABLES.announcements,
            rowId: input.nextRecord.id,
            data: { ...recordPayload, revision: 1 },
            permissions: [],
            transactionId,
          });
        } else {
          await this.tablesDb.incrementRowColumn({
            databaseId: this.dbId,
            tableId: TABLES.announcements,
            rowId: input.nextRecord.id,
            column: "revision",
            value: 1,
            max: input.nextRecord.revision,
            transactionId,
          });
          await this.tablesDb.updateRow({
            databaseId: this.dbId,
            tableId: TABLES.announcements,
            rowId: input.nextRecord.id,
            data: recordPayload,
            permissions: [],
            transactionId,
          });
        }

        if (input.feedChanged) {
          const feedId = announcementFeedRowId(input.nextRecord.schoolId);
          const currentFeed = await this.getFeed(input.nextRecord.schoolId, transactionId);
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
          if (!currentFeed) {
            await this.tablesDb.createRow({
              databaseId: this.dbId,
              tableId: TABLES.announcementFeeds,
              rowId: feedId,
              data: {
                schoolId: input.nextRecord.schoolId,
                revision: 1,
                entriesJson,
                updatedAt: input.nextRecord.updatedAt,
              },
              permissions: [],
              transactionId,
            });
          } else {
            await this.tablesDb.incrementRowColumn({
              databaseId: this.dbId,
              tableId: TABLES.announcementFeeds,
              rowId: feedId,
              column: "revision",
              value: 1,
              max: currentFeed.revision + 1,
              transactionId,
            });
            await this.tablesDb.updateRow({
              databaseId: this.dbId,
              tableId: TABLES.announcementFeeds,
              rowId: feedId,
              data: {
                schoolId: input.nextRecord.schoolId,
                entriesJson,
                updatedAt: input.nextRecord.updatedAt,
              },
              permissions: [],
              transactionId,
            });
          }
        }

        await this.tablesDb.createRow({
          databaseId: this.dbId,
          tableId: TABLES.adminAuditLogs,
          rowId: input.auditLog.logId.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 36),
          data: { ...input.auditLog },
          permissions: [],
          transactionId,
        });

        const committed = await this.tablesDb.updateTransaction({
          transactionId,
          commit: true,
        });
        if (committed.status !== "committed") {
          throw new Error("TRANSACTION_NOT_COMMITTED");
        }
        return input.nextRecord;
      } catch (err) {
        await this.tablesDb
          .updateTransaction({ transactionId, rollback: true })
          .catch(() => {});

        if (err instanceof AnnouncementRepositoryError) {
          throw err;
        }

        // 事务提交结果不确定时，先按 mutationId 重读确认是否已经落库，绝不盲目重放
        const confirmed = await this.getAnnouncement(input.nextRecord.id).catch(() => null);
        if (confirmed) {
          if (confirmed.lastMutationId === input.nextRecord.lastMutationId) {
            return confirmed;
          }
          if (confirmed.revision !== input.expectedRevision) {
            throw new AnnouncementRepositoryError(
              "VERSION_CONFLICT",
              "该公告已被其他管理操作修改，请刷新后确认最新版本",
              toAnnouncementAdminView(confirmed)
            );
          }
        }

        if (input.feedChanged && attempt < MAX_FEED_RETRY_ATTEMPTS && isConflictLike(err)) {
          continue;
        }

        throw new AnnouncementRepositoryError(
          "INTERNAL_ERROR",
          "保存公告失败，事务已回滚，请稍后重试"
        );
      }
    }

    throw new AnnouncementRepositoryError(
      "INTERNAL_ERROR",
      "公告并发保存冲突次数过多，请刷新后重试"
    );
  }
}
