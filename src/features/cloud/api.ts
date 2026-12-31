import type { CloudSyncScopePreferences } from "../sync-center/api";
import type { ApiResponse } from "../../platform/contracts";
import { invokeBackend } from "../../platform/tauriBridge";
import {
  readMemorySnapshot,
  snapshotGeneration,
  writeMemorySnapshot,
} from "../../shared/snapshotCache";

export interface CloudRuntimeConfig {
  appwriteEndpoint: string;
  appwriteProjectId: string;
  coreApiUrl: string;
  mcpUrl: string;
  webAppUrl: string;
}

export interface CloudSessionView {
  userId: string;
  email: string;
  displayName: string | null;
  schoolId: string;
  ownerSpaceId: string;
  role: "user" | "admin" | string;
  mfaEnabled: boolean;
  lastVerifiedAt: string | null;
}

export interface CloudQuotaView {
  dateKey: string;
  fullUsed: number;
  fullLimit: number | null;
  progressUsed: number;
  progressLimit: number | null;
  writePaused: boolean;
  globalLevel: "normal" | "warn" | "throttle" | "block" | string;
  maxChunkBytes: number;
  backupRetentionCount: number;
}

export interface BackupPointView {
  backupId: string;
  uploadKind?: "full_backup" | "record_delta" | null;
  uploadBytes?: number | null;
  batchId?: string;
  version: number;
  fileId: string;
  contentSha256: string;
  byteLength: number;
  createdAt: string;
  deviceId: string;
}

export interface OfficialBankView {
  itemId: string;
  title: string;
  summary: string;
  fileId: string | null;
  contentSha256: string | null;
  updatedAt: string;
}

export interface OfficialBankDownload {
  itemId: string;
  contentSha256: string;
  content: string;
}

export interface CloudSyncPlan {
  banks: number;
  questions: number;
  learningEvents: number;
  countdowns: number;
  otherRecords: number;
  eligibleProgress: number;
  progressOnly: boolean;
}

export interface CloudStatusOverview {
  configured: boolean;
  runtimeConfig: CloudRuntimeConfig;
  activeOwnerSpaceId: string;
  deviceId: string;
  session: CloudSessionView | null;
  hasUnclaimedLocalData: boolean;
  hasLocalData: boolean;
  syncPreferences: CloudSyncScopePreferences;
  localCloudVersion: number;
  remoteCloudVersion: number | null;
  remoteUpdatedAt?: string | null;
  quota: CloudQuotaView | null;
  backups: BackupPointView[];
  officialBanks: OfficialBankView[];
  pendingOutboxCount: number;
  syncPlan?: CloudSyncPlan | null;
  openConflictCount: number;
}

export interface CloudSpaceDataSummary {
  banks: number;
  questions: number;
  countdowns: number;
  scheduleCourses: number;
  scheduleUnscheduledCourses: number;
  campusExams: number;
  tasks: number;
  tasksPending: number;
  tasksOverdue: number;
  tasksCompleted: number;
}

export interface LoginReviewField {
  field: string;
  local: unknown;
  remote: unknown;
}

export interface LoginReviewItem {
  remoteEntityId?: string | null;
  sameOfficialSource?: boolean;
  itemId: string;
  category: string;
  entityId: string;
  title: string;
  sourceSpace: "account" | "local" | string;
  status: "local_only" | "remote_only" | "different" | string;
  localUpdatedAt: string | null;
  remoteUpdatedAt: string | null;
  localHash: string | null;
  remoteHash: string | null;
  fields: LoginReviewField[];
  recommended: "keep_local" | "use_remote" | "keep_both" | string;
}

export type LoginReviewMode = "unified" | "guest_only" | "account_only";

export interface LoginReviewPreview {
  token: string;
  userId: string;
  ownerSpaceId: string;
  mode?: LoginReviewMode;
  remoteHeadVersion: number;
  remoteFileId: string | null;
  generatedAt: string;
  localSummary: CloudSpaceDataSummary;
  guestSummary: CloudSpaceDataSummary;
  remoteSummary?: CloudSpaceDataSummary | null;
  items: LoginReviewItem[];
}

export interface LoginMergeDecision {
  itemId: string;
  resolution: "keep_local" | "use_remote" | "keep_both" | "skip" | string;
}

