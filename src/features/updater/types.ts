export type UpdaterPlatform = "windows" | "android" | "ios" | "other";

export type InstallStrategy =
  | "inApp"
  | "androidApkInstaller"
  | "iosSideload"
  | "externalBrowser"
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
  configured: boolean;
  installStrategy: InstallStrategy;
  providerName: string;
}

export interface UpdateCheckResult {
  status: UpdateCheckStatus;
  hasUpdate: boolean;
  currentVersion: string;
  latestVersion: string | null;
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
  modalOpen: boolean;
  feedback: string | null;
  ignoredVersion: string | null;
  checkUpdates: (options?: { silent?: boolean }) => Promise<void>;
  startUpdate: () => Promise<void>;
  relaunch: () => Promise<void>;
  ignoreLatestVersion: () => void;
  openModal: () => void;
  closeModal: () => void;
  clearFeedback: () => void;
  resetState?: () => void;
}
