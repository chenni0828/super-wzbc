import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import {
  AlertTriangle,
  ArrowLeft,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  RefreshCw,
  Trash2,
} from "lucide-react";
import {
  FloatingNotice,
  type FloatingNoticeTone,
} from "../../shared/FloatingNotice";
import { ModalSheet } from "../../shared/ModalSheet";
import { invalidateMemorySnapshot } from "../../shared/snapshotCache";
import {
  createDefaultScheduleSettings,
  deleteCourse,
  getScheduleSettings,
  getScheduleSnapshot,
  saveScheduleSettings,
  syncSchedule,
  upsertCourse,
} from "./api";
import {
  WEEKDAY_FULL_LABELS,
  normalizeDate,
  resolveWeekForDate,
  toIsoDate,
} from "./dateUtils";
import {
  NumberSelectModal,
  PeriodTimesModal,
  SectionCountModal,
  StartDateModal,
} from "./ScheduleSettingsModals";
import {
  TERM_CODE_OPTIONS,
  type AcademicTermCode,
  type CourseItem,
  type ScheduleSettings,
  type UnscheduledCourseItem,
  type WeekStartDay,
} from "./types";
import "./ScheduleEditorPage.css";

interface ScheduleEditorPageProps {
  refreshKey?: number;
  onBack: () => void;
  onOpenAccountCenter: () => void;
}

interface CourseFormState {
  id: string | null;
  name: string;
  weekday: number;
  startSection: number;
  endSection: number;
  campus: string;
  location: string;
  teacher: string;
  courseMark: string;
  weeksText: string;
  note: string;
}

const INITIAL_FORM: CourseFormState = {
  id: null,
  name: "",
  weekday: 1,
  startSection: 1,
  endSection: 2,
  campus: "",
  location: "",
  teacher: "",
  courseMark: "",
  weeksText: "1-16",
  note: "",
};

const COURSE_MARK_OPTIONS = [
  { value: "", label: "无标记" },
  { value: "★", label: "★ 讲课" },
  { value: "☆", label: "☆ 实验" },
  { value: "〇", label: "〇 课外" },
  { value: "■", label: "■ 实践" },
  { value: "◆", label: "◆ 上机" },
] as const;

export function parseWeeksExpression(raw: string): number[] {
  const result = new Set<number>();
  const normalized = raw
    .replace(/（/g, "(")
    .replace(/）/g, ")")
    .replace(/\s*[-—–～~]\s*/g, "-")
    .replace(/\s+周/g, "周")
    .replace(/\s*\(\s*([单双])周?\s*\)/g, "$1")
    .replace(/\s+([单双])周?/g, "$1");

  for (const token of normalized.split(/[,，、;；\s]+/)) {
    if (!token) continue;
    const match = /^第?(\d+)(?:-(\d+))?周?(?:([单双])周?)?$/.exec(token);
    if (!match) return [];
    const start = Number(match[1]);
    const end = Number(match[2] ?? match[1]);
    if (start < 1 || end < start || end > 30) return [];
    for (let week = start; week <= end; week++) {
      if (match[3] === "单" && week % 2 === 0) continue;
      if (match[3] === "双" && week % 2 !== 0) continue;
      result.add(week);
    }
  }
  return Array.from(result).sort((a, b) => a - b);
}

type ActiveSettingModal =
  | null
  | "startDate"
  | "currentWeek"
  | "totalWeeks"
  | "sectionCount"
  | "periodTimes";