export interface CloudLoginReviewApplyInput {
  token: string;
  decisions: LoginMergeDecision[];
  clearGuestAfterApply?: boolean;
}

export interface CloudLogoutPreview {
  userId: string;
  email: string;
  ownerSpaceId: string;
  summary: CloudSpaceDataSummary;
  unsyncedCount: number;
}

export interface CloudLogoutInput {
  choice: "keep_local" | "follow_account";
}

export interface CloudRegisterInput {
  inviteCode: string;
  email: string;
  password: string;
  displayName?: string;
}

export interface CloudRegisterResult {
  userId: string;
  email: string;
  schoolId: string;
}

export interface CloudLoginInput {
  resume?: boolean;
  otp?: string;
  recovery?: boolean;
  email: string;
  password: string;
}

export interface SensitiveScanFinding {
  entityType: string;
  entityId: string;
  field: string;
  reason: string;
  preview: string;
}

export interface CloudSyncNowInput {
  lane: "full_backup" | "progress_events" | "pull_progress";
  ignoreSensitiveWarnings?: boolean;
}

export interface CloudSyncResult {
  lane: string;
  skipped: boolean;
  headVersion: number;
  contentSha256: string;
  byteLength: number;
  sensitiveWarnings: SensitiveScanFinding[];
  syncedAt: string;
}

export interface AutoCloudSyncReport {
  checkedAt: string;
  fullExecuted: boolean;
  progressExecuted: boolean;
  retryAfterSeconds: number;
  skippedReasons: string[];
  messages: string[];
}

export interface SyncConflictView {
  conflictId: string;
  entityType: string;
  entityId: string;
  fieldName: string;
  baseJson: string | null;
  localJson: string | null;
  remoteJson: string | null;
  status: string;
  createdAt: string;
}

export interface RestorePreview {
  fileId: string;
  schemaVersion: number;
  schoolId: string;
  exportedAt: string;
  bankCount: number;
  questionCount: number;
  learningEventCount: number;
  examSessionCount: number;
  countdownCount: number;
  scheduleCourseCount: number;
  campusExamCount: number;
  taskCount: number;
  hasElectricitySummary: boolean;
  hasLibrarySeatSummary: boolean;
  navigationMobilePinned?: string[] | null;
  navigationDesktopPinned?: string[] | null;
  schoolMatches: boolean;
  localStateFingerprint?: string;
  backupVersion?: number;
  effectiveVersion?: number;
  isLatestBackup?: boolean;
  appendedProgressEventCount?: number;
  includesLatestProgress?: boolean;
}

export interface ExecuteRestoreResult {
  mode: string;
  safetyBackupPath: string | null;
  restoredBanks: number;
  restoredQuestions: number;
  restoredEvents: number;
  restoredCourses: number;
  verifiedOk: boolean;
}

export interface McpGrantView {
  userId: string;
  schoolId: string;
  revokedBefore: string;
  allowStudy: boolean;
  allowSchedule: boolean;
  allowExams: boolean;
  allowTasks: boolean;
  allowCountdowns: boolean;
  updatedAt: string;
}

export interface UpdateMcpGrantInput {
  allowStudy?: boolean;
  allowSchedule?: boolean;
  allowExams?: boolean;
  allowTasks?: boolean;
  allowCountdowns?: boolean;
  revokeAllTokensNow?: boolean;
}

const NOT_AVAILABLE = <T,>(message = "云服务暂不可用"): ApiResponse<T> => ({
  ok: false,
  code: "NOT_IMPLEMENTED",
  message,
  data: null,
});

export const CLOUD_STATUS_SNAPSHOT_KEY = "cloud.status";
let cloudLocalDirty = false;
let cloudSnapshotEpoch = 0;
let pendingLocalStatusRequest: Promise<ApiResponse<CloudStatusOverview>> | null = null;
let pendingLocalStatusGen = -1;
let pendingLocalStatusEpoch = -1;

