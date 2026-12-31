import { checkOfficialBank } from "../../../cloud/shared/officialBank";
import { SCHOOL_MANIFEST } from "../../platform/schoolConfig";
import { getShanghaiParts } from "../../shared/time";
import {
  commitBankImport,
  downloadOfficialBankPublic,
  previewBankImport,
  updateQuestionBank,
} from "./api";
import type {
  ImportCommitInput,
  OfficialUpdatePreview,
  PublicOfficialBankItem,
  QuestionBankSummary,
} from "./types";

export const QB_OFFICIAL_CATALOG_CACHE_KEY = "questionBank.officialCatalog";

export type OfficialBankInstallState =
  | { kind: "not_installed" }
  | { kind: "up_to_date"; localBank: QuestionBankSummary }
  | { kind: "meta_update"; localBank: QuestionBankSummary }
  | { kind: "content_update"; localBank: QuestionBankSummary };

export interface OfficialBankApplyResult {
  ok: boolean;
  bankId?: string;
  message: string;
}

/** 计算与历史 v0.3.1–v0.3.3 一致的官方题库 ID 前缀，用于兼容旧版尚未落盘 `official_item_id` 的题库。 */
export async function computeLegacyOfficialBankPrefix(
  schoolId: string,
  itemId: string
): Promise<string> {
  const origin = `${schoolId}/${itemId}`;
  const bytes = new TextEncoder().encode(origin);
  if (typeof crypto !== "undefined" && crypto.subtle?.digest) {
    const hash = await crypto.subtle.digest("SHA-256", bytes);
    const hex = Array.from(new Uint8Array(hash).slice(0, 12), (b) =>
      b.toString(16).padStart(2, "0")
    ).join("");
    return `official_${hex}_`;
  }
  return `official_${itemId.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 24)}_`;
}

function readLegacyStoredSha(bankId: string): string | null {
  try {
    if (typeof window === "undefined" || !window.localStorage) return null;
    const raw = window.localStorage.getItem(`bank-version:${bankId}`);
    return raw?.trim() || null;
  } catch {
    return null;
  }
}

function writeLegacyStoredSha(bankId: string, sha256: string): void {
  try {
    if (typeof window !== "undefined" && window.localStorage) {
      window.localStorage.setItem(`bank-version:${bankId}`, sha256);
    }
  } catch {
    // 忽略浏览器存储不可用
  }
}

export function matchLocalOfficialBanks(
  item: PublicOfficialBankItem,
  banks: readonly QuestionBankSummary[],
  legacyPrefix?: string
): QuestionBankSummary[] {
  return banks.filter(b => b.officialItemId === item.itemId ||
    (!b.officialItemId && legacyPrefix && b.id.startsWith(legacyPrefix)));
}

export function resolveOfficialBankInstallState(
  item: PublicOfficialBankItem,
  localBank: QuestionBankSummary | null
): OfficialBankInstallState {
  if (!localBank) return { kind: "not_installed" };
  // 另一台设备恢复的版本可能领先于当前设备缓存的目录，不能将回退误报为更新。
  if ((localBank.officialVersion ?? 0) > item.version) return { kind: "up_to_date", localBank };
  const installedSha =
    localBank.officialContentSha256?.trim() || readLegacyStoredSha(localBank.id);
  const remoteSha = item.contentSha256?.trim() || null;

  if (remoteSha && installedSha && remoteSha.toLowerCase() === installedSha.toLowerCase()) {
    const localVersion = localBank.officialVersion ?? 0;
    const needsMetaSync =
      !localBank.officialItemId ||
      (localVersion > 0 && localVersion < item.version) ||
      (localVersion === 0 && item.version > 1);
    if (needsMetaSync) {
      return { kind: "meta_update", localBank };
    }
    return { kind: "up_to_date", localBank };
  }

  return { kind: "content_update", localBank };
}

