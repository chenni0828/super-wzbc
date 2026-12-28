import { invalidateDefaultExams } from "../exams/useExamsEntryStatus";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ChevronRight } from "lucide-react";
import type { FloatingNoticeTone } from "../../shared/FloatingNotice";
import { SelectField } from "../../shared/SelectField";
import { invalidateMemorySnapshot } from "../../shared/snapshotCache";
import {
  createDefaultScheduleSettings,
  getScheduleSettings,
  saveScheduleSettings,
  syncSchedule,
} from "./api";
import { normalizeDate, resolveWeekForDate } from "./dateUtils";
import {
  NumberSelectModal,
  PeriodTimesModal,
  SectionCountModal,
  StartDateModal,
} from "./ScheduleSettingsModals";
import {
  TERM_CODE_OPTIONS,
  type AcademicTermCode,
  type ScheduleSettings,
  type WeekStartDay,
} from "./types";
import {
  SCHEDULE_OVERVIEW_CACHE_KEY,
  SCHEDULE_SNAPSHOT_CACHE_KEY,
} from "./useScheduleEntryStatus";
import { useSnapshotGeneration } from "../../shared/snapshotCache";

type ActiveSettingModal =
  | null
  | "startDate"
  | "currentWeek"
  | "totalWeeks"
  | "sectionCount"
  | "periodTimes";

export interface UseScheduleSettingsOptions {
  refreshKey?: number;
  onFeedback?: (message: string, tone: FloatingNoticeTone) => void;
  onSettingsChange?: (settings: ScheduleSettings) => void;
  onSynced?: () => void;
}

export interface ScheduleSettingsController {
  settings: ScheduleSettings;
  savingSettings: boolean;
  syncing: boolean;
  persistSettings: (next: ScheduleSettings) => Promise<void>;
  handleSync: () => Promise<void>;
}

export function useScheduleSettings({
  refreshKey = 0,
  onFeedback,
  onSettingsChange,
  onSynced,
}: UseScheduleSettingsOptions = {}): ScheduleSettingsController {
  const [settings, setSettings] = useState<ScheduleSettings>(
    createDefaultScheduleSettings
  );
  const [savingSettings, setSavingSettings] = useState(false);
  const [syncing, setSyncing] = useState(false);

  const mountedRef = useRef(true);
  const saveQueue = useRef(Promise.resolve());
  const settingsSeqRef = useRef(0);
  const generation = useSnapshotGeneration(SCHEDULE_SNAPSHOT_CACHE_KEY);
  const confirmedSettingsRef = useRef<ScheduleSettings>(settings);

  const onFeedbackRef = useRef(onFeedback);
  const onSettingsChangeRef = useRef(onSettingsChange);
  const onSyncedRef = useRef(onSynced);
  onFeedbackRef.current = onFeedback;
  onSettingsChangeRef.current = onSettingsChange;
  onSyncedRef.current = onSynced;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, [refreshKey]);

  useEffect(() => {
    let active = true;
    if (savingSettings) return;
    const seq = settingsSeqRef.current;
    void getScheduleSettings().then((settingsRes) => {
      if (!active) return;
      if (!settingsRes.ok) {
        onFeedbackRef.current?.(
          settingsRes.message || "读取课表设置失败",
          "error"
        );
      } else if (settingsRes.data && settingsSeqRef.current === seq) {
        setSettings(settingsRes.data);
        confirmedSettingsRef.current = settingsRes.data;
        onSettingsChangeRef.current?.(settingsRes.data);
      }
    });
    return () => {
      active = false;
    };
  }, [refreshKey, generation, savingSettings]);

  const persistSettings = useCallback(async (next: ScheduleSettings) => {
    const clampedTotal = Math.max(1, Math.min(30, next.totalWeeks));
    const normalized: ScheduleSettings = {
      ...next,
      totalWeeks: clampedTotal,
      currentWeekOverride:
        next.currentWeekOverride != null
          ? Math.max(1, Math.min(clampedTotal, next.currentWeekOverride))
          : null,
    };

    const seq = ++settingsSeqRef.current;
    setSettings(normalized);
    setSavingSettings(true);
    // 请求按用户操作顺序落盘；中间成功的保存作为后续失败的回滚点
    const save = async () => {
      const res = await saveScheduleSettings(normalized);
      if (res.ok && res.data) {
        const previous = confirmedSettingsRef.current;
        if (previous.academicYear !== res.data.academicYear || previous.termCode !== res.data.termCode) {
          invalidateDefaultExams();
        }
        confirmedSettingsRef.current = res.data;
        invalidateMemorySnapshot(SCHEDULE_SNAPSHOT_CACHE_KEY);
        invalidateMemorySnapshot(SCHEDULE_OVERVIEW_CACHE_KEY);
        onSettingsChangeRef.current?.(res.data);
      }
      if (!mountedRef.current || seq !== settingsSeqRef.current) return;
      setSettings(confirmedSettingsRef.current);
      onFeedbackRef.current?.(res.message, res.ok ? "info" : "error");
    };
    saveQueue.current = saveQueue.current.then(save, save);
    try {
      await saveQueue.current;
    } finally {
      if (mountedRef.current && seq === settingsSeqRef.current) {
        setSavingSettings(false);
      }
    }
  }, []);

  const handleSync = useCallback(async () => {
    setSyncing(true);
    try {
      const current = confirmedSettingsRef.current;
      const res = await syncSchedule({
        academicYear: current.academicYear,
        termCode: current.termCode,
      });
      if (!mountedRef.current) return;
      invalidateMemorySnapshot(SCHEDULE_SNAPSHOT_CACHE_KEY);
      invalidateMemorySnapshot(SCHEDULE_OVERVIEW_CACHE_KEY);
      if (res.ok || res.data) {
        onSyncedRef.current?.();
      }
      onFeedbackRef.current?.(res.message, res.ok ? "info" : "error");
    } finally {
      if (mountedRef.current) {
        setSyncing(false);
      }
    }
  }, []);

  return {
    settings,
    savingSettings,
    syncing,
    persistSettings,
    handleSync,
  };
}