function mergeLocalIntoSnapshot(
  next: CloudStatusOverview,
  prev: CloudStatusOverview | null
): CloudStatusOverview {
  if (next.remoteCloudVersion !== null) return next;
  const sameAccount = Boolean(
    prev?.session &&
      next.session &&
      prev.session.userId === next.session.userId &&
      prev.activeOwnerSpaceId === next.activeOwnerSpaceId &&
      prev.configured === next.configured &&
      prev.runtimeConfig.coreApiUrl === next.runtimeConfig.coreApiUrl &&
      prev.runtimeConfig.appwriteProjectId === next.runtimeConfig.appwriteProjectId
  );
  if (
    sameAccount &&
    prev &&
    prev.remoteCloudVersion !== null &&
    next.localCloudVersion <= prev.remoteCloudVersion
  ) {
    return {
      ...next,
      remoteCloudVersion: prev.remoteCloudVersion,
      remoteUpdatedAt: prev.remoteUpdatedAt,
      quota: prev.quota,
      backups: prev.backups,
      officialBanks: prev.officialBanks,
    };
  }
  return next;
}

export function readCloudStatusSnapshot(): CloudStatusOverview | null {
  return readMemorySnapshot<CloudStatusOverview>(CLOUD_STATUS_SNAPSHOT_KEY);
}

export function isCloudStatusLocalDirty(): boolean {
  return cloudLocalDirty;
}

export function writeCloudStatusSnapshot(
  next: CloudStatusOverview,
  mode: "remote" | "local" = "remote"
): CloudStatusOverview {
  const merged =
    mode === "local" ? mergeLocalIntoSnapshot(next, readCloudStatusSnapshot()) : next;
  cloudLocalDirty = false;
  writeMemorySnapshot(CLOUD_STATUS_SNAPSHOT_KEY, merged);
  return merged;
}

export function clearCloudRemoteSnapshot(markLocalDirty = false): void {
  if (markLocalDirty) {
    cloudSnapshotEpoch++;
    cloudLocalDirty = true;
    pendingLocalStatusRequest = null;
  }
  const prev = readCloudStatusSnapshot();
  if (!prev) return;
  if (
    prev.remoteCloudVersion === null &&
    prev.quota === null &&
    prev.backups.length === 0 &&
    prev.officialBanks.length === 0
  ) {
    return;
  }
  writeMemorySnapshot(CLOUD_STATUS_SNAPSHOT_KEY, {
    ...prev,
    remoteCloudVersion: null,
    remoteUpdatedAt: null,
    quota: null,
    backups: [],
    officialBanks: [],
  });
}

export function patchCloudSyncPreferencesSnapshot(
  syncPreferences: CloudSyncScopePreferences
): void {
  cloudSnapshotEpoch++;
  pendingLocalStatusRequest = null;
  const prev = readCloudStatusSnapshot();
  if (!prev) return;
  writeMemorySnapshot(CLOUD_STATUS_SNAPSHOT_KEY, {
    ...prev,
    syncPreferences,
  });
}

export function getCloudStatus(refreshRemote = false): Promise<ApiResponse<CloudStatusOverview>> {
  const gen = snapshotGeneration(CLOUD_STATUS_SNAPSHOT_KEY);
  const epoch = cloudSnapshotEpoch;
  if (
    !refreshRemote &&
    pendingLocalStatusRequest &&
    pendingLocalStatusGen === gen &&
    pendingLocalStatusEpoch === epoch &&
    !cloudLocalDirty
  ) {
    return pendingLocalStatusRequest;
  }
  const request = invokeBackend<CloudStatusOverview>(
    "cloud_get_status",
    { refreshRemote },
    () => NOT_AVAILABLE()
  ).then((res) => {
    if (
      epoch === cloudSnapshotEpoch &&
      gen === snapshotGeneration(CLOUD_STATUS_SNAPSHOT_KEY)
    ) {
      if (res.ok && res.data) {
        writeCloudStatusSnapshot(res.data, refreshRemote ? "remote" : "local");
      } else if (refreshRemote) {
        clearCloudRemoteSnapshot(false);
      }
    }
    return res;
  });
  if (!refreshRemote) {
    pendingLocalStatusGen = gen;
    pendingLocalStatusEpoch = epoch;
    const tracked = request.finally(() => {
      if (pendingLocalStatusRequest === tracked) {
        pendingLocalStatusRequest = null;
      }
    });
    pendingLocalStatusRequest = tracked;
    return tracked;
  }
  return request;
}

