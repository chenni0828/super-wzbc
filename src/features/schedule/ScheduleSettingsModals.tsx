import { useEffect, useMemo, useState } from "react";
import { Check, ChevronRight, Minus, Plus, X } from "lucide-react";
import {
  addMinutesToTime,
  buildPresetPeriodTimes,
  formatChineseSectionLabel,
} from "./dateUtils";
import type { PeriodTimeSlot } from "./types";

interface SectionCountModalProps {
  open: boolean;
  morning: number;
  afternoon: number;
  evening: number;
  onCancel: () => void;
  onConfirm: (next: {
    morningSections: number;
    afternoonSections: number;
    eveningSections: number;
  }) => void;
}

const SECTION_RANGE = [0, 1, 2, 3, 4, 5, 6, 7, 8] as const;

export function SectionCountModal({
  open,
  morning,
  afternoon,
  evening,
  onCancel,
  onConfirm,
}: SectionCountModalProps) {
  const [m, setM] = useState(morning);
  const [a, setA] = useState(afternoon);
  const [e, setE] = useState(evening);

  useEffect(() => {
    if (open) {
      setM(morning);
      setA(afternoon);
      setE(evening);
    }
  }, [open, morning, afternoon, evening]);

  if (!open) return null;

  const total = m + a + e;
  const invalid = total < 1 || total > 20;

  const columns: {
    key: "morning" | "afternoon" | "evening";
    label: string;
    value: number;
    setValue: (v: number) => void;
  }[] = [
    { key: "morning", label: "上午", value: m, setValue: setM },
    { key: "afternoon", label: "下午", value: a, setValue: setA },
    { key: "evening", label: "晚上", value: e, setValue: setE },
  ];

  return (
    <div
      className="schedule-modal-backdrop"
      role="presentation"
      onClick={(ev) => {
        if (ev.target === ev.currentTarget) onCancel();
      }}
    >
      <div
        className="schedule-sheet"
        role="dialog"
        aria-modal="true"
        aria-label="课表节数设置"
        data-testid="section-count-modal"
      >
        <div className="schedule-sheet__handle" aria-hidden="true" />
        <h2 className="schedule-sheet__title">课表节数设置</h2>
        <p className="schedule-sheet__hint tabular">
          当前合计 {total} 节（范围 1-20 节）
        </p>

        <div className="section-picker">
          {columns.map((col) => (
            <div key={col.key} className="section-picker__col">
              <div className="section-picker__head">{col.label}</div>
              <div
                className="section-picker__wheel"
                role="listbox"
                aria-label={`${col.label}节数`}
              >
                {SECTION_RANGE.map((num) => {
                  const active = col.value === num;
                  return (
                    <button
                      key={num}
                      type="button"
                      role="option"
                      aria-selected={active}
                      className={`section-picker__item tabular ${active ? "is-active" : ""}`}
                      onClick={() => col.setValue(num)}
                    >
                      {num}
                    </button>
                  );
                })}
              </div>
            </div>
          ))}
        </div>

        {invalid && (
          <p className="schedule-sheet__error">
            上午、下午、晚上总节数需在 1 到 20 节之间
          </p>
        )}

        <div className="schedule-sheet__actions">
          <button
            type="button"
            className="schedule-sheet__btn schedule-sheet__btn--cancel"
            onClick={onCancel}
          >
            取消
          </button>
          <button
            type="button"
            className="schedule-sheet__btn schedule-sheet__btn--confirm"
            disabled={invalid}
            data-testid="section-count-confirm"
            onClick={() =>
              onConfirm({
                morningSections: m,
                afternoonSections: a,
                eveningSections: e,
              })
            }
          >
            确定
          </button>
        </div>
      </div>
    </div>
  );
}

interface PeriodTimesModalProps {
  open: boolean;
  morningSections: number;
  afternoonSections: number;
  eveningSections: number;
  periodTimes: PeriodTimeSlot[];
  uniformPeriodDuration: boolean;
  periodDurationMinutes: number;
  onCancel: () => void;
  onConfirm: (next: {
    periodTimes: PeriodTimeSlot[];
    uniformPeriodDuration: boolean;
    periodDurationMinutes: number;
  }) => void;
}

const DURATION_PRESETS = [40, 45, 50] as const;

