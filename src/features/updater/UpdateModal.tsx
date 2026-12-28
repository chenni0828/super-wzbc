import { useMemo } from "react";
import {
  ArrowRight,
  Download,
  ExternalLink,
  RotateCcw,
  ShieldCheck,
  X,
} from "lucide-react";
import { ModalSheet } from "../../shared/ModalSheet";
import { formatBytes } from "./UpdateSectionCard";
import { parseReleaseNotes } from "./notesParser";
import type { UpdateCheckResult, UpdateProgressPayload } from "./types";
import "./updater.css";

interface UpdateModalProps {
  open: boolean;
  updateInfo: UpdateCheckResult | null;
  progress: UpdateProgressPayload | null;
  updating: boolean;
  onStartUpdate: () => void;
  onRelaunch: () => void;
  onIgnoreVersion: () => void;
  onClose: () => void;
}

function formatPubDate(raw: string | null): string | null {
  if (!raw) return null;
  const parsed = new Date(raw);
  if (Number.isNaN(parsed.getTime())) {
    return raw;
  }
  const yyyy = parsed.getFullYear();
  const mm = String(parsed.getMonth() + 1).padStart(2, "0");
  const dd = String(parsed.getDate()).padStart(2, "0");
  return `${yyyy}-${mm}-${dd}`;
}