interface ScheduleSettingsPanelProps {
  controller: ScheduleSettingsController;
}

export function ScheduleSettingsPanel({
  controller,
}: ScheduleSettingsPanelProps) {
  const { settings, savingSettings, persistSettings } = controller;
  const [activeModal, setActiveModal] = useState<ActiveSettingModal>(null);

  const today = useMemo(() => normalizeDate(new Date()), []);

  const computedAutoWeek = useMemo(
    () =>
      resolveWeekForDate(
        today,
        settings.semesterStartDate,
        null,
        today,
        settings.weekStartDay
      ),
    [today, settings.semesterStartDate, settings.weekStartDay]
  );

  const currentWeekDisplay = useMemo(() => {
    if (settings.currentWeekOverride != null) {
      return `${settings.currentWeekOverride}`;
    }
    if (computedAutoWeek != null) {
      return computedAutoWeek <= 0 ? "未开学" : `${computedAutoWeek}（自动）`;
    }
    return "未设置";
  }, [settings.currentWeekOverride, computedAutoWeek]);

  const totalSections =
    settings.morningSections +
    settings.afternoonSections +
    settings.eveningSections;

  const configuredTimesCount = settings.periodTimes.filter(
    (slot) =>
      slot.section <= totalSections &&
      Boolean(slot.startTime) &&
      Boolean(slot.endTime)
  ).length;

  const periodTimesSummary =
    configuredTimesCount === 0
      ? "未设置"
      : `${configuredTimesCount}/${totalSections} 节`;

  const currentYear = new Date().getFullYear();
  const yearOptions = [
    currentYear + 1,
    currentYear,
    currentYear - 1,
    currentYear - 2,
  ];

  return (
    <>
      <section
        className="schedule-editor__panel schedule-editor__panel--settings"
        aria-label="基本设置"
        data-testid="schedule-timeline-settings"
      >
        <div className="settings-section-label">
          <span>基本设置</span>
          {savingSettings && (
            <span className="settings-section-label__saving">保存中...</span>
          )}
        </div>

        <div className="settings-list">
          <button
            type="button"
            className="setting-row setting-row--button"
            onClick={() => setActiveModal("startDate")}
            data-testid="setting-start-date"
          >
            <div className="setting-row__info">
              <span className="setting-row__title">开始上课时间</span>
              <span className="setting-row__desc">
                课表开始的第一天，不是开学时间
              </span>
            </div>
            <span className="setting-row__value tabular">
              <span>{settings.semesterStartDate ?? "未设置"}</span>
              <ChevronRight size={16} strokeWidth={1.8} aria-hidden="true" />
            </span>
          </button>

          <button
            type="button"
            className="setting-row setting-row--button"
            onClick={() => setActiveModal("currentWeek")}
            data-testid="setting-current-week"
          >
            <div className="setting-row__info">
              <span className="setting-row__title">当前的周数</span>
              <span className="setting-row__desc">
                开学到现在几周，便于确定单双周
              </span>
            </div>
            <span className="setting-row__value tabular">
              <span>{currentWeekDisplay}</span>
              <ChevronRight size={16} strokeWidth={1.8} aria-hidden="true" />
            </span>
          </button>

          <button
            type="button"
            className="setting-row setting-row--button"
            onClick={() => setActiveModal("totalWeeks")}
            data-testid="setting-total-weeks"
          >
            <div className="setting-row__info">
              <span className="setting-row__title">本学期总周数</span>
              <span className="setting-row__desc">选择本学期总周数</span>
            </div>
            <span className="setting-row__value tabular">
              <span>{settings.totalWeeks}</span>
              <ChevronRight size={16} strokeWidth={1.8} aria-hidden="true" />
            </span>
          </button>

          <div className="setting-row">
            <div className="setting-row__info">
              <span className="setting-row__title">是否显示周末</span>
              <span className="setting-row__desc">
                关闭后隐藏周六周日；移动端周末无课时自动收起
              </span>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={settings.showWeekend}
              aria-label="是否显示周末"
              data-testid="setting-show-weekend"
              className={`setting-switch ${settings.showWeekend ? "is-checked" : ""}`}
              onClick={() =>
                void persistSettings({
                  ...settings,
                  showWeekend: !settings.showWeekend,
                })
              }
            >
              <span className="setting-switch__thumb" />
            </button>
          </div>

          <div className="setting-row">
            <div className="setting-row__info">
              <span className="setting-row__title">是否显示非本周课程</span>
              <span className="setting-row__desc">开启后单双周课程均可见</span>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={settings.showNonCurrentWeek}
              aria-label="是否显示非本周课程"
              data-testid="setting-show-non-current"
              className={`setting-switch ${settings.showNonCurrentWeek ? "is-checked" : ""}`}
              onClick={() =>
                void persistSettings({
                  ...settings,
                  showNonCurrentWeek: !settings.showNonCurrentWeek,
                })
              }
            >
              <span className="setting-switch__thumb" />
            </button>
          </div>

          <button
            type="button"
            className="setting-row setting-row--button"
            onClick={() => setActiveModal("sectionCount")}
            data-testid="setting-section-count"
          >
            <div className="setting-row__info">
              <span className="setting-row__title">课表节数设置</span>
              <span className="setting-row__desc tabular">
                上午 {settings.morningSections} · 下午{" "}
                {settings.afternoonSections} · 晚上 {settings.eveningSections}
              </span>
            </div>
            <span className="setting-row__value tabular">
              <span>{totalSections} 节</span>
              <ChevronRight size={16} strokeWidth={1.8} aria-hidden="true" />
            </span>
          </button>

          <button
            type="button"
            className="setting-row setting-row--button"
            onClick={() => setActiveModal("periodTimes")}
            data-testid="setting-period-times"
          >
            <div className="setting-row__info">
              <span className="setting-row__title">课表时间设置</span>
              <span className="setting-row__desc">
                调整每节课上下课时间，日/周视图同步生效
              </span>
            </div>
            <span className="setting-row__value tabular">
              <span>{periodTimesSummary}</span>
              <ChevronRight size={16} strokeWidth={1.8} aria-hidden="true" />
            </span>
          </button>

          <div className="setting-row">
            <div className="setting-row__info">
              <span className="setting-row__title">设置每周起始日</span>
              <span className="setting-row__desc">支持周一或周日作为周首</span>
            </div>
            <div
              className="setting-segment"
              role="radiogroup"
              aria-label="设置每周起始日"
              data-testid="setting-week-start"
            >
              {([1, 7] as WeekStartDay[]).map((day) => {
                const active = settings.weekStartDay === day;
                return (
                  <button
                    key={day}
                    type="button"
                    role="radio"
                    aria-checked={active}
                    className={`setting-segment__btn ${active ? "is-active" : ""}`}
                    onClick={() => {
                      if (!active) {
                        void persistSettings({
                          ...settings,
                          weekStartDay: day,
                        });
                      }
                    }}
                  >
                    {day === 1 ? "周一" : "周日"}
                  </button>
                );
              })}
            </div>
          </div>
        </div>

        <div className="settings-term-sync">
          <div className="settings-section-label">
            <span>默认显示学期 · 两项均为默认时自动补查未来学年</span>
          </div>
          <div className="schedule-form__row-2">
            <label className="schedule-form__field">
              <span className="schedule-form__label">学年</span>
              <SelectField
                className="tabular"
                ariaLabel="学年"
                value={settings.academicYear ?? ""}
                options={[
                  { value: "", label: "默认当前学年" },
                  ...yearOptions.map((y) => ({
                    value: String(y),
                    label: `${y}-${y + 1} 学年`,
                  })),
                ]}
                onChange={(nextVal) =>
                  void persistSettings({
                    ...settings,
                    academicYear: nextVal || null,
                  })
                }
              />
            </label>

            <label className="schedule-form__field">
              <span className="schedule-form__label">学期</span>
              <SelectField
                ariaLabel="学期"
                value={settings.termCode ?? ""}
                options={[
                  { value: "", label: "默认当前学期" },
                  ...TERM_CODE_OPTIONS.map((term) => ({
                    value: term.code,
                    label: term.label,
                  })),
                ]}
                onChange={(nextVal) =>
                  void persistSettings({
                    ...settings,
                    termCode: (nextVal || null) as AcademicTermCode | null,
                  })
                }
              />
            </label>
          </div>
        </div>
      </section>

      <StartDateModal
        open={activeModal === "startDate"}
        value={settings.semesterStartDate}
        onCancel={() => setActiveModal(null)}
        onConfirm={(nextDate) => {
          setActiveModal(null);
          void persistSettings({
            ...settings,
            semesterStartDate: nextDate,
            currentWeekOverride: null,
          });
        }}
      />

      <NumberSelectModal
        open={activeModal === "currentWeek"}
        title="当前的周数"
        description="开学到现在几周，便于确定单双周"
        min={1}
        max={settings.totalWeeks}
        value={settings.currentWeekOverride}
        unit=" 周"
        allowAuto
        autoLabel={
          computedAutoWeek != null && computedAutoWeek > 0
            ? `按开始上课时间自动推算（第 ${computedAutoWeek} 周）`
            : "自动推算（需设置开始上课时间）"
        }
        onCancel={() => setActiveModal(null)}
        onConfirm={(nextWeek) => {
          setActiveModal(null);
          void persistSettings({
            ...settings,
            currentWeekOverride: nextWeek,
          });
        }}
      />

      <NumberSelectModal
        open={activeModal === "totalWeeks"}
        title="本学期总周数"
        description="请选择本学期总共多少周（1-30 周）"
        min={1}
        max={30}
        value={settings.totalWeeks}
        unit=" 周"
        onCancel={() => setActiveModal(null)}
        onConfirm={(nextTotal) => {
          setActiveModal(null);
          if (nextTotal != null) {
            void persistSettings({
              ...settings,
              totalWeeks: nextTotal,
            });
          }
        }}
      />

      <SectionCountModal
        open={activeModal === "sectionCount"}
        morning={settings.morningSections}
        afternoon={settings.afternoonSections}
        evening={settings.eveningSections}
        onCancel={() => setActiveModal(null)}
        onConfirm={({ morningSections, afternoonSections, eveningSections }) => {
          setActiveModal(null);
          const nextMax = morningSections + afternoonSections + eveningSections;
          void persistSettings({
            ...settings,
            morningSections,
            afternoonSections,
            eveningSections,
            periodTimes: settings.periodTimes.filter(
              (slot) => slot.section <= nextMax
            ),
          });
        }}
      />

      <PeriodTimesModal
        open={activeModal === "periodTimes"}
        morningSections={settings.morningSections}
        afternoonSections={settings.afternoonSections}
        eveningSections={settings.eveningSections}
        periodTimes={settings.periodTimes}
        uniformPeriodDuration={settings.uniformPeriodDuration}
        periodDurationMinutes={settings.periodDurationMinutes}
        onCancel={() => setActiveModal(null)}
        onConfirm={({
          periodTimes,
          uniformPeriodDuration,
          periodDurationMinutes,
        }) => {
          setActiveModal(null);
          void persistSettings({
            ...settings,
            periodTimes,
            uniformPeriodDuration,
            periodDurationMinutes,
          });
        }}
      />
    </>
  );
}
