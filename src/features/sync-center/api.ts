import type { ApiResponse } from "../../platform/contracts";
import { invokeBackend } from "../../platform/tauriBridge";
import { patchCloudSyncPreferencesSnapshot } from "../cloud/api";

export type FetchFrequency =
  | "daily_midnight"
  | "every_login"
  | "daily_first_login"
  | "daily_first_open"
  | "interval"
  | "manual"
  | "off";

export interface LocalFetchPolicyView {
  moduleId: string;
  label: string;
  providerId: string;
  frequency: FetchFrequency;
  intervalMinutes: number | null;
  enabled: boolean;
  supported: boolean;
  lastRunAt: string | null;
  lastStatus: string | null;
  lastMessage: string | null;
  nextDueAt: string | null;
}

export interface CloudSyncScopePreferences {
  cloudSyncEnabled: boolean;
  questionBank: boolean;
  schedule: boolean;
  exams: boolean;
  tasks: boolean;
  electricitySummary: boolean;
  librarySeatSummary: boolean;
  preferences: boolean;
  autoNightlySync: boolean;
  autoProgressSync: boolean;
}

export interface SyncLogItem {
  id: number;
  category: "local_fetch" | "cloud_sync" | "backup_restore" | string;
  moduleId: string;
  status: string;
  detail: string;
  createdAt: string;
}

export interface SyncCenterSnapshot {
  policies: LocalFetchPolicyView[];
  cloudPreferences: CloudSyncScopePreferences;
  logs: SyncLogItem[];
  pendingOutboxCount: number;
  openConflictCount: number;
  autoSyncWindowLabel: string;
  cloudVersion: number;
  cloudSignedIn: boolean;
  lastFullSyncAt: string | null;
  lastProgressSyncAt: string | null;
  campusSwitchPaused: boolean;
}

export interface UpdateFetchPolicyInput {
  moduleId: string;
  frequency: FetchFrequency;
  intervalMinutes?: number | null;
  enabled: boolean;
}

export interface DueCatchupReport {
  trigger: string;
  executedModules: string[];
  skippedModules: string[];
  failedModules: string[];
}

export function createDefaultCloudSyncScope(): CloudSyncScopePreferences {
  return {
    cloudSyncEnabled: false,
    questionBank: true,
    schedule: false,
    exams: false,
    tasks: false,
    electricitySummary: false,
    librarySeatSummary: false,
    preferences: false,
    autoNightlySync: true,
    autoProgressSync: true,
  };
}

export function getSyncCenterSnapshot(): Promise<ApiResponse<SyncCenterSnapshot>> {
  return invokeBackend<SyncCenterSnapshot>(
    "sync_center_get_snapshot",
    undefined,
    () => ({
      ok: true,
      code: "OK",
      message: "已读取本地同步设置",
      data: {
        policies: [],
        cloudPreferences: createDefaultCloudSyncScope(),
        logs: [],
        pendingOutboxCount: 0,
        openConflictCount: 0,
        autoSyncWindowLabel: "每日 00:30（北京时间错峰窗口）",
        cloudVersion: 0,
        cloudSignedIn: false,
        lastFullSyncAt: null,
        lastProgressSyncAt: null,
        campusSwitchPaused: false,
      },
    })
  );
}

export function updateFetchPolicy(
  input: UpdateFetchPolicyInput
): Promise<ApiResponse<SyncCenterSnapshot>> {
  return invokeBackend<SyncCenterSnapshot>(
    "sync_center_update_policy",
    { input },
    () => ({
      ok: false,
      code: "NOT_IMPLEMENTED",
      message: "网页端仅展示已同步数据，不执行校园系统自动抓取",
      data: null,
    })
  );
}

export async function updateCloudSyncPreferences(
  prefs: CloudSyncScopePreferences
): Promise<ApiResponse<SyncCenterSnapshot>> {
  const res = await invokeBackend<SyncCenterSnapshot>(
    "sync_center_update_cloud_preferences",
    { prefs },
    () => ({
      ok: false,
      code: "NOT_IMPLEMENTED",
      message: "无法更新云同步配置",
      data: null,
    })
  );
  if (res.ok && res.data) {
    patchCloudSyncPreferencesSnapshot(res.data.cloudPreferences);
  }
  return res;
}

export function runDueLocalFetches(
  trigger = "manual"
): Promise<ApiResponse<DueCatchupReport>> {
  return invokeBackend<DueCatchupReport>(
    "sync_center_run_due_local_fetches",
    { trigger },
    () => ({
      ok: false,
      code: "NOT_IMPLEMENTED",
      message: "网页端不接管校园账号会话，请使用桌面端或移动端自动获取",
      data: null,
    })
  );
}

export function clearSyncCenterLogs(): Promise<ApiResponse<SyncCenterSnapshot>> {
  return invokeBackend<SyncCenterSnapshot>(
    "sync_center_clear_logs",
    undefined,
    () => ({
      ok: false,
      code: "NOT_IMPLEMENTED",
      message: "无法清空同步日志",
      data: null,
    })
  );
}
