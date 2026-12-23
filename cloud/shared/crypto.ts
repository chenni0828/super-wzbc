import { createHash, randomBytes } from "node:crypto";

export function sha256Hex(input: string | Uint8Array): string {
  return createHash("sha256").update(input).digest("hex");
}

export function normalizeInviteCode(raw: string): string {
  return raw.trim().toUpperCase().replace(/\s+/g, "");
}

export function hashInviteCode(raw: string): string {
  return sha256Hex(`superwzbc:invite:v3:${normalizeInviteCode(raw)}`);
}

/** 生成人类可读且无混淆字符（剔除 0/O/1/I）的邀请码，例如 `WZBC-7K4M-9X2P`。 */
export function generateInviteCode(prefix = "WZBC"): string {
  const alphabet = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";
  const bytes = randomBytes(8);
  const chars = Array.from(bytes, (b) => alphabet[b % alphabet.length]);
  const cleanPrefix = prefix.trim().toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 6) || "WZBC";
  return `${cleanPrefix}-${chars.slice(0, 4).join("")}-${chars.slice(4, 8).join("")}`;
}

/** 生成 16 字符高熵恢复码（用于无 SMTP 阶段本地备份与自助找回）。 */
export function generateRecoveryCode(): string {
  const alphabet = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";
  const bytes = randomBytes(16);
  const chars = Array.from(bytes, (b) => alphabet[b % alphabet.length]);
  return `${chars.slice(0, 4).join("")}-${chars.slice(4, 8).join("")}-${chars.slice(8, 12).join("")}-${chars.slice(12, 16).join("")}`;
}
