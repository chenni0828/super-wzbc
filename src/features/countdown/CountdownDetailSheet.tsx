import { useEffect, useState } from "react";
import { Pencil, Pin, PinOff, Trash2, X } from "lucide-react";
import { useViewportMode } from "../../platform/viewport";
import { ModalSheet } from "../../shared/ModalSheet";
import {
  formatFullDateWithWeekday,
  resolveCountdownMetrics,
} from "./dateUtils";
import {
  COUNTDOWN_CATEGORY_LABELS,
  COUNTDOWN_REPEAT_OPTIONS,
  type CountdownItem,
} from "./types";

interface CountdownDetailSheetProps {
  item: CountdownItem | null;
  nowMs: number;
  busy: boolean;
  onClose: () => void;
  onEdit: (item: CountdownItem) => void;
  onTogglePin: (item: CountdownItem) => void;
  onDelete: (item: CountdownItem) => void;
}

export function CountdownDetailSheet({
  item,
  nowMs,
  busy,
  onClose,
  onEdit,
  onTogglePin,
  onDelete,
}: CountdownDetailSheetProps) {
  const viewport = useViewportMode();
  const [confirmDelete, setConfirmDelete] = useState(false);

  useEffect(() => {
    setConfirmDelete(false);
  }, [item?.id]);

  const metrics = item ? resolveCountdownMetrics(item, nowMs) : null;
  const repeatLabel = item
    ? COUNTDOWN_REPEAT_OPTIONS.find((opt) => opt.value === item.repeatRule)?.label ??
      "不重复"
    : "";

  return (
    <ModalSheet
      open={Boolean(item)}
      onClose={() => {
        if (!busy) onClose();
      }}
      disableDismiss={busy}
      labelledBy="countdown-detail-sheet-title"
      panelTestId="countdown-detail-sheet"
      variant={viewport === "mobile" ? "sheet" : "dialog"}
    >
      {item && metrics && (
        <>
          <div className="shared-modal__head">
            <div className="shared-modal__head-text">
              <h2 id="countdown-detail-sheet-title" className="shared-modal__title">
                {item.title}
              </h2>
              <p className="shared-modal__subtitle">
                {COUNTDOWN_CATEGORY_LABELS[item.category]}
                {item.isPinned ? " · 已置顶" : ""}
                {metrics.occurrenceLabel ? ` · ${metrics.occurrenceLabel}` : ""}
              </p>
            </div>
            <button
              type="button"
              className="shared-modal__close"
              onClick={onClose}
              disabled={busy}
              aria-label="关闭"
            >
              <X size={18} strokeWidth={2} aria-hidden="true" />
            </button>
          </div>

          <div className="shared-modal__scroll countdown-sheet__body">
            <div className="countdown-sheet__hero">
              <span className="countdown-sheet__lead">{metrics.leadPhrase}</span>
              <div className="countdown-sheet__figure tabular">
                {metrics.phase === "today" ? (
                  <span className="countdown-sheet__today-pill">今天</span>
                ) : (
                  <>
                    <span className="countdown-sheet__days">{metrics.displayDays}</span>
                    <span className="countdown-sheet__unit">天</span>
                  </>
                )}
              </div>
              <p className="countdown-sheet__date tabular">
                {formatFullDateWithWeekday(metrics.effectiveDate)}
                {metrics.humanBreakdown ? ` · ${metrics.humanBreakdown}` : ""}
              </p>

              {metrics.progress && (
                <div className="countdown-progress countdown-progress--sheet">
                  <div className="countdown-progress__track" aria-hidden="true">
                    <div
                      className="countdown-progress__fill"
                      style={{
                        transform: `scaleX(${metrics.progress.percent / 100})`,
                      }}
                    />
                  </div>
                  <div className="countdown-progress__meta tabular">
                    <span>
                      {item.startDate} → {metrics.effectiveDate}
                    </span>
                    <span>
                      已过 {metrics.progress.percent}%（{metrics.progress.elapsedDays}/
                      {metrics.progress.totalDays} 天）
                    </span>
                  </div>
                </div>
              )}
            </div>

            <dl className="countdown-detail-list">
              <div className="countdown-detail-list__row">
                <dt>目标日期</dt>
                <dd className="tabular">
                  {formatFullDateWithWeekday(metrics.effectiveDate)}
                </dd>
              </div>
              {item.repeatRule !== "none" && item.targetDate !== metrics.effectiveDate && (
                <div className="countdown-detail-list__row">
                  <dt>初始日期</dt>
                  <dd className="tabular">{item.targetDate}</dd>
                </div>
              )}
              <div className="countdown-detail-list__row">
                <dt>重复周期</dt>
                <dd>{repeatLabel}</dd>
              </div>
              <div className="countdown-detail-list__row">
                <dt>计数方式</dt>
                <dd>{item.includeStartDay ? "包含起始日（+1 天）" : "标准日历差值"}</dd>
              </div>
              {item.note && (
                <div className="countdown-detail-list__row">
                  <dt>备注</dt>
                  <dd>{item.note}</dd>
                </div>
              )}
            </dl>
          </div>

          {confirmDelete ? (
            <div className="countdown-delete-confirm" role="alert">
              <span className="countdown-delete-confirm__text">
                确定删除「{item.title}」？此操作不可撤销。
              </span>
              <div className="countdown-delete-confirm__actions">
                <button
                  type="button"
                  className="btn-secondary"
                  disabled={busy}
                  onClick={() => setConfirmDelete(false)}
                >
                  取消
                </button>
                <button
                  type="button"
                  className="countdown-danger-btn"
                  disabled={busy}
                  onClick={() => onDelete(item)}
                  data-testid="countdown-confirm-delete-btn"
                >
                  {busy ? "删除中..." : "确认删除"}
                </button>
              </div>
            </div>
          ) : (
            <div className="countdown-sheet__actions">
              <button
                type="button"
                className="btn-secondary countdown-sheet__action-btn"
                disabled={busy}
                onClick={() => onTogglePin(item)}
                data-testid="countdown-sheet-pin-btn"
              >
                {item.isPinned ? (
                  <>
                    <PinOff size={15} strokeWidth={1.9} aria-hidden="true" />
                    <span>取消置顶</span>
                  </>
                ) : (
                  <>
                    <Pin size={15} strokeWidth={1.9} aria-hidden="true" />
                    <span>置顶</span>
                  </>
                )}
              </button>

              <button
                type="button"
                className="btn-secondary countdown-sheet__action-btn"
                disabled={busy}
                onClick={() => onEdit(item)}
                data-testid="countdown-sheet-edit-btn"
              >
                <Pencil size={15} strokeWidth={1.9} aria-hidden="true" />
                <span>编辑</span>
              </button>

              <button
                type="button"
                className="countdown-danger-btn countdown-sheet__action-btn"
                disabled={busy}
                onClick={() => setConfirmDelete(true)}
                data-testid="countdown-sheet-delete-btn"
              >
                <Trash2 size={15} strokeWidth={1.9} aria-hidden="true" />
                <span>删除</span>
              </button>
            </div>
          )}
        </>
      )}
    </ModalSheet>
  );
}
