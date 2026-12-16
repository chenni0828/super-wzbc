import type { ClientLogEntry } from "../../shared/clientLogger";

export interface ClearLocalDataInput {
  includeLogs?: boolean;
  includeQuestionBanks?: boolean;
}

export interface ClearLocalDataResult {
  clearedDataFiles: number;
  clearedVaultFiles: number;
  clearedLogFiles: number;
  clearedCacheFiles: number;
  webviewCleared: boolean;
  webviewDeferredClear: boolean;
  questionBanksCleared?: boolean;
  clearedAt: string;
}

export interface ExportLogsInput {
  frontendLogs?: ClientLogEntry[];
  shareOnMobile?: boolean;
}

export interface ExportLogsResult {
  fileName: string;
  filePath: string;
  bytes: number;
  lineCount: number;
  openedLocation: boolean;
  sharedViaSystem: boolean;
  exportedAt: string;
  content: string;
}

export interface FriendLinkItem {
  id: string;
  name: string;
  description: string;
  url: string;
  tag: string | null;
}
