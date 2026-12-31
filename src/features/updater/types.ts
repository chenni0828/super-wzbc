export type UpdaterPlatform = "windows" | "android" | "ios" | "other";

export type UpdateChannel = "stable" | "beta";

export type UpdateMode = "optional" | "recommended" | "force";

export type InstallStrategy =
  | "inApp"
  | "androidApkInstaller"
  | "iosSideload"
  | "externalBrowser"
  | "webReload"
  | "unsupported";

export type UpdateCheckStatus =
  | "available"
  | "up_to_date"
  | "not_configured"
  | "unsupported";

export type UpdateProgressStage =
  | "downloading"
  | "installing"
  | "ready"
  | "opened_browser"
  | "opened_installer"
  | "permission_required"
  | "error";

export interface UpdaterRuntimeStatus {
  currentVersion: string;
  platform: UpdaterPlatform;
  channel: string;
  supportedChannels?: UpdateChannel[];
  configured: boolean;
  installStrategy: InstallStrategy;
  providerName: string;
}

export interface UpdateCheckResult {
  status: UpdateCheckStatus;
  hasUpdate: boolean;
  currentVersion: string;
  latestVersion: string | null;
  channel?: UpdateChannel;
  updateMode?: UpdateMode;
  declaredUpdateMode?: UpdateMode;
  minSupportedVersion?: string | null;
  forceMessage?: string | null;
  notes: string | null;
  pubDate: string | null;
  downloadUrl: string | null;
  sha256: string | null;
  fileSize: number | null;
  installStrategy: InstallStrategy;
  checkedAt: string;
}

export interface UpdateProgressPayload {
  stage: UpdateProgressStage;
  downloadedBytes: number;
  totalBytes: number | null;
  percent: number | null;
  message: string;
}

export interface UpdaterController {
  runtimeStatus: UpdaterRuntimeStatus | null;
  lastCheck: UpdateCheckResult | null;
  progress: UpdateProgressPayload | null;
  checking: boolean;
  updating: boolean;
  switchingChannel?: boolean;
  isForceUpdate?: boolean;
  modalOpen: boolean;
  feedback: string | null;
  ignoredVersion: string | null;
  checkUpdates: (options?: { silent?: boolean }) => Promise<void>;
  setChannel?: (channel: UpdateChannel) => Promise<void>;
  startUpdate: () => Promise<void>;
  relaunch: () => Promise<void>;
  ignoreLatestVersion: () => void;
  openModal: () => void;
  closeModal: () => void;
  clearFeedback: () => void;
  resetState?: () => void;
}

export function normalizeUpdateChannel(raw: string | null | undefined): UpdateChannel {
  return raw?.trim().toLowerCase() === "beta" ? "beta" : "stable";
}

export function resolveUpdateMode(
  result: Pick<UpdateCheckResult, "updateMode"> | null | undefined
): UpdateMode {
  if (result?.updateMode === "optional" || result?.updateMode === "force") {
    return result.updateMode;
  }
  return "recommended";
}
