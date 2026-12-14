import { useEffect, useMemo, useState } from "react";
import { Clock, X } from "lucide-react";
import { useViewportMode } from "../../platform/viewport";
import { ModalSheet } from "../../shared/ModalSheet";
import { VALID_LIBRARY_ZONE_CATALOG } from "./api";
import {
  buildNextShanghaiLocalInput,
  localInputToShanghaiIso,
} from "./seatViewUtils";
import type {
  AutoAssistStartInput,
  ZoneSeatsSnapshot,
  ZoneSummary,
} from "./types";

interface SeatWatchModalProps {
  open: boolean;
  zones: ZoneSummary[];
  activeZone: ZoneSeatsSnapshot | null;
  defaultZone: string;
  isWindowOpen: boolean;
  submitting: boolean;
  onSubmit: (input: AutoAssistStartInput) => void;
  onClose: () => void;
}

export function SeatWatchModal({
  open,
  zones,
  activeZone,
  defaultZone,
  isWindowOpen,
  submitting,
  onSubmit,
  onClose,
}: SeatWatchModalProps) {
  const viewport = useViewportMode();
  const [watchAllZones, setWatchAllZones] = useState(false);
  const [targetZone, setTargetZone] = useState(defaultZone);
  const [selectedSubareas, setSelectedSubareas] = useState<string[]>([]);
  const [useSchedule, setUseSchedule] = useState(!isWindowOpen);
  const [scheduledLocal, setScheduledLocal] = useState(() =>
    buildNextShanghaiLocalInput(7, 0)
  );
  const [formError, setFormError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setWatchAllZones(false);
    setTargetZone(defaultZone || VALID_LIBRARY_ZONE_CATALOG[0].zone);
    setSelectedSubareas([]);
    setUseSchedule(!isWindowOpen);
    setScheduledLocal(buildNextShanghaiLocalInput(7, 0));
    setFormError(null);
  }, [open, defaultZone, isWindowOpen]);

  const zoneOptions: ZoneSummary[] = useMemo(() => {
    if (zones.length > 0) return zones;
    return VALID_LIBRARY_ZONE_CATALOG.map((item) => ({
      zone: item.zone,
      building: item.building,
      availableCount: null,
      totalCount: null,
      fetchedAt: null,
    }));
  }, [zones]);

  const knownSubareas = useMemo(() => {
    if (watchAllZones || !activeZone || activeZone.zone !== targetZone) {
      return [];
    }
    return activeZone.subareas;
  }, [watchAllZones, activeZone, targetZone]);

  const handleToggleSubarea = (subarea: string) => {
    setSelectedSubareas((prev) =>
      prev.includes(subarea)
        ? prev.filter((item) => item !== subarea)
        : [...prev, subarea]
    );
  };

  const handleConfirm = () => {
    setFormError(null);
    let scheduledAtIso: string | null = null;
    if (useSchedule) {
      scheduledAtIso = localInputToShanghaiIso(scheduledLocal);
      if (!scheduledAtIso) {
        setFormError("请选择有效的开始日期与时间");
        return;
      }
    } else if (!isWindowOpen) {
      setFormError("当前不在 07:00 ~ 21:00 开放时段，请开启定时开始");
      return;
    }

    onSubmit({
      watchAllZones,
      targetZone: watchAllZones ? "" : targetZone,
      preferredSubareas:
        !watchAllZones && knownSubareas.length > 1 ? selectedSubareas : [],
      scheduledAtIso,
    });
  };

  return (
    <ModalSheet
      open={open}
      onClose={onClose}
      disableDismiss={submitting}
      variant={viewport === "mobile" ? "sheet" : "dialog"}
      panelClassName="seat-watch-modal"
      labelledBy="seat-watch-modal-title"
      panelTestId="library-seat-watch-modal"
    >
      <div className="shared-modal__head">
        <div className="shared-modal__head-text">
          <h3 id="seat-watch-modal-title" className="shared-modal__title">
            空位提醒
          </h3>
          <p className="shared-modal__subtitle">
            查到空位立即提醒并交由你确认预约，不自动代订
          </p>
        </div>
        <button
          type="button"
          className="shared-modal__close"
          onClick={onClose}
          disabled={submitting}
          aria-label="关闭空位提醒设置"
        >
          <X size={18} strokeWidth={1.9} aria-hidden="true" />
        </button>
      </div>

      <div className="shared-modal__scroll seat-watch-modal__body">
        <div className="seat-watch-field">
          <span className="seat-watch-field__label">监控范围</span>
          <div
            className="seat-watch-scope-grid"
            role="radiogroup"
            aria-label="选择空位提醒监控范围"
            data-testid="watch-scope-group"
          >
            <button
              type="button"
              role="radio"
              aria-checked={watchAllZones}
              disabled={submitting}
              className={`seat-watch-scope-btn seat-watch-scope-btn--all${watchAllZones ? " is-active" : ""}`}
              onClick={() => {
                setWatchAllZones(true);
                setSelectedSubareas([]);
              }}
              data-testid="watch-scope-all"
            >
              <span className="seat-watch-scope-btn__name">全部 6 区</span>
              <span className="seat-watch-scope-btn__meta">
                任一楼层有空即提醒
              </span>
            </button>

            {zoneOptions.map((item) => {
              const isSelected = !watchAllZones && item.zone === targetZone;
              const metaText =
                item.availableCount != null
                  ? item.availableCount > 0
                    ? `余 ${item.availableCount}`
                    : "已满"
                  : null;
              return (
                <button
                  key={item.zone}
                  type="button"
                  role="radio"
                  aria-checked={isSelected}
                  disabled={submitting}
                  className={`seat-watch-scope-btn${isSelected ? " is-active" : ""}`}
                  onClick={() => {
                    setWatchAllZones(false);
                    setTargetZone(item.zone);
                    setSelectedSubareas([]);
                  }}
                  data-testid={`watch-scope-zone-${item.zone}`}
                >
                  <span className="seat-watch-scope-btn__name">{item.zone}</span>
                  {metaText && (
                    <span className="seat-watch-scope-btn__meta tabular">
                      {metaText}
                    </span>
                  )}
                </button>
              );
            })}
          </div>
        </div>

        {!watchAllZones && knownSubareas.length > 1 && (
          <div className="seat-watch-field">
            <span className="seat-watch-field__label">
              指定分区（可选，不选则匹配全楼）
            </span>
            <div className="seat-watch-subarea-chips">
              <button
                type="button"
                disabled={submitting}
                className={`seat-watch-chip${selectedSubareas.length === 0 ? " is-active" : ""}`}
                onClick={() => setSelectedSubareas([])}
              >
                全楼不限
              </button>
              {knownSubareas.map((sub) => {
                const checked = selectedSubareas.includes(sub.subarea);
                return (
                  <button
                    key={sub.subarea}
                    type="button"
                    disabled={submitting}
                    className={`seat-watch-chip${checked ? " is-active" : ""}`}
                    onClick={() => handleToggleSubarea(sub.subarea)}
                  >
                    {sub.subarea}
                  </button>
                );
              })}
            </div>
          </div>
        )}

        <div className="seat-watch-schedule-box">
          <div className="seat-watch-schedule-row">
            <div className="seat-watch-schedule-text">
              <span className="seat-watch-schedule-title">
                <Clock size={14} strokeWidth={2} aria-hidden="true" />
                <span>定时开始</span>
              </span>
              <span className="seat-watch-schedule-desc">
                {isWindowOpen
                  ? "关闭则立即开始查空位；开启可指定后续放号时间"
                  : "当前未开放，默认在次日 07:00 开窗时自动开始"}
              </span>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={useSchedule}
              aria-label="切换定时开始"
              disabled={submitting}
              className={`seat-switch${useSchedule ? " is-on" : ""}`}
              onClick={() => {
                setFormError(null);
                setUseSchedule((prev) => !prev);
              }}
              data-testid="watch-schedule-switch"
            >
              <span className="seat-switch__thumb" aria-hidden="true" />
            </button>
          </div>

          {useSchedule && (
            <div className="seat-watch-schedule-inputs">
              <input
                type="datetime-local"
                className="seat-watch-datetime tabular"
                value={scheduledLocal}
                disabled={submitting}
                onChange={(e) => setScheduledLocal(e.target.value)}
                aria-label="选择定时开始时间"
                data-testid="watch-scheduled-input"
              />
              <button
                type="button"
                className="btn-secondary seat-watch-preset-btn"
                disabled={submitting}
                onClick={() =>
                  setScheduledLocal(buildNextShanghaiLocalInput(7, 0))
                }
              >
                下一 07:00
              </button>
            </div>
          )}
        </div>

        {formError && (
          <div className="feedback-banner feedback-banner--error" role="alert">
            <span>{formError}</span>
          </div>
        )}
      </div>

      <div className="shared-modal__actions seat-watch-modal__actions">
        <button
          type="button"
          className="btn-secondary"
          disabled={submitting}
          onClick={onClose}
        >
          取消
        </button>
        <button
          type="button"
          className="btn-primary"
          disabled={submitting}
          onClick={handleConfirm}
          data-testid="watch-modal-submit"
        >
          {submitting
            ? "启动中…"
            : useSchedule
              ? "定时开始"
              : "开始提醒"}
        </button>
      </div>
    </ModalSheet>
  );
}
