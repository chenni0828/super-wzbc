import { getShanghaiParts } from "../../shared/time";
import type { GlobalUsageSummary, InviteItem } from "./types";

export type ResourceKey = keyof GlobalUsageSummary["totals"];

export interface ResourceDescriptor {
  key: ResourceKey;
  label: string;
}

export const RESOURCE_ITEMS: readonly ResourceDescriptor[] = [
  { key: "dbReads", label: "数据库读取" },
  { key: "dbWrites", label: "数据库写入" },
  { key: "storageBytes", label: "文件存储" },
  { key: "bandwidthBytes", label: "网络流量" },
  { key: "functionExecutions", label: "函数调用" },
  { key: "functionGbHours", label: "函数计算量" },
];

export const RESOURCE_BUDGET_KEYS: Record<
  ResourceKey,
  keyof NonNullable<GlobalUsageSummary["budget"]>
> = {
  dbReads: "dbReadsMonthly",
  dbWrites: "dbWritesMonthly",
  storageBytes: "storageBytes",
  bandwidthBytes: "bandwidthBytesMonthly",
  functionExecutions: "functionExecutionsMonthly",
  functionGbHours: "functionGbHoursMonthly",
};

export function formatCount(value: number): string {
  if (!Number.isFinite(value)) return "0";
  const abs = Math.abs(value);
  if (abs >= 100_000_000) return `${(value / 100_000_000).toFixed(1)} 亿`;
  if (abs >= 10_000) {
    return `${(value / 10_000).toFixed(abs >= 100_000 ? 0 : 1)} 万`;
  }
  return Math.round(value).toLocaleString("zh-CN");
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let value = bytes;
  let unitIndex = 0;
  while (value >= 1024 && unitIndex < units.length - 1) {
    value /= 1024;
    unitIndex += 1;
  }
  const digits = unitIndex === 0 || value >= 100 ? 0 : 1;
  return `${value.toFixed(digits)} ${units[unitIndex]}`;
}

export function formatResourceValue(key: ResourceKey, value: number): string {
  if (!Number.isFinite(value)) return "—";
  if (key === "storageBytes" || key === "bandwidthBytes") return formatBytes(value);
  if (key === "functionGbHours") return `${value.toFixed(1)} GB·h`;
  return `${formatCount(value)} 次`;
}

export function formatShanghaiDate(iso: string): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return iso.slice(0, 10);
  const parts = getShanghaiParts(ms);
  return `${parts.year}-${String(parts.month).padStart(2, "0")}-${String(parts.day).padStart(2, "0")}`;
}

export function formatShanghaiDateTime(iso: string): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return iso;
  const parts = getShanghaiParts(ms);
  return `${String(parts.month).padStart(2, "0")}-${String(parts.day).padStart(2, "0")} ${String(parts.hours).padStart(2, "0")}:${String(parts.minutes).padStart(2, "0")}`;
}

export type InviteTone = "active" | "muted";

export interface InviteStatusView {
  label: string;
  tone: InviteTone;
  canRevoke: boolean;
}

export function describeInvite(
  invite: InviteItem,
  nowMs: number = Date.now()
): InviteStatusView {
  if (invite.revoked) {
    return { label: "已作废", tone: "muted", canRevoke: false };
  }
  const expiresMs = Date.parse(invite.expiresAt);
  if (Number.isFinite(expiresMs) && expiresMs <= nowMs) {
    return { label: "已过期", tone: "muted", canRevoke: false };
  }
  if (invite.usedCount >= invite.maxUses) {
    return { label: "已用完", tone: "muted", canRevoke: true };
  }
  return { label: "有效", tone: "active", canRevoke: true };
}

export function describeUsageLevel(level: string): string {
  switch (level) {
    case "warn":
      return "接近上限";
    case "throttle":
      return "已开始限流";
    case "block":
      return "已暂停上传";
    default:
      return "运行正常";
  }
}