export async function saveCloudRuntimeConfig(
  config: CloudRuntimeConfig
): Promise<ApiResponse<CloudStatusOverview>> {
  cloudSnapshotEpoch++;
  const res = await invokeBackend<CloudStatusOverview>(
    "cloud_save_runtime_config",
    { config },
    () => NOT_AVAILABLE()
  );
  if (res.ok && res.data) {
    writeCloudStatusSnapshot(res.data, "remote");
  } else {
    clearCloudRemoteSnapshot(true);
  }
  if (res.ok && typeof window !== "undefined") {
    window.dispatchEvent(new Event("announcements-scope-changed"));
  }
  return res;
}

export function registerCloudAccount(
  input: CloudRegisterInput
): Promise<ApiResponse<CloudRegisterResult>> {
  return invokeBackend<CloudRegisterResult>(
    "cloud_register_with_invite",
    { input },
    () => NOT_AVAILABLE()
  );
}

export async function loginCloudAccount(
  input: CloudLoginInput
): Promise<ApiResponse<CloudStatusOverview>> {
  cloudSnapshotEpoch++;
  const res = await invokeBackend<CloudStatusOverview>(
    "cloud_login",
    { input },
    () => NOT_AVAILABLE()
  );
  if (res.ok && res.data) {
    writeCloudStatusSnapshot(res.data, "remote");
  }
  return res;
}


export function prepareLoginReview(
  guestOnlyOrOptions: boolean | { mode?: LoginReviewMode; guestOnly?: boolean } = true
): Promise<ApiResponse<LoginReviewPreview>> {
  const payload =
    typeof guestOnlyOrOptions === "boolean"
      ? { guestOnly: guestOnlyOrOptions }
      : {
          mode: guestOnlyOrOptions.mode,
          guestOnly:
            guestOnlyOrOptions.guestOnly ??
            (guestOnlyOrOptions.mode === "guest_only"),
        };
  return invokeBackend<LoginReviewPreview>(
    "cloud_prepare_login_review",
    payload,
    () => NOT_AVAILABLE()
  );
}

export async function applyLoginReview(
  input: CloudLoginReviewApplyInput
): Promise<ApiResponse<CloudStatusOverview>> {
  cloudSnapshotEpoch++;
  const res = await invokeBackend<CloudStatusOverview>(
    "cloud_apply_login_review",
    { input },
    () => NOT_AVAILABLE()
  );
  if (res.ok && res.data) {
    writeCloudStatusSnapshot(res.data, "local");
  }
  return res;
}

export function prepareLogout(): Promise<ApiResponse<CloudLogoutPreview>> {
  return invokeBackend<CloudLogoutPreview>(
    "cloud_prepare_logout",
    undefined,
    () => NOT_AVAILABLE()
  );
}

export async function logoutCloudAccount(
  input?: CloudLogoutInput
): Promise<ApiResponse<CloudStatusOverview>> {
  cloudSnapshotEpoch++;
  const res = await invokeBackend<CloudStatusOverview>(
    "cloud_logout",
    input ? { input } : undefined,
    () => NOT_AVAILABLE()
  );
  if (res.ok && res.data) {
    writeCloudStatusSnapshot(res.data, "remote");
  }
  return res;
}

export async function claimLocalDataToCloud(): Promise<ApiResponse<CloudStatusOverview>> {
  cloudSnapshotEpoch++;
  const res = await invokeBackend<CloudStatusOverview>(
    "cloud_claim_local_data",
    undefined,
    () => NOT_AVAILABLE()
  );
  if (res.ok && res.data) {
    writeCloudStatusSnapshot(res.data, "local");
  }
  return res;
}

export function scanSensitiveBeforeSync(): Promise<ApiResponse<SensitiveScanFinding[]>> {
  return invokeBackend<SensitiveScanFinding[]>(
    "cloud_scan_sensitive_text",
    undefined,
    () => ({ ok: true, code: "OK", message: "无异常", data: [] })
  );
}

export async function syncCloudNow(
  input: CloudSyncNowInput
): Promise<ApiResponse<CloudSyncResult>> {
  const res = await invokeBackend<CloudSyncResult>(
    "cloud_sync_now",
    { input },
    () => NOT_AVAILABLE()
  );
  if (res.ok && res.data && !res.data.skipped) {
    clearCloudRemoteSnapshot(true);
  }
  return res;
}

export function listSyncConflicts(): Promise<ApiResponse<SyncConflictView[]>> {
  return invokeBackend<SyncConflictView[]>(
    "cloud_list_conflicts",
    undefined,
    () => ({ ok: true, code: "OK", message: "无冲突", data: [] })
  );
}

