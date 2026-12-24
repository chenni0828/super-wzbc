import { Loader2 } from "lucide-react";
import "./InlineSyncProgress.css";

interface InlineSyncProgressProps {
  message: string;
  /** 0..100；为空时渲染平滑不确定进度条 */
  percent?: number | null;
  /** 右侧精简计数胶囊，如 "3/6" 或 "5/12 门" */
  counterLabel?: string | null;
  testId?: string;
}

export function InlineSyncProgress({
  message,
  percent,
  counterLabel,
  testId,
}: InlineSyncProgressProps) {
  const hasDeterminate = typeof percent === "number" && Number.isFinite(percent);
  const clamped = hasDeterminate
    ? Math.max(0, Math.min(100, Math.round(percent)))
    : null;

  return (
    <div
      className="inline-sync-progress"
      role="status"
      aria-live="polite"
      data-testid={testId}
    >
      <div className="inline-sync-progress__head">
        <span className="inline-sync-progress__lead">
          <Loader2
            size={14}
            strokeWidth={2}
            className="inline-sync-progress__spin"
            aria-hidden="true"
          />
          <span className="inline-sync-progress__message">{message}</span>
        </span>

        {(counterLabel || clamped !== null) && (
          <span className="inline-sync-progress__meta tabular">
            {counterLabel && (
              <span className="inline-sync-progress__counter">{counterLabel}</span>
            )}
            {clamped !== null && (
              <span className="inline-sync-progress__percent">{clamped}%</span>
            )}
          </span>
        )}
      </div>

      <div
        className="inline-sync-progress__track"
        role="progressbar"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={clamped ?? undefined}
      >
        <div
          className={`inline-sync-progress__fill${clamped === null ? " is-indeterminate" : ""}`}
          style={
            clamped !== null
              ? { transform: `scaleX(${clamped / 100})` }
              : undefined
          }
        />
      </div>
    </div>
  );
}
