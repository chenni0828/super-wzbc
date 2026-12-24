export type AdminTab = "invites" | "banks" | "announcements" | "policy";

export interface AdminConnection {
  endpoint: string;
  projectId: string;
  coreApiUrl: string;
}

export interface InviteItem {
  codeHash: string;
  codePreview: string;
  schoolId: string;
  maxUses: number;
  usedCount: number;
  expiresAt: string;
  revoked: boolean;
  note: string;
}

export interface QuotaPolicy {
  policyId: string;
  version: number;
  writePaused: boolean;
  normalFullDaily: number;
  normalProgressDaily: number;
  normalMcpDaily: number;
  adminBypassPersonalQuota: boolean;
  adminFollowGlobalBudget: boolean;
  backupRetentionCount: number;
  maxChunkBytes: number;
  budgetRatio: number;
  updatedBy: string;
  updatedAt: string;
}

export interface GlobalUsageSummary {
  period: string;
  level: "normal" | "warn" | "throttle" | "block" | string;
  totals: {
    dbReads: number;
    dbWrites: number;
    storageBytes: number;
    bandwidthBytes: number;
    functionExecutions: number;
    functionGbHours: number;
  };
  ratios: Record<string, number>;
  budget?: {
    dbReadsMonthly: number;
    dbWritesMonthly: number;
    storageBytes: number;
    bandwidthBytesMonthly: number;
    functionExecutionsMonthly: number;
    functionGbHoursMonthly: number;
  };
}

export interface AuditLogItem {
  logId: string;
  operatorId: string;
  action: string;
  target: string;
  createdAt: string;
}

export interface CatalogItemView {
  itemId: string;
  schoolId: string;
  kind: "announcement" | "official_bank";
  version: number;
  title: string;
  summary: string;
  active: boolean;
  startsAt?: string | null;
  endsAt?: string | null;
  fileId?: string | null;
  contentSha256?: string | null;
  updatedBy: string;
  updatedAt: string;
}

export interface AdminActionOutcome {
  ok: boolean;
  message: string;
}

export interface CreateInviteInput {
  count: number;
  maxUses: number;
  expiresInDays: number;
  note: string;
}

export interface PublishBankInput {
  title: string;
  summary: string;
  content: string;
}

export interface PublishAnnouncementInput {
  startsAt: string | null;
  endsAt: string | null;
  title: string;
  summary: string;
  active: boolean;
}

export interface QuotaPolicyPatch {
  writePaused?: boolean;
  normalFullDaily?: number;
  normalProgressDaily?: number;
  backupRetentionCount?: number;
}
