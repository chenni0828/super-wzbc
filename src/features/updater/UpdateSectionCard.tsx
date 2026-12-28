import { Download, ExternalLink, RefreshCw, RotateCcw } from "lucide-react";
import { FloatingNotice } from "../../shared/FloatingNotice";
import type { UpdaterController, UpdaterPlatform } from "./types";
import "./updater.css";

interface UpdateSectionCardProps {
  updater: UpdaterController;
  /** 由外层页面统一渲染 FloatingNotice 时设为 true，避免同一页面多条浮层重叠 */
  suppressNotice?: boolean;
}

function formatReleaseTag(
  platform: UpdaterPlatform | undefined,
  channel: string | undefined
): string {
  if (platform === "other") {
    return "预览版";
  }
  const normalized = (channel || "stable").toLowerCase();
  if (normalized === "stable") return "稳定版";
  if (normalized === "beta") return "测试版";
  return channel || "稳定版";
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB"];
  let value = bytes;
  let idx = 0;
  while (value >= 1024 && idx < units.length - 1) {
    value /= 1024;
    idx += 1;
  }
  return `${value >= 10 || idx === 0 ? value.toFixed(0) : value.toFixed(1)} ${units[idx]}`;
}

function buildStatusSummary(updater: UpdaterController): string {
  const { runtimeStatus, lastCheck, checking } = updater;
  if (checking) {
    return "正在连接 CrabNebula Cloud 检查更新...";
  }
  if (lastCheck) {
    switch (lastCheck.status) {
      case "available":
        return lastCheck.latestVersion
          ? `发现新版本 v${lastCheck.latestVersion}，可立即升级`
          : "发现可用新版本";
      case "up_to_date":
        return "当前已是最新版本";
      case "not_configured":
        return "尚未配置 CrabNebula Cloud 托管参数（当前为占位配置）";
      case "unsupported":
        return "请在 Windows、Android 或 iOS 客户端中使用更新功能";
    }
  }
  if (runtimeStatus && !runtimeStatus.configured) {
    return runtimeStatus.platform === "other"
      ? "纯浏览器预览环境不提供客户端更新能力"
      : "尚未配置 CrabNebula Cloud 托管参数（当前为占位配置）";
  }
  return "启动时自动静默检查，也可随时手动核验最新版本";
}

export function UpdateSectionCard({
  updater,
  suppressNotice = false,
}: UpdateSectionCardProps) {
  const {
    runtimeStatus,
    lastCheck,
    progress,
    checking,
    updating,
    feedback,
    checkUpdates,
    openModal,
    relaunch,
    clearFeedback,
  } = updater;

  const versionText = runtimeStatus?.currentVersion
    ? `v${runtimeStatus.currentVersion}`
    : "--";
  const releaseTag = formatReleaseTag(
    runtimeStatus?.platform,
    runtimeStatus?.channel
  );
  const hasUpdate = Boolean(lastCheck?.hasUpdate && lastCheck.latestVersion);
  const isReadyToRestart = progress?.stage === "ready";
  const isDownloading =
    progress?.stage === "downloading" || progress?.stage === "installing";

  return (
    <div className="updater-card" data-testid="updater-section-card">
      <div className="updater-card__row">
        <div className="updater-card__info">
          <div className="updater-card__title-line">
            <h3 className="updater-card__title">SuperWZBC</h3>
            <span
              className="updater-version-inline tabular"
              data-testid="updater-current-version"
            >
              {versionText}
            </span>
            <span className="updater-badge">{releaseTag}</span>
          </div>
          <p className="updater-card__desc">{buildStatusSummary(updater)}</p>
        </div>

        <div className="updater-card__actions">
          <button
            type="button"
            className="btn-secondary"
            data-testid="updater-check-button"
            disabled={checking || updating}
            onClick={() => void checkUpdates({ silent: false })}
          >
            <RefreshCw
              size={15}
              strokeWidth={1.9}
              className={checking ? "updater-spin" : undefined}
              aria-hidden="true"
            />
            <span>{checking ? "检查中..." : "检查更新"}</span>
          </button>

          {isReadyToRestart ? (
            <button
              type="button"
              className="btn-primary"
              data-testid="updater-relaunch-button"
              onClick={() => void relaunch()}
            >
              <RotateCcw size={15} strokeWidth={1.9} aria-hidden="true" />
              <span>立即重启应用</span>
            </button>
          ) : hasUpdate ? (
            <button
              type="button"
              className="btn-primary"
              data-testid="updater-open-modal-button"
              onClick={openModal}
            >
              {lastCheck?.installStrategy === "externalBrowser" ||
              lastCheck?.installStrategy === "iosSideload" ? (
                <ExternalLink size={15} strokeWidth={1.9} aria-hidden="true" />
              ) : (
                <Download size={15} strokeWidth={1.9} aria-hidden="true" />
              )}
              <span>查看新版本 v{lastCheck?.latestVersion}</span>
            </button>
          ) : null}
        </div>
      </div>

      {isDownloading && progress && (
        <div className="updater-progress" data-testid="updater-inline-progress">
          <div className="updater-progress__head">
            <span>{progress.message}</span>
            <span className="tabular">
              {progress.percent != null ? `${progress.percent}%` : ""}
              {progress.totalBytes
                ? ` · ${formatBytes(progress.downloadedBytes)} / ${formatBytes(progress.totalBytes)}`
                : progress.downloadedBytes > 0
                  ? ` · ${formatBytes(progress.downloadedBytes)}`
                  : ""}
            </span>
          </div>
          <div
            className="updater-progress__track"
            role="progressbar"
            aria-valuenow={
              progress.percent != null
                ? Math.max(0, Math.min(100, progress.percent))
                : undefined
            }
            aria-valuemin={0}
            aria-valuemax={100}
          >
            <div
              className={`updater-progress__fill${progress.percent == null ? " updater-progress__fill--indeterminate" : ""}`}
              style={
                progress.percent != null
                  ? {
                      transform: `scaleX(${
                        Math.max(0, Math.min(100, progress.percent)) / 100
                      })`,
                    }
                  : undefined
              }
            />
          </div>
        </div>
      )}

      {!suppressNotice && (
        <FloatingNotice
          message={!isDownloading ? feedback : null}
          tone={progress?.stage === "error" ? "error" : "info"}
          onClose={clearFeedback}
        />
      )}
    </div>
  );
}
