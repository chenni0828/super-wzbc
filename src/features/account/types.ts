export type AccountProviderId = "portal" | "chaoxing";

export type AccountConnectionStatus =
  | "unauthenticated"
  | "authenticated"
  | "expired"
  | "checking"
  | "error";

export interface SubServiceSession {
  serviceId: string;
  label: string;
  host: string;
  status: AccountConnectionStatus;
  detail: string | null;
}

export interface AccountState {
  providerId: AccountProviderId;
  status: AccountConnectionStatus;
  /** 学号（教务 xsxx.XH）或脱敏登录账号 */
  accountIdentifier: string | null;
  /** 姓名（教务 xsxx.XM）或学习通昵称 */
  displayName: string | null;
  /** 班级名称（教务 xsxx.BJMC） */
  className: string | null;
  /** 专业名称（教务 xsxx.ZYMC） */
  majorName: string | null;
  lastVerifiedAt: string | null;
  statusDetail: string | null;
  subSessions: SubServiceSession[];
  /** 仅登录成功响应按需返回：建议立即带进度同步的模块步骤 */
  recommendedSyncSteps?: string[];
}

export interface WebViewLoginInput {
  providerId: AccountProviderId;
  targetSubService?: string | null;
}

export interface LogoutAccountInput {
  providerId: AccountProviderId;
}

export interface AccountSyncInput {
  providerId: AccountProviderId;
  stepIds?: string[];
}

export type SyncStepStatus =
  | "pending"
  | "running"
  | "succeeded"
  | "skipped"
  | "failed";

export type SyncOverallStatus = "running" | "completed" | "partial" | "failed";

export interface SyncStepProgress {
  id: string;
  label: string;
  status: SyncStepStatus;
  detail: string;
  current: number | null;
  total: number | null;
}

export interface AccountSyncProgress {
  syncId: string;
  providerId: AccountProviderId;
  providerName: string;
  status: SyncOverallStatus;
  percent: number;
  summary: string;
  steps: SyncStepProgress[];
  updatedAt: string;
}

export interface AccountSyncController {
  progress: AccountSyncProgress | null;
  visible: boolean;
  minimized: boolean;
  syncing: boolean;
  dataRevision: number;
  startSync: (input: AccountSyncInput) => Promise<void>;
  retryFailed: () => Promise<void>;
  toggleMinimized: () => void;
  dismiss: () => void;
  clearProviderSync?: (providerId?: AccountProviderId) => void;
}

export interface AccountProviderDescriptor {
  id: AccountProviderId;
  name: string;
  scopeSummary: string;
  loginEntryUrl: string;
  authSteps: readonly string[];
  defaultSubSessions: readonly {
    serviceId: string;
    label: string;
    host: string;
  }[];
}