export function UpdateModal({
  open,
  updateInfo,
  progress,
  updating,
  onStartUpdate,
  onRelaunch,
  onIgnoreVersion,
  onClose,
}: UpdateModalProps) {
  const noteBlocks = useMemo(
    () => parseReleaseNotes(updateInfo?.notes ?? null),
    [updateInfo?.notes]
  );

  if (!open || !updateInfo || !updateInfo.hasUpdate || !updateInfo.latestVersion) {
    return null;
  }

  const isAndroidInApp = updateInfo.installStrategy === "androidApkInstaller";
  const isAndroidBrowser = updateInfo.installStrategy === "externalBrowser";
  const isIosSideload = updateInfo.installStrategy === "iosSideload";
  const showMobileHint = isAndroidInApp || isAndroidBrowser || isIosSideload;
  const isDownloading = progress?.stage === "downloading";
  const isInstalling = progress?.stage === "installing";
  const isInProgress = updating || isDownloading || isInstalling;
  // 下载阶段允许关闭弹窗（下载在后台继续，进度由「应用版本与更新」卡片展示）；
  // 仅安装阶段保持锁定（时间很短）。ESC、遮罩点击与关闭按钮在下载阶段同样只关闭弹窗。
  const isDismissLocked = isInstalling;
  const canBackgroundDownload = isDownloading;
  const isReadyToRestart = progress?.stage === "ready";
  const needsInstallPermission = progress?.stage === "permission_required";
  const installerOpened = progress?.stage === "opened_installer";
  const pubDateLabel = formatPubDate(updateInfo.pubDate);
  const clampedPercent =
    progress?.stage === "ready" && progress.percent == null
      ? 100
      : progress?.percent != null
        ? Math.max(0, Math.min(100, progress.percent))
        : null;

  return (
    <ModalSheet
      open={true}
      onClose={onClose}
      disableDismiss={isDismissLocked}
      labelledBy="updater-modal-title"
      panelTestId="updater-modal"
      zIndex="top"
      variant="dialog"
    >
        <div className="shared-modal__head">
          <div className="shared-modal__head-text">
            <h2 id="updater-modal-title" className="shared-modal__title">
              发现新版本
            </h2>
            <p className="shared-modal__subtitle">
              通过 CrabNebula Cloud 分发通道检测到可用更新
            </p>
          </div>
          <button
            type="button"
            className={`shared-modal__close${canBackgroundDownload ? " updater-modal__close--background" : ""}`}
            onClick={onClose}
            disabled={isDismissLocked}
            aria-label={
              canBackgroundDownload ? "后台下载并关闭弹窗" : "关闭更新弹窗"
            }
          >
            {canBackgroundDownload && (
              <span className="updater-modal__close-label">后台下载</span>
            )}
            <X size={18} strokeWidth={1.9} aria-hidden="true" />
          </button>
        </div>

        <div className="shared-modal__scroll">
          <div className="updater-modal__version-bar">
            <span className="updater-badge tabular">
              v{updateInfo.currentVersion || "--"}
            </span>
            <ArrowRight size={14} strokeWidth={2} aria-hidden="true" />
            <span className="updater-badge updater-badge--solid tabular">
              v{updateInfo.latestVersion}
            </span>
            {pubDateLabel && (
              <span className="updater-modal__meta tabular">
                发布于 {pubDateLabel}
              </span>
            )}
            {updateInfo.fileSize != null && updateInfo.fileSize > 0 && (
              <span className="updater-modal__meta tabular">
                {formatBytes(updateInfo.fileSize)}
              </span>
            )}
          </div>

          <div className="updater-modal__notes-box">
            <div className="updater-modal__notes-label">更新说明</div>
            <div
              className="updater-modal__notes-body"
              data-testid="updater-modal-notes"
            >
              {noteBlocks.length === 0 ? (
                <p className="updater-notes__para">本次发布未附带额外更新日志。</p>
              ) : (
                noteBlocks.map((block, index) => {
                  switch (block.kind) {
                    case "heading":
                      return (
                        <h3 key={index} className="updater-notes__heading">
                          {block.text}
                        </h3>
                      );
                    case "list":
                      return (
                        <ul key={index} className="updater-notes__list">
                          {block.items.map((item, itemIdx) => (
                            <li key={itemIdx} className="updater-notes__item">
                              <span>{item.text}</span>
                              {item.sha && (
                                <code className="updater-notes__sha tabular">
                                  {item.sha}
                                </code>
                              )}
                            </li>
                          ))}
                        </ul>
                      );
                    case "changelog":
                      return (
                        <div key={index} className="updater-notes__changelog">
                          <span className="updater-notes__changelog-label">
                            {block.label}:{" "}
                          </span>
                          <span className="updater-notes__changelog-url">
                            {block.value}
                          </span>
                        </div>
                      );
                    case "paragraph":
                      return (
                        <p key={index} className="updater-notes__para">
                          {block.text}
                        </p>
                      );
                  }
                })
              )}
            </div>
          </div>

          {showMobileHint && (
            <div className="updater-modal__hint" data-testid="updater-android-hint">
              <div className="updater-modal__hint-row">
                <ShieldCheck size={15} strokeWidth={1.9} aria-hidden="true" />
                <span>
                  {isAndroidInApp
                    ? "应用内直接下载新版 APK 并自动校验 SHA-256，校验通过后调起系统安装器完成覆盖升级。"
                    : isIosSideload
                      ? "将打开新版无签名 IPA 下载地址，请使用 SideStore / AltStore / Sideloadly 以同一 Apple ID 覆盖签名升级（保留本地数据）。"
                      : "将调起系统浏览器下载新版安装包，下载完成后即可覆盖升级。"}
                </span>
              </div>
              {updateInfo.sha256 && (
                <div className="updater-modal__sha" data-testid="updater-android-sha256">
                  <span className="updater-modal__sha-label">SHA-256</span>
                  <code className="updater-modal__sha-value">{updateInfo.sha256}</code>
                </div>
              )}
            </div>
          )}

          {progress && (
            <div className="updater-progress" data-testid="updater-modal-progress">
              <div className="updater-progress__head">
                <span>{progress.message}</span>
                {clampedPercent != null && (
                  <span className="tabular">{Math.round(clampedPercent)}%</span>
                )}
              </div>
              {(progress.stage === "downloading" ||
                progress.stage === "installing" ||
                progress.stage === "ready") && (
                <div
                  className="updater-progress__track"
                  role="progressbar"
                  aria-valuenow={clampedPercent ?? undefined}
                  aria-valuemin={0}
                  aria-valuemax={100}
                >
                  <div
                    className={`updater-progress__fill${clampedPercent == null ? " updater-progress__fill--indeterminate" : ""}`}
                    style={
                      clampedPercent != null
                        ? { transform: `scaleX(${clampedPercent / 100})` }
                        : undefined
                    }
                  />
                </div>
              )}
            </div>
          )}
        </div>

        <div className="updater-modal__actions">
          <div className="updater-modal__actions-left">
            <button
              type="button"
              className="btn-ghost"
              data-testid="updater-ignore-button"
              disabled={isInProgress}
              onClick={onIgnoreVersion}
            >
              忽略此版本
            </button>
            <button
              type="button"
              className="btn-ghost"
              disabled={isDismissLocked}
              onClick={onClose}
            >
              {canBackgroundDownload ? "后台下载" : "稍后提醒"}
            </button>
          </div>

          {isReadyToRestart ? (
            <button
              type="button"
              className="btn-primary"
              data-testid="updater-modal-relaunch"
              onClick={onRelaunch}
            >
              <RotateCcw size={15} strokeWidth={1.9} aria-hidden="true" />
              <span>立即重启应用</span>
            </button>
          ) : (
            <button
              type="button"
              className="btn-primary"
              data-testid="updater-primary-action"
              disabled={isInProgress}
              onClick={onStartUpdate}
            >
              {isAndroidBrowser ? (
                <>
                  <ExternalLink size={15} strokeWidth={1.9} aria-hidden="true" />
                  <span>{updating ? "正在打开浏览器..." : "前往浏览器下载 APK"}</span>
                </>
              ) : isIosSideload ? (
                <>
                  <ExternalLink size={15} strokeWidth={1.9} aria-hidden="true" />
                  <span>{updating ? "正在打开浏览器..." : "下载新版 IPA"}</span>
                </>
              ) : isAndroidInApp ? (
                <>
                  <Download size={15} strokeWidth={1.9} aria-hidden="true" />
                  <span>
                    {isInProgress
                      ? "下载安装中..."
                      : needsInstallPermission
                        ? "授权后继续安装"
                        : installerOpened
                          ? "重新调起安装器"
                          : progress?.stage === "error"
                            ? "重试下载安装"
                            : "下载并安装 APK"}
                  </span>
                </>
              ) : (
                <>
                  <Download size={15} strokeWidth={1.9} aria-hidden="true" />
                  <span>
                    {isInProgress
                      ? "更新中..."
                      : progress?.stage === "error"
                        ? "重试更新"
                        : "立即更新"}
                  </span>
                </>
              )}
            </button>
          )}
        </div>
    </ModalSheet>
  );
}