export function formatOfficialBytes(bytes: number | null | undefined): string | null {
  if (bytes == null || !Number.isFinite(bytes) || bytes <= 0) return null;
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb >= 100 ? kb.toFixed(0) : kb.toFixed(1)} KB`;
  const mb = kb / 1024;
  return `${mb.toFixed(mb >= 10 ? 1 : 2)} MB`;
}

export function formatOfficialDate(iso: string | null | undefined): string | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return null;
  const parts = getShanghaiParts(ms);
  return `${String(parts.month).padStart(2, "0")}-${String(parts.day).padStart(2, "0")}`;
}

export function formatOfficialDateTime(iso: string | null | undefined): string | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return null;
  const parts = getShanghaiParts(ms);
  return `${String(parts.month).padStart(2, "0")}-${String(parts.day).padStart(2, "0")} ${String(
    parts.hours
  ).padStart(2, "0")}:${String(parts.minutes).padStart(2, "0")}`;
}

/** 仅同步官方题库元信息（版本号与简介），0 字节文件下载。 */
export async function syncOfficialBankMetadataOnly(
  item: PublicOfficialBankItem,
  localBank: QuestionBankSummary
): Promise<OfficialBankApplyResult> {
  const res = await updateQuestionBank({
    bankId: localBank.id,
    description: item.summary.trim(),
    officialItemId: item.itemId,
    officialVersion: item.version,
    officialContentSha256: item.contentSha256 ?? undefined,
  });
  if (!res.ok) {
    return { ok: false, message: res.message || "更新题库信息失败" };
  }
  if (item.contentSha256) {
    writeLegacyStoredSha(localBank.id, item.contentSha256);
  }
  return {
    ok: true,
    bankId: localBank.id,
    message: `已同步「${localBank.name}」至 v${item.version}（题目内容无变动，未消耗下载流量）`,
  };
}

export interface PreparedOfficialBank {
  input: ImportCommitInput;
  preview?: OfficialUpdatePreview;
}

/** 仅下载一次。更新已有题库时先做本地比对，确认前不写入。 */
export async function prepareOfficialBank(
  item: PublicOfficialBankItem,
  localBank: QuestionBankSummary | null,
): Promise<{ ok: true; prepared: PreparedOfficialBank } | { ok: false; message: string }> {
  if (!item.fileId || !item.contentSha256) {
    return { ok: false, message: "该官方题库尚未绑定有效文件，请联系管理员检查" };
  }

  const download = await downloadOfficialBankPublic({
    itemId: item.itemId,
    fileId: item.fileId,
    expectedSha256: item.contentSha256,
    externalUrl: item.externalUrl,
  });
  if (!download.ok || !download.data) {
    return { ok: false, message: download.message || "下载官方题库失败，请稍后重试" };
  }
  if (
    !download.data.contentSha256 ||
    download.data.contentSha256.toLowerCase() !== item.contentSha256.toLowerCase()
  ) {
    return {
      ok: false,
      message: "官方题库内容校验失败（SHA-256 与目录不一致），已取消导入",
    };
  }

  const checked = checkOfficialBank(download.data.content);
  if (checked.error) {
    return { ok: false, message: `官方题库格式校验失败：${checked.error}` };
  }
  if (item.questionCount != null && checked.count !== item.questionCount) {
    return { ok: false, message: "题量与官方题库目录不一致，已取消导入，请刷新目录后重试" };
  }
  const importText = checked.importText ?? download.data.content;

  let officialBankId = localBank?.id;
  if (!officialBankId) {
    const prefix = await computeLegacyOfficialBankPrefix(
      SCHOOL_MANIFEST.schoolId,
      item.itemId
    );
    const suffix =
      typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
        ? crypto.randomUUID()
        : `${Date.now().toString(16)}_${Math.random().toString(16).slice(2, 10)}`;
    officialBankId = `${prefix}${suffix}`;
  }

  const input: ImportCommitInput = {
    bankId: localBank?.id,
    officialBankId,
    officialItemId: item.itemId,
    officialVersion: item.version,
    officialContentSha256: item.contentSha256,
    removeObsoleteOfficial: false,
    expectedQuestionCount: checked.count,
    newBankName: item.title,
    description: item.summary.trim(),
    rawText: importText,
    formatHint: "json",
    duplicateStrategy: "official_update",
  };
  if (!localBank) return { ok: true, prepared: { input } };
  const res = await previewBankImport({ rawText: importText, formatHint: "json", targetBankId: localBank.id });
  if (!res.ok || !res.data) return { ok: false, message: res.message || "读取本地题库失败" };
  const preview = res.data.officialUpdate;
  if (!preview?.checkpoint || res.data.validCount !== checked.count || res.data.truncatedTailIgnored ||
      res.data.duplicateInPayload || res.data.warnings.length) {
    return { ok: false, message: "无法完整核对新版题目，已保留本地题库" };
  }
  input.expectedOfficialCheckpoint = preview.checkpoint;
  return { ok: true, prepared: { input, preview } };
}

export async function applyOfficialBank(
  prepared: PreparedOfficialBank, removeObsoleteOfficial = false,
): Promise<OfficialBankApplyResult> {
  const { input, preview } = prepared;
  const imported = await commitBankImport({
    ...input,
    removeObsoleteOfficial: Boolean(removeObsoleteOfficial && preview && preview.obsolete > preview.protected),
  });

  if (!imported.ok || !imported.data) {
    return { ok: false, message: imported.message || "写入本地题库失败，请重试" };
  }

  if (input.officialContentSha256) writeLegacyStoredSha(imported.data.bankId, input.officialContentSha256);

  const summaryParts: string[] = [];
  if (imported.data.insertedCount > 0) {
    summaryParts.push(`新增 ${imported.data.insertedCount} 题`);
  }
  if (imported.data.updatedCount > 0) {
    summaryParts.push(`更新 ${imported.data.updatedCount} 题`);
  }
  if ((imported.data.removedCount ?? 0) > 0) {
    summaryParts.push(`移除 ${imported.data.removedCount} 道已下线旧题`);
  }
  const detail = summaryParts.length > 0 ? summaryParts.join("，") : "题目内容与本地一致";
  const message = input.bankId
    ? `已更新至 v${input.officialVersion}，${detail}`
    : `已导入「${input.newBankName}」，${detail}`;

  return {
    ok: true,
    bankId: imported.data.bankId,
    message,
  };
}
