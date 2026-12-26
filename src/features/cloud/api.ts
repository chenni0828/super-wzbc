import type { CloudSyncScopePreferences } from "../sync-center/api";
import type { ApiResponse } from "../../platform/contracts";
import { invokeBackend } from "../../platform/tauriBridge";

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
  batchId?: string;
  version: number;
  fileId: string;
  contentSha256: string;
  byteLength: number;
  createdAt: string;
  deviceId: string;
}

export interface CloudAnnouncementView {
  itemId: string;
  title: string;
  summary: string;
  updatedAt: string;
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
  quota: CloudQuotaView | null;
  backups: BackupPointView[];
  announcements: CloudAnnouncementView[];
  officialBanks: OfficialBankView[];
  pendingOutboxCount: number;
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

export interface LoginReviewPreview {
  token: string;
  userId: string;
  ownerSpaceId: string;
  remoteHeadVersion: number;
  remoteFileId: string | null;
  generatedAt: string;
  localSummary: CloudSpaceDataSummary;
  guestSummary: CloudSpaceDataSummary;
  items: LoginReviewItem[];
}

export interface LoginMergeDecision {
  itemId: string;
  resolution: "keep_local" | "use_remote" | "keep_both" | "skip" | string;
}

export interface CloudLoginReviewApplyInput {
  token: string;
  decisions: LoginMergeDecision[];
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
  lane: "full_backup" | "progress_events";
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
  schoolMatches: boolean;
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

export function getCloudStatus(refreshRemote = false): Promise<ApiResponse<CloudStatusOverview>> {
  return invokeBackend<CloudStatusOverview>(
    "cloud_get_status",
    { refreshRemote },
    () => NOT_AVAILABLE()
  );
}

export function saveCloudRuntimeConfig(
  config: CloudRuntimeConfig
): Promise<ApiResponse<CloudStatusOverview>> {
  return invokeBackend<CloudStatusOverview>(
    "cloud_save_runtime_config",
    { config },
    () => NOT_AVAILABLE()
  );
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

export function loginCloudAccount(
  input: CloudLoginInput
): Promise<ApiResponse<CloudStatusOverview>> {
  return invokeBackend<CloudStatusOverview>(
    "cloud_login",
    { input },
    () => NOT_AVAILABLE()
  );
}

export function checkStartupAnnouncements(): Promise<ApiResponse<CloudStatusOverview>> {
  return invokeBackend<CloudStatusOverview>("cloud_startup_announcements", undefined, () => NOT_AVAILABLE());
}

export function prepareLoginReview(guestOnly = true): Promise<ApiResponse<LoginReviewPreview>> {
  return invokeBackend<LoginReviewPreview>(
    "cloud_prepare_login_review",
    { guestOnly },
    () => NOT_AVAILABLE()
  );
}

export function applyLoginReview(
  input: CloudLoginReviewApplyInput
): Promise<ApiResponse<CloudStatusOverview>> {
  return invokeBackend<CloudStatusOverview>(
    "cloud_apply_login_review",
    { input },
    () => NOT_AVAILABLE()
  );
}

export function prepareLogout(): Promise<ApiResponse<CloudLogoutPreview>> {
  return invokeBackend<CloudLogoutPreview>(
    "cloud_prepare_logout",
    undefined,
    () => NOT_AVAILABLE()
  );
}

export function logoutCloudAccount(
  input?: CloudLogoutInput
): Promise<ApiResponse<CloudStatusOverview>> {
  return invokeBackend<CloudStatusOverview>(
    "cloud_logout",
    input ? { input } : undefined,
    () => NOT_AVAILABLE()
  );
}

export function claimLocalDataToCloud(): Promise<ApiResponse<CloudStatusOverview>> {
  return invokeBackend<CloudStatusOverview>(
    "cloud_claim_local_data",
    undefined,
    () => NOT_AVAILABLE()
  );
}

export function scanSensitiveBeforeSync(): Promise<ApiResponse<SensitiveScanFinding[]>> {
  return invokeBackend<SensitiveScanFinding[]>(
    "cloud_scan_sensitive_text",
    undefined,
    () => ({ ok: true, code: "OK", message: "无异常", data: [] })
  );
}

export function syncCloudNow(
  input: CloudSyncNowInput
): Promise<ApiResponse<CloudSyncResult>> {
  return invokeBackend<CloudSyncResult>(
    "cloud_sync_now",
    { input },
    () => NOT_AVAILABLE()
  );
}

export function listSyncConflicts(): Promise<ApiResponse<SyncConflictView[]>> {
  return invokeBackend<SyncConflictView[]>(
    "cloud_list_conflicts",
    undefined,
    () => ({ ok: true, code: "OK", message: "无冲突", data: [] })
  );
}

export function resolveSyncConflict(
  conflictId: string,
  resolution: "keep_local" | "keep_remote" | "keep_both"
): Promise<ApiResponse<SyncConflictView[]>> {
  return invokeBackend<SyncConflictView[]>(
    "cloud_resolve_conflict",
    { input: { conflictId, resolution } },
    () => NOT_AVAILABLE()
  );
}

export function previewCloudRestore(fileId: string): Promise<ApiResponse<RestorePreview>> {
  return invokeBackend<RestorePreview>(
    "cloud_preview_restore",
    { fileId },
    () => NOT_AVAILABLE()
  );
}

export function executeCloudRestore(
  fileId: string,
  mode: "copy" | "overwrite" | "latest",
  confirmedOverwrite = false
): Promise<ApiResponse<ExecuteRestoreResult>> {
  return invokeBackend<ExecuteRestoreResult>(
    "cloud_execute_restore",
    { input: { fileId, mode, confirmedOverwrite } },
    () => NOT_AVAILABLE()
  );
}

export function clearCampusCloudCategory(
  category: "schedule" | "exams" | "tasks" | "electricity_summary" | "library_seat_summary"
): Promise<ApiResponse<CloudSyncResult>> {
  return invokeBackend<CloudSyncResult>(
    "cloud_clear_campus_category",
    { category },
    () => NOT_AVAILABLE()
  );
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

export function deleteCloudAccount(): Promise<ApiResponse<CloudStatusOverview>> {
  return invokeBackend<CloudStatusOverview>(
    "cloud_delete_account",
    undefined,
    () => NOT_AVAILABLE()
  );
}

export function runDueCloudSyncs(): Promise<ApiResponse<AutoCloudSyncReport>> {
  return invokeBackend<AutoCloudSyncReport>(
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
