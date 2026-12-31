import { Download, ExternalLink, RefreshCw, RotateCcw } from "lucide-react";
import { FloatingNotice } from "../../shared/FloatingNotice";
import {
  normalizeUpdateChannel,
  resolveUpdateMode,
  type UpdateChannel,
  type UpdaterController,
  type UpdaterPlatform,
} from "./types";
import "./updater.css";

interface UpdateSectionCardProps {
  updater: UpdaterController;
  /** 由外层页面统一渲染 FloatingNotice 时设为 true，避免同一页面多条浮层重叠 */
  suppressNotice?: boolean;
}

const CHANNEL_OPTIONS: ReadonlyArray<{ id: UpdateChannel; label: string }> = [
  { id: "stable", label: "稳定版" },
  { id: "beta", label: "测试版" },
];

function formatReleaseTag(
  platform: UpdaterPlatform | undefined,
  channel: string | undefined
): string {
  if (platform === "other") {
    return (channel || "").toLowerCase() === "beta" ? "网页端 · 测试" : "网页端";
  }
  const normalized = (channel || "stable").toLowerCase();
  if (normalized === "beta") return "测试版";
  if (normalized === "stable") return "稳定版";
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
  const { runtimeStatus, lastCheck, checking, switchingChannel } = updater;
  const isWeb = runtimeStatus?.platform === "other";
  const activeChannel = normalizeUpdateChannel(runtimeStatus?.channel);

  if (switchingChannel) {
    return "正在切换更新通道并重新检查...";
  }
  if (checking) {
    return isWeb
      ? "正在核验网页端最新版本..."
      : "正在连接 CrabNebula Cloud 检查更新...";
  }
  if (lastCheck) {
    switch (lastCheck.status) {
      case "available": {
        const mode = resolveUpdateMode(lastCheck);
        const ver = lastCheck.latestVersion ? `v${lastCheck.latestVersion}` : "新版本";
        const betaTag = lastCheck.channel === "beta" ? "测试版 " : "";
        if (mode === "force") {
          return `发现必须升级的${betaTag}${ver}，请立即更新`;
        }
        if (mode === "optional") {
          return `有可选${betaTag}更新 ${ver}，按需升级，暂不更新不影响使用`;
        }
        return lastCheck.installStrategy === "webReload"
          ? `发现网页端新版本 ${ver}，刷新页面即可升级`
          : `发现${betaTag}新版本 ${ver}，可立即升级`;
      }
      case "up_to_date":
        if (isWeb) return "当前网页端已是最新版本";
        return activeChannel === "beta"
          ? "当前已是最新测试版（同时追踪更高稳定版）"
          : "当前已是最新版本";
      case "not_configured":
        return "尚未配置 CrabNebula Cloud 托管参数（当前为占位配置）";
      case "unsupported":
        return "请在 Windows、Android 或 iOS 客户端中使用更新功能";
    }
  }
  if (runtimeStatus && !runtimeStatus.configured) {
    return isWeb
      ? "纯浏览器预览环境不提供客户端更新能力"
      : "尚未配置 CrabNebula Cloud 托管参数（当前为占位配置）";
  }
  if (isWeb) {
    return "随时可核验网页端是否已发布新版本";
  }
  return activeChannel === "beta"
    ? "已开启测试版通道，将同时接收测试版与更高稳定版"
    : "启动时自动静默检查，也可随时手动核验最新版本";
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
    switchingChannel = false,
    feedback,
    checkUpdates,
    setChannel,
    openModal,
    relaunch,
    clearFeedback,
  } = updater;

  const versionText = runtimeStatus?.currentVersion
    ? `v${runtimeStatus.currentVersion}`
    : "--";
  const activeChannel = normalizeUpdateChannel(runtimeStatus?.channel);
  const releaseTag = formatReleaseTag(
    runtimeStatus?.platform,
    runtimeStatus?.channel
  );
  const hasUpdate = Boolean(lastCheck?.hasUpdate && lastCheck.latestVersion);
  const updateMode = hasUpdate ? resolveUpdateMode(lastCheck) : "recommended";
  const isForce = hasUpdate && updateMode === "force";
  const isOptional = hasUpdate && updateMode === "optional";
  const isReadyToRestart =
    progress?.stage === "ready" && lastCheck?.installStrategy !== "webReload";
  const isDownloading =
    progress?.stage === "downloading" || progress?.stage === "installing";
  const isNativeClient =
    runtimeStatus != null &&
    runtimeStatus.platform !== "other" &&
    (runtimeStatus.supportedChannels?.includes("beta") ?? true);
  const showChannelSwitch = isNativeClient && typeof setChannel === "function";
  const isBusy = checking || updating || switchingChannel || isDownloading;

  const actionLabel =
    lastCheck?.installStrategy === "webReload"
      ? `刷新升级 v${lastCheck?.latestVersion}`
      : isForce
        ? `立即更新 v${lastCheck?.latestVersion}`
        : isOptional
          ? `查看可选更新 v${lastCheck?.latestVersion}`
          : `查看新版本 v${lastCheck?.latestVersion}`;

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
            <span
              className={`updater-badge${activeChannel === "beta" ? " updater-badge--solid" : ""}`}
              data-testid="updater-channel-badge"
            >
              {releaseTag}
            </span>
            {isOptional && (
              <span className="updater-badge" data-testid="updater-optional-badge">
                可选更新
              </span>
            )}
            {isForce && (
              <span
                className="updater-badge updater-badge--critical"
                data-testid="updater-force-badge"
              >
                必须更新
              </span>
            )}
          </div>
          <p className="updater-card__desc">{buildStatusSummary(updater)}</p>
        </div>

        <div className="updater-card__actions">
          <button
            type="button"
            className="btn-secondary"
            data-testid="updater-check-button"
            disabled={isBusy}
            onClick={() => void checkUpdates({ silent: false })}
          >
            <RefreshCw
              size={15}
              strokeWidth={1.9}
              className={checking || switchingChannel ? "updater-spin" : undefined}
              aria-hidden="true"
            />
            <span>{checking || switchingChannel ? "检查中..." : "检查更新"}</span>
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
              className={isOptional ? "btn-secondary" : "btn-primary"}
              data-testid="updater-open-modal-button"
              onClick={openModal}
            >
              {lastCheck?.installStrategy === "externalBrowser" ||
              lastCheck?.installStrategy === "iosSideload" ? (
                <ExternalLink size={15} strokeWidth={1.9} aria-hidden="true" />
              ) : lastCheck?.installStrategy === "webReload" ? (
                <RotateCcw size={15} strokeWidth={1.9} aria-hidden="true" />
              ) : (
                <Download size={15} strokeWidth={1.9} aria-hidden="true" />
              )}
              <span>{actionLabel}</span>
            </button>
          ) : null}
        </div>
      </div>

      {showChannelSwitch && (
        <div className="updater-channel" data-testid="updater-channel-switch">
          <div className="updater-channel__text">
            <span className="updater-channel__label">更新通道</span>
            <span className="updater-channel__hint">
              {activeChannel === "beta"
                ? "优先接收测试版，有更高稳定版时自动回归"
                : "仅接收正式发布的稳定版本"}
            </span>
          </div>
          <div
            className="updater-channel__segmented"
            role="radiogroup"
            aria-label="选择应用更新通道"
          >
            {CHANNEL_OPTIONS.map((option) => {
              const active = activeChannel === option.id;
              return (
                <button
                  key={option.id}
                  type="button"
                  role="radio"
                  aria-checked={active}
                  disabled={isBusy}
                  data-testid={`updater-channel-${option.id}`}
                  className={`updater-channel__item${active ? " is-active" : ""}`}
                  onClick={() => {
                    if (!active) {
                      void setChannel(option.id);
                    }
                  }}
                >
                  {option.label}
                </button>
              );
            })}
          </div>
        </div>
      )}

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
