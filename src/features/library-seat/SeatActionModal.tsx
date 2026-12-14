import { AlertTriangle, X } from "lucide-react";
import { useViewportMode } from "../../platform/viewport";
import { ModalSheet } from "../../shared/ModalSheet";
import { resolveCheckInLocation } from "./seatViewUtils";
import type { SeatItem } from "./types";

export type PendingSeatModalAction =
  | {
      kind: "reserve";
      seat: SeatItem;
    }
  | {
      kind: "cancel";
      seatId: string;
      seatLabel: string;
      zone: string | null;
    };

interface SeatActionModalProps {
  action: PendingSeatModalAction | null;
  submitting: boolean;
  isWindowOpen: boolean;
  onConfirm: () => void;
  onClose: () => void;
}

export function SeatActionModal({
  action,
  submitting,
  isWindowOpen,
  onConfirm,
  onClose,
}: SeatActionModalProps) {
  const viewport = useViewportMode();
  const isReserve = action?.kind === "reserve";
  const title = isReserve ? "确认预约固定座位" : "确认取消当前座位";
  const checkInSpot =
    action == null
      ? null
      : action.kind === "reserve"
        ? resolveCheckInLocation(action.seat.zone, action.seat.building)
        : resolveCheckInLocation(action.zone);
  const blockedByWindow = !isWindowOpen;

  const targetText =
    action == null
      ? ""
      : action.kind === "reserve"
        ? `${action.seat.zone} · ${action.seat.subarea} · ${action.seat.desk} 桌 ${action.seat.seatNumber} 号`
        : action.seatLabel;

  return (
    <ModalSheet
      open={action !== null}
      onClose={onClose}
      disableDismiss={submitting}
      variant={viewport === "mobile" ? "sheet" : "dialog"}
      labelledBy="seat-action-modal-title"
      panelTestId="seat-action-modal"
    >
      <div className="shared-modal__head">
        <div className="shared-modal__head-text">
          <h3 id="seat-action-modal-title" className="shared-modal__title">
            {title}
          </h3>
        </div>
        <button
          type="button"
          className="shared-modal__close"
          onClick={onClose}
          disabled={submitting}
          aria-label="关闭弹窗"
        >
          <X size={18} strokeWidth={1.9} aria-hidden="true" />
        </button>
      </div>

      <div className="shared-modal__scroll seat-modal-body">
        <div className="seat-modal-target">
          <span className="seat-modal-target__label">
            {isReserve ? "目标座位" : "即将放弃的座位"}
          </span>
          <strong className="seat-modal-target__value tabular">
            {targetText}
          </strong>
        </div>

        {isReserve ? (
          <ul className="seat-modal-rules">
            <li>
              <AlertTriangle size={14} strokeWidth={2} aria-hidden="true" />
              <span>
                <strong>每日仅限成功预约 1 次</strong>（失败不算），本次单次提交不自动重试。
              </span>
            </li>
            <li>
              <AlertTriangle size={14} strokeWidth={2} aria-hidden="true" />
              <span>
                预约即锁定 <strong>30 天使用周期</strong>（节假日计考勤），每日 07:00~21:00 须前往
                {checkInSpot ? `「${checkInSpot}」` : "对应区域"}
                现场扫码签到 1 次（满 22 天续期，累计缺勤 9 天取消资格）。
              </span>
            </li>
            {blockedByWindow && (
              <li className="is-critical">
                <AlertTriangle size={14} strokeWidth={2} aria-hidden="true" />
                <span>
                  当前不在 <strong>07:00 ~ 21:00</strong> 开放时段内，已锁定提交按钮。
                </span>
              </li>
            )}
          </ul>
        ) : (
          <ul className="seat-modal-rules">
            <li className="is-critical">
              <AlertTriangle size={14} strokeWidth={2} aria-hidden="true" />
              <span>
                <strong>当天主动取消的座位，当天无法再次预约该座位。</strong>
              </span>
            </li>
            <li>
              <AlertTriangle size={14} strokeWidth={2} aria-hidden="true" />
              <span>
                固定座位释放后可能立即被其他同学预约，取消后请尽早带走个人资料。
              </span>
            </li>
            {blockedByWindow && (
              <li className="is-critical">
                <AlertTriangle size={14} strokeWidth={2} aria-hidden="true" />
                <span>
                  当前不在 <strong>07:00 ~ 21:00</strong> 开放时段内，已锁定提交按钮。
                </span>
              </li>
            )}
          </ul>
        )}
      </div>

      <div className="shared-modal__actions seat-modal-actions">
        <button
          type="button"
          className="btn-secondary"
          disabled={submitting}
          onClick={onClose}
        >
          先不操作
        </button>
        <button
          type="button"
          className="btn-primary"
          disabled={submitting || blockedByWindow}
          onClick={onConfirm}
          data-testid="seat-action-modal-confirm"
        >
          {submitting
            ? "提交中…"
            : blockedByWindow
              ? "非开放时段不可提交"
              : isReserve
                ? "确认预约"
                : "确认取消"}
        </button>
      </div>
    </ModalSheet>
  );
}
