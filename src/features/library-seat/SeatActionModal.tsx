import { AlertTriangle, X } from "lucide-react";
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
  const isReserve = action?.kind === "reserve";
  const title = isReserve ? "确认预约固定专有座位" : "确认取消当前固定座位";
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
      variant="dialog"
      labelledBy="seat-action-modal-title"
      panelTestId="seat-action-modal"
    >
      <div className="shared-modal-header">
        <h3 id="seat-action-modal-title" className="shared-modal-title">
          {title}
        </h3>
        <button
          type="button"
          className="shared-modal-close"
          onClick={onClose}
          disabled={submitting}
          aria-label="关闭弹窗"
        >
          <X size={18} strokeWidth={1.9} aria-hidden="true" />
        </button>
      </div>

      <div className="shared-modal-body seat-modal-body">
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
                <strong>每日仅限成功预约 1 次</strong>
                ，本次请求为单次提交（不自动重试、不自动换座）。
              </span>
            </li>
            <li>
              <AlertTriangle size={14} strokeWidth={2} aria-hidden="true" />
              <span>
                预约成功即锁定 <strong>30 天使用周期（节假日也计算考勤）</strong>，每日 07:00~21:00 需前往
                {checkInSpot ? (
                  <>
                    「<strong>{checkInSpot}</strong>」
                  </>
                ) : (
                  "对应区域"
                )}
                现场扫码签到 1 次（暂不用签退；出勤满 22 天自动续期，累计缺勤 9 天取消资格）。
              </span>
            </li>
            {blockedByWindow && (
              <li>
                <AlertTriangle size={14} strokeWidth={2} aria-hidden="true" />
                <span>
                  <strong>当前不在 07:00 ~ 21:00 开放时段内</strong>，已锁定提交按钮以避免无效请求或误耗当日额度。
                </span>
              </li>
            )}
          </ul>
        ) : (
          <ul className="seat-modal-rules">
            <li>
              <AlertTriangle size={14} strokeWidth={2} aria-hidden="true" />
              <span>
                <strong>当天主动取消的座位，当天无法再次预约该座位。</strong>
              </span>
            </li>
            <li>
              <AlertTriangle size={14} strokeWidth={2} aria-hidden="true" />
              <span>
                固定专座资源紧张（常年接近满员），释放后可能立即被其他同学预约，取消后请尽早带走个人资料。
              </span>
            </li>
            {blockedByWindow && (
              <li>
                <AlertTriangle size={14} strokeWidth={2} aria-hidden="true" />
                <span>
                  <strong>当前不在 07:00 ~ 21:00 开放时段内</strong>，已锁定提交按钮；如需核实可前往右上角官方预约页。
                </span>
              </li>
            )}
          </ul>
        )}
      </div>

      <div className="shared-modal-footer">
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
                ? "确认提交预约"
                : "确认取消座位"}
        </button>
      </div>
    </ModalSheet>
  );
}
