import { useEffect, useState } from "react";
import {
  AlertCircle,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Circle,
  Loader2,
  MinusCircle,
  RefreshCw,
  X,
} from "lucide-react";
import type { ViewportMode } from "../../platform/viewport";
import type {
  AccountSyncController,
  SyncOverallStatus,
  SyncStepProgress,
  SyncStepStatus,
} from "./types";
import "./SyncProgressToast.css";

interface SyncProgressToastProps {
  viewport: ViewportMode;
  controller: AccountSyncController;
}

/** 重开的提示在全部步骤成功后沿用与 useAccountSync 一致的自动消失时机 */
const REOPEN_AUTO_DISMISS_DELAY_MS = 8000;

function renderOverallIcon(status: SyncOverallStatus) {
  switch (status) {
    case "running":
      return (
        <Loader2
          size={16}
          strokeWidth={2}
          className="sync-toast__spin"
          aria-hidden="true"
        />
      );
    case "completed":
      return <CheckCircle2 size={16} strokeWidth={2} aria-hidden="true" />;
    case "partial":
    case "failed":
      return <AlertCircle size={16} strokeWidth={2} aria-hidden="true" />;
  }
}

function renderStepIcon(status: SyncStepStatus) {
  switch (status) {
    case "running":
      return (
        <Loader2
          size={14}
          strokeWidth={2}
          className="sync-toast__spin"
          aria-hidden="true"
        />
      );
    case "succeeded":
      return <CheckCircle2 size={14} strokeWidth={2} aria-hidden="true" />;
    case "failed":
      return <AlertCircle size={14} strokeWidth={2} aria-hidden="true" />;
    case "skipped":
      return <MinusCircle size={14} strokeWidth={1.8} aria-hidden="true" />;
    case "pending":
    default:
      return <Circle size={13} strokeWidth={1.8} aria-hidden="true" />;
  }
}

function formatStepCounter(step: SyncStepProgress): string | null {
  if (step.current != null && step.total != null && step.total > 0) {
    return `${step.current}/${step.total}`;
  }
  if (step.status === "running" && step.current != null && step.current > 0) {
    return `第 ${step.current} 页`;
  }
  return null;
}

export function SyncProgressToast({
  viewport,
  controller,
}: SyncProgressToastProps) {
  const {
    progress,
    visible,
    minimized,
    syncing,
    retryFailed,
    toggleMinimized,
    dismiss,
  } = controller;

  // 控制器对同一轮同步保持隐藏（dismiss 会标记本轮不再弹出），
  // 因此「重开入口」与重开后的展开态由本组件维护。
  const [reopened, setReopened] = useState(false);

  useEffect(() => {
    if (visible) {
      setReopened(false);
    }
  }, [visible]);

  useEffect(() => {
    if (!reopened || visible || !progress) return;
    // 失败态不自动收起：仅全部步骤成功完成时自动消失
    const allCleanSucceeded =
      progress.status === "completed" &&
      progress.steps.every((step) => step.status === "succeeded");
    if (!allCleanSucceeded) return;
    const timer = window.setTimeout(() => {
      setReopened(false);
    }, REOPEN_AUTO_DISMISS_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [reopened, visible, progress]);

  if (!progress) {
    return null;
  }

  const failedCount = progress.steps.filter(
    (step) => step.status === "failed"
  ).length;
  const percent = Math.max(0, Math.min(100, Math.round(progress.percent)));
  const isSyncRunning = progress.status === "running" || syncing;

  // 同步进行中被隐藏：保留角落小入口，点击展开完整提示；
  // 同步结束后入口随提示一起消失（失败态不自动收起）。
  if (!visible && !reopened) {
    if (!isSyncRunning) {
      return null;
    }
    return (
      <button
        type="button"
        className={`sync-toast-pill sync-toast-pill--${viewport}`}
        onClick={() => setReopened(true)}
        aria-label={`展开同步进度提示（同步中 ${percent}%）`}
        data-testid="sync-progress-reopen"
      >
        <Loader2
          size={14}
          strokeWidth={2}
          className="sync-toast__spin"
          aria-hidden="true"
        />
        <span className="tabular">同步中 {percent}%</span>
      </button>
    );
  }

  const handleHide = () => {
    setReopened(false);
    dismiss();
  };

  return (
    <aside
      className={`sync-toast sync-toast--${viewport} sync-toast--${progress.status} ${minimized ? "is-minimized" : ""}`}
      role="status"
      aria-live="polite"
      aria-label={`${progress.providerName}数据同步进度`}
      data-testid="sync-progress-toast"
      data-status={progress.status}
    >
      <div className="sync-toast__head">
        <div className="sync-toast__title-wrap">
          <span className="sync-toast__icon">
            {renderOverallIcon(progress.status)}
          </span>
          <div className="sync-toast__heading">
            <span className="sync-toast__title">
              {progress.providerName}数据同步
            </span>
            {minimized && (
              <span
                className="sync-toast__compact-summary"
                data-testid="sync-progress-summary"
              >
                {progress.summary}
              </span>
            )}
          </div>
        </div>

        <div className="sync-toast__head-right">
          <span
            className="sync-toast__percent tabular"
            data-testid="sync-progress-percent"
          >
            {percent}%
          </span>
          <button
            type="button"
            className="sync-toast__icon-btn"
            onClick={toggleMinimized}
            aria-label={minimized ? "展开同步详情" : "收起同步详情"}
            data-testid="sync-progress-toggle"
          >
            {minimized ? (
              <ChevronUp size={15} strokeWidth={1.9} />
            ) : (
              <ChevronDown size={15} strokeWidth={1.9} />
            )}
          </button>
          <button
            type="button"
            className="sync-toast__icon-btn"
            onClick={handleHide}
            aria-label={
              isSyncRunning ? "隐藏提示（同步继续）" : "关闭同步进度提示"
            }
            data-testid="sync-progress-close"
          >
            <X size={15} strokeWidth={1.9} aria-hidden="true" />
          </button>
        </div>
      </div>

      <div
        className="sync-toast__bar-track"
        role="progressbar"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={percent}
      >
        <div
          className="sync-toast__bar-fill"
          style={{ transform: `scaleX(${percent / 100})` }}
        />
      </div>

      {!minimized && (
        <>
          <p
            className="sync-toast__summary"
            data-testid="sync-progress-summary"
          >
            {progress.summary}
          </p>

          <ul className="sync-toast__steps" aria-label="同步步骤详情">
            {progress.steps.map((step) => {
              const counter = formatStepCounter(step);
              return (
                <li
                  key={step.id}
                  className={`sync-toast__step sync-toast__step--${step.status}`}
                  data-testid={`sync-step-${step.id}`}
                  data-status={step.status}
                >
                  <div className="sync-toast__step-main">
                    <span className="sync-toast__step-icon">
                      {renderStepIcon(step.status)}
                    </span>
                    <span className="sync-toast__step-label">{step.label}</span>
                    {counter && (
                      <span className="sync-toast__step-counter tabular">
                        {counter}
                      </span>
                    )}
                  </div>
                  <span className="sync-toast__step-detail" title={step.detail}>
                    {step.detail}
                  </span>
                </li>
              );
            })}
          </ul>

          {!syncing && failedCount > 0 && (
            <div className="sync-toast__actions">
              <button
                type="button"
                className="btn-secondary sync-toast__action-btn"
                onClick={() => void retryFailed()}
                data-testid="sync-progress-retry"
              >
                <RefreshCw size={13} strokeWidth={1.9} aria-hidden="true" />
                <span>重试失败项（{failedCount}）</span>
              </button>
            </div>
          )}
        </>
      )}
    </aside>
  );
}