export function describeUsageLevelHint(level: string): string {
  switch (level) {
    case "warn":
      return "有一项用量已超过安全预算的 80%，请留意。";
    case "throttle":
      return "已超过 95%，普通上传将暂停，建议尽快处理。";
    case "block":
      return "已用满安全预算，所有上传已自动暂停。";
    default:
      return "各项用量都在安全预算内。";
  }
}

export function describeBudgetRatio(ratio: number): string {
  if (!Number.isFinite(ratio)) return "80%";
  const percent = Math.round(ratio * 100);
  return `${percent}%`;
}

const AUDIT_ACTION_LABELS: Record<string, string> = {
  CREATE_INVITES: "签发邀请码",
  REVOKE_INVITE: "作废邀请码",
  UPDATE_QUOTA_POLICY: "调整额度",
  ROLLBACK_QUOTA_POLICY: "回滚额度",
  PUBLISH_CATALOG: "发布官方题库",
  SET_CATALOG_ACTIVE: "上下架题库",
  ANNOUNCEMENT_SAVE_DRAFT: "保存公告草稿",
  ANNOUNCEMENT_PUBLISH_NOW: "立即发布公告",
  ANNOUNCEMENT_PUBLISH_SCHEDULED: "定时发布公告",
  ANNOUNCEMENT_WITHDRAW: "撤回公告",
  ANNOUNCEMENT_DISCARD_DRAFT: "放弃公告草稿",
  ANNOUNCEMENT_CANCEL_SCHEDULED: "取消定时公告",
};

export function describeAuditAction(action: string): string {
  return AUDIT_ACTION_LABELS[action] ?? action;
}

export function describeAuditTarget(action: string, target: string): string {
  if (!target) return "";
  if (action === "CREATE_INVITES") return `学校 ${target}`;
  if (action === "REVOKE_INVITE") {
    return `邀请码 ${target.slice(0, 10)}${target.length > 10 ? "…" : ""}`;
  }
  if (action === "UPDATE_QUOTA_POLICY" && /^v\d+$/.test(target)) {
    return `第 ${target.slice(1)} 版`;
  }
  if (action === "ROLLBACK_QUOTA_POLICY") {
    return target.replace("->", " → ");
  }
  return target;
}

export function validateInviteInput(
  count: number,
  maxUses: number,
  days: number
): string | null {
  if (!Number.isInteger(count) || count < 1 || count > 50) {
    return "生成数量需为 1–50 之间的整数";
  }
  if (!Number.isInteger(maxUses) || maxUses < 1 || maxUses > 100) {
    return "可用次数需为 1–100 之间的整数";
  }
  if (!Number.isInteger(days) || days < 1 || days > 365) {
    return "有效天数需为 1–365 之间的整数";
  }
  return null;
}

import {
  checkOfficialBank,
  validateSafeExternalBankUrl,
} from "../../../cloud/shared/officialBank";
export { validateSafeExternalBankUrl };
export const MAX_OFFICIAL_BANK_BYTES = 4 * 1024 * 1024;

export function inspectOfficialBankContent(content: string): {
  byteLength: number;
  lineCount: number;
  missingSourceIdCount: number;
  error: string | null;
} {
  const trimmed = content.trim();
  if (!trimmed) {
    return { byteLength: 0, lineCount: 0, missingSourceIdCount: 0, error: "请填写题库内容" };
  }
  const byteLength = new TextEncoder().encode(trimmed).byteLength;
  if (byteLength > MAX_OFFICIAL_BANK_BYTES) {
    return {
      byteLength,
      lineCount: 0,
      missingSourceIdCount: 0,
      error: "题库内容超过 4 MB 上限，同学导入时会失败，请精简后再发布",
    };
  }
  const { count, error, missingSourceIdCount } = checkOfficialBank(trimmed);
  return { byteLength, lineCount: count, missingSourceIdCount, error };
}