export function ScheduleEditorPage({
  refreshKey = 0,
  onBack,
  onOpenAccountCenter,
}: ScheduleEditorPageProps) {
  const [courses, setCourses] = useState<CourseItem[]>([]);
  const [unscheduledCourses, setUnscheduledCourses] = useState<
    UnscheduledCourseItem[]
  >([]);
  const [unscheduledOpen, setUnscheduledOpen] = useState(false);

  const [settings, setSettings] = useState<ScheduleSettings>(
    createDefaultScheduleSettings
  );
  const [activeModal, setActiveModal] = useState<ActiveSettingModal>(null);
  const [savingSettings, setSavingSettings] = useState(false);

  const [form, setForm] = useState<CourseFormState>(INITIAL_FORM);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [feedbackTone, setFeedbackTone] = useState<FloatingNoticeTone>("info");
  const [submitting, setSubmitting] = useState(false);
  const [deletingCourseId, setDeletingCourseId] = useState<string | null>(null);
  const [confirmDeleteCourse, setConfirmDeleteCourse] =
    useState<CourseItem | null>(null);
  const [syncing, setSyncing] = useState(false);

  const mountedRef = useRef(true);
  const saveQueue = useRef(Promise.resolve());
  const settingsSeqRef = useRef(0);
  const confirmedSettingsRef = useRef<ScheduleSettings>(settings);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, [refreshKey]);

  const today = useMemo(() => normalizeDate(new Date()), []);

  const reloadSchedule = async () => {
    const snapRes = await getScheduleSnapshot({
      view: "week",
      anchorDate: toIsoDate(new Date()),
    });
    if (!mountedRef.current) return;
    if (!snapRes.ok) {
      setFeedbackTone("error");
      setFeedback(snapRes.message || "刷新本地课表失败");
      return;
    }
    setCourses(snapRes.data?.courses ?? []);
    setUnscheduledCourses(snapRes.data?.unscheduledCourses ?? []);
  };

  useEffect(() => {
    let active = true;
    void Promise.all([
      getScheduleSnapshot({ view: "week", anchorDate: toIsoDate(new Date()) }),
      getScheduleSettings(),
    ]).then(([snapRes, settingsRes]) => {
      if (!active) return;
      if (!snapRes.ok) {
        setFeedbackTone("error");
        setFeedback(snapRes.message || "读取课表数据失败");
      } else {
        setCourses(snapRes.data?.courses ?? []);
        setUnscheduledCourses(snapRes.data?.unscheduledCourses ?? []);
      }
      if (!settingsRes.ok) {
        setFeedbackTone("error");
        setFeedback(settingsRes.message || "读取课表设置失败");
      } else if (settingsRes.data && settingsSeqRef.current === 0) {
        setSettings(settingsRes.data);
        confirmedSettingsRef.current = settingsRes.data;
      }
    });
    return () => {
      active = false;
    };
  }, [refreshKey]);

  const persistSettings = async (next: ScheduleSettings) => {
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
    // 请求按用户操作顺序落盘。中间成功的保存也要作为后续失败的回滚点。
    const save = async () => {
      const res = await saveScheduleSettings(normalized);
      if (res.ok && res.data) {
        confirmedSettingsRef.current = res.data;
        invalidateMemorySnapshot("schedule.snapshot");
      }
      if (!mountedRef.current || seq !== settingsSeqRef.current) return;
      setSettings(confirmedSettingsRef.current);
      setFeedbackTone(res.ok ? "info" : "error");
      setFeedback(res.message);
      if (res.ok) await reloadSchedule();
    };
    saveQueue.current = saveQueue.current.then(save, save);
    try {
      await saveQueue.current;
    } finally {
      if (mountedRef.current && seq === settingsSeqRef.current) {
        setSavingSettings(false);
      }
    }
  };

  const handleSubmitCourse = async (event: FormEvent) => {
    event.preventDefault();
    if (!form.name.trim()) {
      setFeedbackTone("error");
      setFeedback("请填写课程名称后再保存。");
      return;
    }
    if (form.endSection < form.startSection) {
      setFeedbackTone("error");
      setFeedback("结束节次不能早于起始节次。");
      return;
    }

    const weeks = parseWeeksExpression(form.weeksText);
    if (weeks.length === 0) {
      setFeedbackTone("error");
      setFeedback("请输入有效的上课周次（如 1-16、1-16周(单) 或 1,3,5）。");
      return;
    }

    setSubmitting(true);
    try {
      const res = await upsertCourse({
        id: form.id,
        name: form.name.trim(),
        weekday: form.weekday,
        startSection: form.startSection,
        endSection: form.endSection,
        campus: form.campus.trim() || null,
        location: form.location.trim() || null,
        teacher: form.teacher.trim() || null,
        courseMark: form.courseMark || null,
        weeks,
        note: form.note.trim() || null,
      });
      if (!mountedRef.current) return;
      setFeedbackTone(res.ok ? "info" : "error");
      setFeedback(res.message);
      if (res.ok) {
        invalidateMemorySnapshot("schedule.snapshot");
        setForm(INITIAL_FORM);
        await reloadSchedule();
      }
    } finally {
      if (mountedRef.current) {
        setSubmitting(false);
      }
    }
  };

  const handleConfirmDelete = async () => {
    const target = confirmDeleteCourse;
    if (!target || deletingCourseId) return;
    setDeletingCourseId(target.id);
    try {
      const res = await deleteCourse(target.id);
      if (!mountedRef.current) return;
      setFeedbackTone(res.ok ? "info" : "error");
      setFeedback(res.message);
      if (res.ok) {
        invalidateMemorySnapshot("schedule.snapshot");
        if (form.id === target.id) {
          setForm(INITIAL_FORM);
        }
        setConfirmDeleteCourse(null);
        await reloadSchedule();
      } else {
        setConfirmDeleteCourse(null);
      }
    } finally {
      if (mountedRef.current) {
        setDeletingCourseId(null);
      }
    }
  };

  const handleSync = async () => {
    setSyncing(true);
    try {
      const res = await syncSchedule({
        academicYear: settings.academicYear,
        termCode: settings.termCode,
      });
      if (!mountedRef.current) return;
      if (res.data) {
        invalidateMemorySnapshot("schedule.snapshot");
        setCourses(res.data.courses);
        setUnscheduledCourses(res.data.unscheduledCourses);
      } else if (res.ok) {
        invalidateMemorySnapshot("schedule.snapshot");
      }
      setFeedbackTone(res.ok ? "info" : "error");
      setFeedback(res.message);
    } finally {
      if (mountedRef.current) {
        setSyncing(false);
      }
    }
  };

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
    <div className="schedule-editor">
      <div className="subpage-topbar">
        <button type="button" className="subpage-topbar__back" onClick={onBack}>
          <ArrowLeft size={18} strokeWidth={1.9} aria-hidden="true" />
          <span>返回功能</span>
        </button>

        <button
          type="button"
          className="btn-secondary"
          onClick={handleSync}
          disabled={syncing || savingSettings}
        >
          <RefreshCw size={15} strokeWidth={1.8} aria-hidden="true" />
          <span>{syncing ? "同步中" : "同步教务课表"}</span>
        </button>
      </div>

      <header className="page-header">
        <div>
          <h1 className="page-header__title">课程表设置</h1>
          <p className="page-header__subtitle">
            配置学期周次、显示偏好、节次时间与本地课程；修改后立即生效
          </p>
        </div>
      </header>

      <FloatingNotice
        message={feedback}
        tone={feedbackTone}
        onClose={() => setFeedback(null)}
      />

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
                开学到现在几周，便于我们确定单双周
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
              <span className="setting-row__desc">
                请选择本学期总共多少周
              </span>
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
                如果周末有课程，可打开该设置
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
              <span className="setting-row__desc">
                开启后单双周课程都可以看见
              </span>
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
                设置课程节数（上午 {settings.morningSections} · 下午{" "}
                {settings.afternoonSections} · 晚上 {settings.eveningSections}）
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
                调整每节课上下课时间，日视图与周视图同步生效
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
              <span className="setting-row__desc">
                周日也可以作为一周的起始
              </span>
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
            <span>教务同步学年学期</span>
          </div>
          <div className="schedule-form__row-2">
            <label className="schedule-form__field">
              <span className="schedule-form__label">学年（xnm）</span>
              <select
                className="schedule-form__input tabular"
                value={settings.academicYear ?? ""}
                onChange={(e) =>
                  void persistSettings({
                    ...settings,
                    academicYear: e.target.value || null,
                  })
                }
              >
                <option value="">默认当前学年</option>
                {yearOptions.map((y) => (
                  <option key={y} value={String(y)}>
                    {y}-{y + 1} 学年
                  </option>
                ))}
              </select>
            </label>

            <label className="schedule-form__field">
              <span className="schedule-form__label">学期（xqm）</span>
              <select
                className="schedule-form__input"
                value={settings.termCode ?? ""}
                onChange={(e) =>
                  void persistSettings({
                    ...settings,
                    termCode: (e.target.value || null) as AcademicTermCode | null,
                  })
                }
              >
                <option value="">默认当前学期</option>
                {TERM_CODE_OPTIONS.map((term) => (
                  <option key={term.code} value={term.code}>
                    {term.label}（代码 {term.code}）
                  </option>
                ))}
              </select>
            </label>
          </div>
        </div>
      </section>

      <div className="schedule-editor__layout">
        <section className="schedule-editor__panel" aria-label="已录入课程列表">
          <div className="schedule-editor__panel-head">
            <h2 className="schedule-editor__panel-title">当前课程清单</h2>
            <span className="schedule-editor__count tabular">
              {courses.length > 0 ? `${courses.length} 门` : "-- 门"}
            </span>
          </div>

          {courses.length === 0 ? (
            <div className="schedule-editor__empty">
              <p className="schedule-editor__empty-title">暂无课程记录</p>
              <p className="schedule-editor__empty-desc">
                后端尚未返回课程数据。你可以在右侧手工录入课程，或先在个人中心授权智慧门户。
              </p>
              <button
                type="button"
                className="btn-secondary"
                onClick={onOpenAccountCenter}
              >
                前往个人中心授权
              </button>
            </div>
          ) : (
            <ul className="schedule-editor__list">
              {courses.map((course) => (
                <li key={course.id} className="schedule-editor__item">
                  <div>
                    <div className="schedule-editor__item-name">
                      {course.courseMark ? `${course.courseMark} ` : ""}
                      {course.name}
                    </div>
                    <div className="schedule-editor__item-meta tabular">
                      <span>{WEEKDAY_FULL_LABELS[course.weekday - 1]}</span>
                      <span>
                        第 {course.startSection}-{course.endSection} 节
                      </span>
                      <span>
                        {[course.campus, course.location].filter(Boolean).join(" ") ||
                          "地点 --"}
                      </span>
                      {course.weeksText && <span>{course.weeksText}</span>}
                      {course.credits && <span>{course.credits} 学分</span>}
                    </div>
                  </div>
                  <div className="schedule-editor__item-actions">
                    <button
                      type="button"
                      className="btn-ghost"
                      onClick={() =>
                        setForm({
                          id: course.id,
                          name: course.name,
                          weekday: course.weekday,
                          startSection: course.startSection,
                          endSection: course.endSection,
                          campus: course.campus ?? "",
                          location: course.location ?? "",
                          teacher: course.teacher ?? "",
                          courseMark: course.courseMark ?? "",
                          weeksText: course.weeks.join(","),
                          note: course.note ?? "",
                        })
                      }
                    >
                      编辑
                    </button>
                    <button
                      type="button"
                      className="btn-ghost"
                      disabled={deletingCourseId === course.id}
                      onClick={() => setConfirmDeleteCourse(course)}
                      aria-label={`删除 ${course.name}`}
                    >
                      <Trash2 size={15} strokeWidth={1.8} />
                    </button>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </section>

        <section className="schedule-editor__panel" aria-label="编辑课程表单">
          <div className="schedule-editor__panel-head">
            <h2 className="schedule-editor__panel-title">
              {form.id ? "修改课程" : "新增本地课程"}
            </h2>
            {form.id && (
              <button
                type="button"
                className="btn-ghost"
                onClick={() => setForm(INITIAL_FORM)}
              >
                取消编辑
              </button>
            )}
          </div>

          <form className="schedule-form" onSubmit={handleSubmitCourse}>
            <div className="schedule-form__row-2">
              <label className="schedule-form__field">
                <span className="schedule-form__label">课程名称</span>
                <input
                  type="text"
                  className="schedule-form__input"
                  placeholder="输入课程全称"
                  value={form.name}
                  onChange={(e) =>
                    setForm((prev) => ({ ...prev, name: e.target.value }))
                  }
                  required
                />
              </label>

              <label className="schedule-form__field">
                <span className="schedule-form__label">课程类型标记</span>
                <select
                  className="schedule-form__input"
                  value={form.courseMark}
                  onChange={(e) =>
                    setForm((prev) => ({ ...prev, courseMark: e.target.value }))
                  }
                >
                  {COURSE_MARK_OPTIONS.map((opt) => (
                    <option key={opt.value} value={opt.value}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              </label>
            </div>

            <div className="schedule-form__row-3">
              <label className="schedule-form__field">
                <span className="schedule-form__label">星期</span>
                <select
                  className="schedule-form__input"
                  value={form.weekday}
                  onChange={(e) =>
                    setForm((prev) => ({
                      ...prev,
                      weekday: Number(e.target.value),
                    }))
                  }
                >
                  {WEEKDAY_FULL_LABELS.map((label, idx) => (
                    <option key={label} value={idx + 1}>
                      {label}
                    </option>
                  ))}
                </select>
              </label>

              <label className="schedule-form__field">
                <span className="schedule-form__label">起始节次</span>
                <select
                  className="schedule-form__input tabular"
                  value={form.startSection}
                  onChange={(e) => {
                    const start = Number(e.target.value);
                    setForm((prev) => ({
                      ...prev,
                      startSection: start,
                      endSection: Math.max(start, prev.endSection),
                    }));
                  }}
                >
                  {Array.from(
                    { length: Math.max(12, totalSections) },
                    (_, idx) => idx + 1
                  ).map((sec) => (
                    <option key={sec} value={sec}>
                      第 {sec} 节
                    </option>
                  ))}
                </select>
              </label>

              <label className="schedule-form__field">
                <span className="schedule-form__label">结束节次</span>
                <select
                  className="schedule-form__input tabular"
                  value={form.endSection}
                  onChange={(e) =>
                    setForm((prev) => ({
                      ...prev,
                      endSection: Number(e.target.value),
                    }))
                  }
                >
                  {Array.from(
                    { length: Math.max(12, totalSections) },
                    (_, idx) => idx + 1
                  ).map((sec) => (
                    <option key={sec} value={sec}>
                      第 {sec} 节
                    </option>
                  ))}
                </select>
              </label>
            </div>

            <div className="schedule-form__row-3">
              <label className="schedule-form__field">
                <span className="schedule-form__label">校区（选填）</span>
                <input
                  type="text"
                  className="schedule-form__input"
                  placeholder="例如 北校区"
                  value={form.campus}
                  onChange={(e) =>
                    setForm((prev) => ({ ...prev, campus: e.target.value }))
                  }
                />
              </label>

              <label className="schedule-form__field">
                <span className="schedule-form__label">上课地点</span>
                <input
                  type="text"
                  className="schedule-form__input"
                  placeholder="教学楼与教室号（选填）"
                  value={form.location}
                  onChange={(e) =>
                    setForm((prev) => ({ ...prev, location: e.target.value }))
                  }
                />
              </label>

              <label className="schedule-form__field">
                <span className="schedule-form__label">授课教师</span>
                <input
                  type="text"
                  className="schedule-form__input"
                  placeholder="教师姓名（选填）"
                  value={form.teacher}
                  onChange={(e) =>
                    setForm((prev) => ({ ...prev, teacher: e.target.value }))
                  }
                />
              </label>
            </div>

            <label className="schedule-form__field">
              <span className="schedule-form__label">生效周次</span>
              <input
                type="text"
                className="schedule-form__input tabular"
                placeholder="例如 1-16 或 2-5,7-12"
                value={form.weeksText}
                onChange={(e) =>
                  setForm((prev) => ({ ...prev, weeksText: e.target.value }))
                }
              />
            </label>

            <label className="schedule-form__field">
              <span className="schedule-form__label">备注</span>
              <textarea
                className="schedule-form__input schedule-form__textarea"
                rows={2}
                placeholder="补充说明（选填）"
                value={form.note}
                onChange={(e) =>
                  setForm((prev) => ({ ...prev, note: e.target.value }))
                }
              />
            </label>

            <div className="schedule-form__footer">
              <button
                type="submit"
                className="btn-primary"
                disabled={submitting}
              >
                {submitting ? "保存中" : "保存课程"}
              </button>
              <button
                type="button"
                className="btn-secondary"
                onClick={() => setForm(INITIAL_FORM)}
              >
                重置表单
              </button>
            </div>
          </form>
        </section>
      </div>

      <section
        className="schedule-editor__panel"
        aria-label="未排课与实践课程"
        data-testid="schedule-unscheduled-section"
      >
        <button
          type="button"
          className="schedule-collapse-head"
          aria-expanded={unscheduledOpen}
          onClick={() => setUnscheduledOpen((prev) => !prev)}
        >
          <div className="schedule-collapse-head__text">
            <h2 className="schedule-editor__panel-title">未排课 / 实践课程</h2>
            <span className="schedule-editor__count tabular">
              {unscheduledCourses.length > 0
                ? `${unscheduledCourses.length} 门`
                : "-- 门"}
            </span>
          </div>
          {unscheduledOpen ? (
            <ChevronUp size={18} strokeWidth={1.8} aria-hidden="true" />
          ) : (
            <ChevronDown size={18} strokeWidth={1.8} aria-hidden="true" />
          )}
        </button>

        {unscheduledOpen &&
          (unscheduledCourses.length === 0 ? (
            <div className="schedule-editor__empty">
              <p className="schedule-editor__empty-title">暂无未排课或实践课程</p>
              <p className="schedule-editor__empty-desc">
                教务课表接口中的 sjkList（无固定星期节次的实践/其它课程）同步后会集中展示在此，不占用网格。
              </p>
            </div>
          ) : (
            <ul className="schedule-editor__list">
              {unscheduledCourses.map((item) => (
                <li key={item.id} className="schedule-editor__item">
                  <div>
                    <div className="schedule-editor__item-name">{item.name}</div>
                    <div className="schedule-editor__item-meta tabular">
                      <span>{item.teacher ?? "教师 --"}</span>
                      <span>{item.weeksText ?? "周次 --"}</span>
                      {item.credits && <span>{item.credits} 学分</span>}
                      {item.campus && <span>{item.campus}</span>}
                      {item.category && <span>{item.category}</span>}
                    </div>
                    {item.description && (
                      <p className="schedule-editor__item-desc">
                        {item.description}
                      </p>
                    )}
                  </div>
                </li>
              ))}
            </ul>
          ))}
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
        description="开学到现在几周，便于我们确定单双周"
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
      <ModalSheet
        open={Boolean(confirmDeleteCourse)}
        onClose={() => {
          if (!deletingCourseId) setConfirmDeleteCourse(null);
        }}
        disableDismiss={Boolean(deletingCourseId)}
        ariaLabel="确认删除课程"
        panelTestId="schedule-delete-confirm-modal"
        variant="sheet"
      >
        <h2 className="schedule-sheet__title">删除课程</h2>
        <p className="schedule-sheet__hint">
          {confirmDeleteCourse
            ? `确定要从本地课表中删除「${confirmDeleteCourse.name}」吗？此操作无法撤销。`
            : ""}
        </p>
        <div className="schedule-sheet__actions">
          <button
            type="button"
            className="schedule-sheet__btn schedule-sheet__btn--cancel"
            disabled={Boolean(deletingCourseId)}
            onClick={() => setConfirmDeleteCourse(null)}
          >
            取消
          </button>
          <button
            type="button"
            className="schedule-sheet__btn schedule-sheet__btn--danger"
            disabled={Boolean(deletingCourseId)}
            data-testid="schedule-delete-confirm-btn"
            onClick={() => void handleConfirmDelete()}
          >
            <AlertTriangle size={16} strokeWidth={1.9} aria-hidden="true" />
            {deletingCourseId ? "删除中..." : "确认删除"}
          </button>
        </div>
      </ModalSheet>
    </div>
  );
}
