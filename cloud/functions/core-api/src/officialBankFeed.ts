import type {
  PublicOfficialBankFeed,
  PublicOfficialBankItem,
} from "../../../shared/contracts.ts";
import { sha256Hex } from "../../../shared/crypto.ts";
import type {
  CatalogItemRecord,
  CloudStore,
  OfficialBankFeedDoc,
  OfficialBankFeedEntry,
} from "./repositories/store.ts";

export function isOfficialBankVisible(
  item: Pick<OfficialBankFeedEntry, "active" | "startsAt" | "endsAt">,
  now: Date
): boolean {
  const nowMs = now.getTime();
  return (
    item.active &&
    (!item.startsAt || Date.parse(item.startsAt) <= nowMs) &&
    (!item.endsAt || Date.parse(item.endsAt) > nowMs)
  );
}

export function catalogRecordToFeedEntry(item: CatalogItemRecord): OfficialBankFeedEntry {
  return {
    itemId: item.itemId,
    schoolId: item.schoolId,
    version: item.version,
    title: item.title,
    summary: item.summary,
    active: item.active,
    startsAt: item.startsAt ?? null,
    endsAt: item.endsAt ?? null,
    fileId: item.fileId ?? null,
    contentSha256: item.contentSha256 ?? null,
    questionCount: item.questionCount ?? null,
    byteLength: item.byteLength ?? null,
    externalUrl: item.externalUrl ?? null,
    updatedAt: item.updatedAt,
  };
}

export function toPublicOfficialBankItem(
  entry: OfficialBankFeedEntry
): PublicOfficialBankItem {
  return {
    itemId: entry.itemId,
    schoolId: entry.schoolId,
    version: entry.version,
    title: entry.title,
    summary: entry.summary,
    fileId: entry.fileId ?? null,
    contentSha256: entry.contentSha256 ?? null,
    questionCount: entry.questionCount ?? null,
    byteLength: entry.byteLength ?? null,
    externalUrl: entry.externalUrl ?? null,
    updatedAt: entry.updatedAt,
  };
}

function sortEntries(entries: OfficialBankFeedEntry[]): OfficialBankFeedEntry[] {
  return [...entries].sort((a, b) =>
    a.updatedAt < b.updatedAt
      ? 1
      : a.updatedAt > b.updatedAt
        ? -1
        : a.itemId.localeCompare(b.itemId)
  );
}

/** 在同一份事务快照内核对原记录，合并本次修改，避免用旧版本覆盖并发发布。 */
export function nextOfficialBankFeed(
  previous: CatalogItemRecord | null,
  item: CatalogItemRecord,
  catalog: CatalogItemRecord[],
  feed: OfficialBankFeedDoc | null
): OfficialBankFeedDoc {
  const current = catalog.find((row) => row.itemId === item.itemId);
  if (current?.version !== previous?.version || current?.active !== previous?.active ||
      current?.updatedAt !== previous?.updatedAt || current?.fileId !== previous?.fileId) {
    throw new Error("CATALOG_CHANGED");
  }
  const rows = catalog.filter((row) => row.itemId !== item.itemId && row.active);
  if (item.active) rows.push(item);
  return {
    schoolId: item.schoolId,
    revision: (feed?.revision ?? 0) + 1,
    entries: sortEntries(rows.map(catalogRecordToFeedEntry)),
    updatedAt: item.updatedAt,
  };
}

/**
 * 读取本校单行公开云题库汇总（正常路径仅 1 次 DB Read）。
 * 若历史升级后尚未建立 feed 行，自动回退读一次 official_catalog 并尽力懒回填 feed 行。
 */
export async function loadOfficialBankFeedDoc(
  store: CloudStore,
  schoolId: string,
  now: Date
): Promise<OfficialBankFeedDoc> {
  const existing = await store.getOfficialBankFeed(schoolId).catch(() => null);
  if (existing) {
    return existing;
  }
  const catalog = await store.listCatalog(schoolId, "official_bank");
  const entries = sortEntries(
    catalog.filter((item) => item.active).map(catalogRecordToFeedEntry)
  );
  const doc: OfficialBankFeedDoc = {
    schoolId,
    revision: entries.length > 0 ? 1 : 0,
    entries,
    updatedAt: entries[0]?.updatedAt ?? now.toISOString(),
  };
  if (entries.length > 0) {
    // 旧数据只允许首次补建。慢请求不能覆盖管理员刚刚发布或下架的汇总行。
    await store.createOfficialBankFeed(doc).catch(() => undefined);
  }
  return doc;
}

export function buildPublicOfficialBankResponse(
  doc: OfficialBankFeedDoc,
  now: Date
): { feed: PublicOfficialBankFeed; etag: string } {
  const items = sortEntries(
    doc.entries.filter((entry) => isOfficialBankVisible(entry, now))
  ).map(toPublicOfficialBankItem);
  const sig = items
    .map((item) =>
      [
        item.itemId,
        item.version,
        item.fileId ?? "",
        item.contentSha256 ?? "",
        item.questionCount ?? "",
        item.byteLength ?? "",
        item.externalUrl ?? "",
        item.title,
        item.summary,
        item.updatedAt,
      ].join("|")
    )
    .join("\n");
  const hash = sha256Hex(sig).slice(0, 16);
  const etag = `W/"ob:${doc.schoolId}:${doc.revision}:${hash}"`;
  return {
    feed: {
      schoolId: doc.schoolId,
      revision: doc.revision,
      updatedAt: items[0]?.updatedAt ?? doc.updatedAt,
      items,
    },
    etag,
  };
}