export async function resolveSyncConflict(
  conflictId: string,
  resolution: "keep_local" | "keep_remote" | "keep_both"
): Promise<ApiResponse<SyncConflictView[]>> {
  const res = await invokeBackend<SyncConflictView[]>(
    "cloud_resolve_conflict",
    { input: { conflictId, resolution } },
    () => NOT_AVAILABLE()
  );
  if (res.ok) {
    clearCloudRemoteSnapshot(true);
  }
  return res;
}

export function previewCloudRestore(fileId: string): Promise<ApiResponse<RestorePreview>> {
  return invokeBackend<RestorePreview>(
    "cloud_preview_restore",
    { fileId },
    () => NOT_AVAILABLE()
  );
}

export async function executeCloudRestore(
  fileId: string,
  mode: "copy" | "overwrite" | "latest",
  confirmedOverwrite = false,
  options?: {
    expectedLocalStateFingerprint?: string;
    expectedEffectiveVersion?: number;
    expectedLatestBackup?: boolean;
  }
): Promise<ApiResponse<ExecuteRestoreResult>> {
  const res = await invokeBackend<ExecuteRestoreResult>(
    "cloud_execute_restore",
    {
      input: {
        fileId,
        mode,
        confirmedOverwrite,
        ...(options?.expectedLocalStateFingerprint
          ? { expectedLocalStateFingerprint: options.expectedLocalStateFingerprint }
          : {}),
        ...(options?.expectedEffectiveVersion != null
          ? { expectedEffectiveVersion: options.expectedEffectiveVersion }
          : {}),
        ...(options?.expectedLatestBackup != null
          ? { expectedLatestBackup: options.expectedLatestBackup }
          : {}),
      },
    },
    () => NOT_AVAILABLE()
  );
  if (res.ok && res.data?.verifiedOk) {
    clearCloudRemoteSnapshot(true);
  }
  return res;
}

export async function clearCampusCloudCategory(
  category: "schedule" | "exams" | "tasks" | "electricity_summary" | "library_seat_summary"
): Promise<ApiResponse<CloudSyncResult>> {
  const res = await invokeBackend<CloudSyncResult>(
    "cloud_clear_campus_category",
    { category },
    () => NOT_AVAILABLE()
  );
  if (res.ok && res.data && !res.data.skipped) {
    clearCloudRemoteSnapshot(true);
  }
  return res;
}

export function getMcpGrants(): Promise<ApiResponse<McpGrantView>> {
  return invokeBackend<McpGrantView>("cloud_get_mcp_grants", undefined, () => NOT_AVAILABLE());
}

export function updateMcpGrants(
  input: UpdateMcpGrantInput
): Promise<ApiResponse<McpGrantView>> {
  return invokeBackend<McpGrantView>(
    "cloud_update_mcp_grants",
    { input },
    () => NOT_AVAILABLE()
  );
}

export async function deleteCloudAccount(): Promise<ApiResponse<CloudStatusOverview>> {
  cloudSnapshotEpoch++;
  const res = await invokeBackend<CloudStatusOverview>(
    "cloud_delete_account",
    undefined,
    () => NOT_AVAILABLE()
  );
  if (res.ok && res.data) {
    writeCloudStatusSnapshot(res.data, "remote");
  }
  return res;
}

export async function runDueCloudSyncs(): Promise<ApiResponse<AutoCloudSyncReport>> {
  const res = await invokeBackend<AutoCloudSyncReport>(
    "cloud_run_due_syncs",
    undefined,
    () => ({
      ok: true,
      code: "OK",
      message: "网页端由当前页面负责自动同步",
      data: {
        checkedAt: new Date().toISOString(),
        fullExecuted: false,
        progressExecuted: false,
        retryAfterSeconds: 0,
        skippedReasons: [],
        messages: [],
      },
    })
  );
  if (res.ok && res.data && (res.data.fullExecuted || res.data.progressExecuted)) {
    clearCloudRemoteSnapshot(true);
  }
  return res;
}

export function downloadOfficialBank(
  itemId: string,
  fileId: string
): Promise<ApiResponse<OfficialBankDownload>> {
  return invokeBackend<OfficialBankDownload>(
    "cloud_download_official_bank",
    { itemId, fileId },
    () => NOT_AVAILABLE()
  );
}