export function PeriodTimesModal({
  open,
  morningSections,
  afternoonSections,
  eveningSections,
  periodTimes,
  uniformPeriodDuration,
  periodDurationMinutes,
  onCancel,
  onConfirm,
}: PeriodTimesModalProps) {
  const totalSections = Math.max(
    1,
    Math.min(20, morningSections + afternoonSections + eveningSections)
  );

  const [uniform, setUniform] = useState(uniformPeriodDuration);
  const [duration, setDuration] = useState(periodDurationMinutes || 45);
  const [draftMap, setDraftMap] = useState<Map<number, PeriodTimeSlot>>(
    () => new Map()
  );
  const [editingSection, setEditingSection] = useState<number | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setUniform(uniformPeriodDuration);
    setDuration(periodDurationMinutes || 45);
    const nextMap = new Map<number, PeriodTimeSlot>();
    for (const slot of periodTimes) {
      nextMap.set(slot.section, { ...slot });
    }
    setDraftMap(nextMap);
    setEditingSection(null);
    setErrorMsg(null);
  }, [open, periodTimes, uniformPeriodDuration, periodDurationMinutes]);

  const groups = useMemo(() => {
    const res: { key: string; label: string; sections: number[] }[] = [];
    let cursor = 1;
    if (morningSections > 0) {
      res.push({
        key: "morning",
        label: "上午",
        sections: Array.from({ length: morningSections }, (_, i) => cursor + i),
      });
      cursor += morningSections;
    }
    if (afternoonSections > 0) {
      res.push({
        key: "afternoon",
        label: "下午",
        sections: Array.from({ length: afternoonSections }, (_, i) => cursor + i),
      });
      cursor += afternoonSections;
    }
    if (eveningSections > 0) {
      res.push({
        key: "evening",
        label: "晚上",
        sections: Array.from({ length: eveningSections }, (_, i) => cursor + i),
      });
    }
    return res;
  }, [morningSections, afternoonSections, eveningSections]);

  if (!open) return null;

  const updateSlot = (section: number, startTime: string, endTime: string) => {
    setErrorMsg(null);
    setDraftMap((prev) => {
      const next = new Map(prev);
      if (!startTime && !endTime) {
        next.delete(section);
      } else {
        next.set(section, { section, startTime, endTime });
      }
      return next;
    });
  };

  const applyDurationToAll = (mins: number) => {
    setErrorMsg(null);
    setDraftMap((prev) => {
      const next = new Map(prev);
      if (next.size === 0) {
        const preset = buildPresetPeriodTimes(totalSections, mins);
        for (const item of preset) {
          next.set(item.section, item);
        }
        return next;
      }
      for (const [sec, slot] of next.entries()) {
        if (slot.startTime) {
          next.set(sec, {
            section: sec,
            startTime: slot.startTime,
            endTime: addMinutesToTime(slot.startTime, mins),
          });
        }
      }
      return next;
    });
  };

  const handleToggleUniform = () => {
    const nextVal = !uniform;
    setUniform(nextVal);
    if (nextVal && draftMap.size > 0) {
      applyDurationToAll(duration);
    }
  };

  const handleFillPreset = () => {
    setErrorMsg(null);
    const preset = buildPresetPeriodTimes(totalSections, duration);
    const next = new Map<number, PeriodTimeSlot>();
    for (const item of preset) {
      next.set(item.section, item);
    }
    setDraftMap(next);
  };

  const handleClearAll = () => {
    setErrorMsg(null);
    setDraftMap(new Map());
    setEditingSection(null);
  };

  const handleConfirm = () => {
    const result: PeriodTimeSlot[] = [];
    for (let sec = 1; sec <= totalSections; sec += 1) {
      const slot = draftMap.get(sec);
      if (!slot || (!slot.startTime && !slot.endTime)) continue;
      if (!slot.startTime || !slot.endTime) {
        setErrorMsg(`${formatChineseSectionLabel(sec)}请同时填写上课和下课时间`);
        setEditingSection(sec);
        return;
      }
      if (slot.endTime < slot.startTime) {
        setErrorMsg(`${formatChineseSectionLabel(sec)}下课时间不能早于上课时间`);
        setEditingSection(sec);
        return;
      }
      result.push({
        section: sec,
        startTime: slot.startTime,
        endTime: slot.endTime,
      });
    }
    onConfirm({
      periodTimes: result,
      uniformPeriodDuration: uniform,
      periodDurationMinutes: Math.max(10, Math.min(180, duration)),
    });
  };

  return (
    <div
      className="schedule-modal-backdrop schedule-modal-backdrop--fullscreen"
      role="presentation"
      onClick={(ev) => {
        if (ev.target === ev.currentTarget) onCancel();
      }}
    >
      <div
        className="period-modal"
        role="dialog"
        aria-modal="true"
        aria-label="课程时间设置"
        data-testid="period-times-modal"
      >
        <div className="period-modal__topbar">
          <button
            type="button"
            className="period-modal__icon-btn"
            onClick={onCancel}
            aria-label="取消"
          >
            <X size={20} strokeWidth={1.8} />
          </button>
          <button
            type="button"
            className="period-modal__icon-btn period-modal__icon-btn--confirm"
            onClick={handleConfirm}
            aria-label="保存课程时间"
            data-testid="period-times-confirm"
          >
            <Check size={20} strokeWidth={2} />
          </button>
        </div>

        <div className="period-modal__body">
          <h2 className="period-modal__title">课程时间设置</h2>

          <div className="setting-row setting-row--compact">
            <div className="setting-row__info">
              <span className="setting-row__title">每节课时长相同</span>
              <span className="setting-row__desc">支持一键设置，修改上课时间自动推算下课时间</span>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={uniform}
              aria-label="每节课时长相同"
              className={`setting-switch ${uniform ? "is-checked" : ""}`}
              onClick={handleToggleUniform}
            >
              <span className="setting-switch__thumb" />
            </button>
          </div>

          {uniform && (
            <div className="period-duration-bar">
              <div className="period-duration-bar__top">
                <span className="period-duration-bar__label">单节时长</span>
                <div className="period-duration-bar__stepper">
                  <button
                    type="button"
                    className="period-duration-bar__step-btn"
                    aria-label="减少 5 分钟"
                    onClick={() => {
                      const next = Math.max(10, duration - 5);
                      setDuration(next);
                      applyDurationToAll(next);
                    }}
                  >
                    <Minus size={14} />
                  </button>
                  <span className="period-duration-bar__val tabular">
                    {duration} 分钟
                  </span>
                  <button
                    type="button"
                    className="period-duration-bar__step-btn"
                    aria-label="增加 5 分钟"
                    onClick={() => {
                      const next = Math.min(180, duration + 5);
                      setDuration(next);
                      applyDurationToAll(next);
                    }}
                  >
                    <Plus size={14} />
                  </button>
                </div>
              </div>
              <div className="period-duration-bar__presets">
                {DURATION_PRESETS.map((mins) => (
                  <button
                    key={mins}
                    type="button"
                    className={`period-chip tabular ${duration === mins ? "is-active" : ""}`}
                    onClick={() => {
                      setDuration(mins);
                      applyDurationToAll(mins);
                    }}
                  >
                    {mins} 分钟
                  </button>
                ))}
              </div>
            </div>
          )}

          <div className="period-modal__tools">
            <button
              type="button"
              className="btn-secondary period-modal__tool-btn"
              onClick={handleFillPreset}
              data-testid="period-fill-preset"
            >
              一键填充参考作息
            </button>
            {draftMap.size > 0 && (
              <button
                type="button"
                className="btn-ghost period-modal__tool-btn"
                onClick={handleClearAll}
              >
                清空时间
              </button>
            )}
          </div>

          {errorMsg && (
            <div className="feedback-banner" role="alert">
              <span>{errorMsg}</span>
            </div>
          )}

          <div className="period-groups">
            {groups.map((group) => (
              <div key={group.key} className="period-group">
                <div className="period-group__label">{group.label}</div>
                <div className="period-group__list">
                  {group.sections.map((section) => {
                    const slot = draftMap.get(section);
                    const isEditing = editingSection === section;
                    const rangeLabel =
                      slot?.startTime && slot?.endTime
                        ? `${slot.startTime}-${slot.endTime}`
                        : "未设置";

                    return (
                      <div key={section} className="period-item">
                        <button
                          type="button"
                          className="period-item__row"
                          aria-expanded={isEditing}
                          onClick={() =>
                            setEditingSection(isEditing ? null : section)
                          }
                        >
                          <span className="period-item__name">
                            {formatChineseSectionLabel(section)}
                          </span>
                          <span className="period-item__right tabular">
                            <span
                              className={
                                slot?.startTime && slot?.endTime
                                  ? "period-item__time"
                                  : "period-item__unset"
                              }
                            >
                              {rangeLabel}
                            </span>
                            <ChevronRight size={15} strokeWidth={1.8} />
                          </span>
                        </button>

                        {isEditing && (
                          <div className="period-item__editor">
                            <label className="period-item__field">
                              <span>上课</span>
                              <input
                                type="time"
                                className="schedule-form__input tabular"
                                value={slot?.startTime ?? ""}
                                onChange={(ev) => {
                                  const nextStart = ev.target.value;
                                  const nextEnd =
                                    uniform && nextStart
                                      ? addMinutesToTime(nextStart, duration)
                                      : slot?.endTime ||
                                        (nextStart
                                          ? addMinutesToTime(nextStart, duration)
                                          : "");
                                  updateSlot(section, nextStart, nextEnd);
                                }}
                              />
                            </label>
                            <span className="period-item__sep">-</span>
                            <label className="period-item__field">
                              <span>下课</span>
                              <input
                                type="time"
                                className="schedule-form__input tabular"
                                value={slot?.endTime ?? ""}
                                onChange={(ev) => {
                                  const nextEnd = ev.target.value;
                                  updateSlot(
                                    section,
                                    slot?.startTime ?? "",
                                    nextEnd
                                  );
                                }}
                              />
                            </label>
                            {(slot?.startTime || slot?.endTime) && (
                              <button
                                type="button"
                                className="btn-ghost period-item__clear"
                                onClick={() => updateSlot(section, "", "")}
                              >
                                清除
                              </button>
                            )}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}

interface NumberSelectModalProps {
  open: boolean;
  title: string;
  description: string;
  min: number;
  max: number;
  value: number | null;
  unit: string;
  allowAuto?: boolean;
  autoLabel?: string;
  onCancel: () => void;
  onConfirm: (nextValue: number | null) => void;
}

export function NumberSelectModal({
  open,
  title,
  description,
  min,
  max,
  value,
  unit,
  allowAuto = false,
  autoLabel = "自动推算",
  onCancel,
  onConfirm,
}: NumberSelectModalProps) {
  const [selected, setSelected] = useState<number | null>(value);

  useEffect(() => {
    if (open) {
      setSelected(value);
    }
  }, [open, value]);

  if (!open) return null;

  const numbers = Array.from({ length: max - min + 1 }, (_, i) => min + i);

  return (
    <div
      className="schedule-modal-backdrop"
      role="presentation"
      onClick={(ev) => {
        if (ev.target === ev.currentTarget) onCancel();
      }}
    >
      <div
        className="schedule-sheet"
        role="dialog"
        aria-modal="true"
        aria-label={title}
      >
        <div className="schedule-sheet__handle" aria-hidden="true" />
        <h2 className="schedule-sheet__title">{title}</h2>
        <p className="schedule-sheet__hint">{description}</p>

        {allowAuto && (
          <button
            type="button"
            className={`number-grid__auto ${selected === null ? "is-active" : ""}`}
            onClick={() => setSelected(null)}
          >
            {autoLabel}
          </button>
        )}

        <div className="number-grid" role="listbox" aria-label={title}>
          {numbers.map((num) => {
            const active = selected === num;
            return (
              <button
                key={num}
                type="button"
                role="option"
                aria-selected={active}
                className={`number-grid__cell tabular ${active ? "is-active" : ""}`}
                onClick={() => setSelected(num)}
              >
                {num}
                {unit}
              </button>
            );
          })}
        </div>

        <div className="schedule-sheet__actions">
          <button
            type="button"
            className="schedule-sheet__btn schedule-sheet__btn--cancel"
            onClick={onCancel}
          >
            取消
          </button>
          <button
            type="button"
            className="schedule-sheet__btn schedule-sheet__btn--confirm"
            onClick={() => onConfirm(selected)}
          >
            确定
          </button>
        </div>
      </div>
    </div>
  );
}

interface StartDateModalProps {
  open: boolean;
  value: string | null;
  onCancel: () => void;
  onConfirm: (nextDate: string | null) => void;
}

export function StartDateModal({
  open,
  value,
  onCancel,
  onConfirm,
}: StartDateModalProps) {
  const [draft, setDraft] = useState(value ?? "");

  useEffect(() => {
    if (open) {
      setDraft(value ?? "");
    }
  }, [open, value]);

  if (!open) return null;

  return (
    <div
      className="schedule-modal-backdrop"
      role="presentation"
      onClick={(ev) => {
        if (ev.target === ev.currentTarget) onCancel();
      }}
    >
      <div
        className="schedule-sheet"
        role="dialog"
        aria-modal="true"
        aria-label="开始上课时间"
      >
        <div className="schedule-sheet__handle" aria-hidden="true" />
        <h2 className="schedule-sheet__title">开始上课时间</h2>
        <p className="schedule-sheet__hint">
          课表开始的第一天，不是开学时间；用于自动换算每周周次
        </p>

        <div className="start-date-editor">
          <input
            type="date"
            className="schedule-form__input tabular"
            value={draft}
            onChange={(ev) => setDraft(ev.target.value)}
            aria-label="选择开始上课日期"
          />
          {draft && (
            <button
              type="button"
              className="btn-ghost"
              onClick={() => setDraft("")}
            >
              清除日期
            </button>
          )}
        </div>

        <div className="schedule-sheet__actions">
          <button
            type="button"
            className="schedule-sheet__btn schedule-sheet__btn--cancel"
            onClick={onCancel}
          >
            取消
          </button>
          <button
            type="button"
            className="schedule-sheet__btn schedule-sheet__btn--confirm"
            onClick={() => onConfirm(draft.trim() ? draft.trim() : null)}
          >
            确定
          </button>
        </div>
      </div>
    </div>
  );
}
