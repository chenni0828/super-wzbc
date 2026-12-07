import { useEffect, useState, type FormEvent } from "react";
import { ArrowLeft, ChevronDown, ChevronUp, RefreshCw, Trash2 } from "lucide-react";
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
  isMondayIsoDate,
  toIsoDate,
} from "./dateUtils";
import {
  TERM_CODE_OPTIONS,
  type AcademicTermCode,
  type CourseItem,
  type ScheduleSettings,
  type UnscheduledCourseItem,
} from "./types";
import "./ScheduleEditorPage.css";

interface ScheduleEditorPageProps {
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

function parseWeeksExpression(raw: string): number[] {
  const result = new Set<number>();
  for (const segment of raw.split(/[,，\s]+/)) {
    const token = segment.trim();
    if (!token) continue;
    if (token.includes("-")) {
      const [startStr, endStr] = token.split("-");
      const start = Number(startStr);
      const end = Number(endStr);
      if (
        Number.isInteger(start) &&
        Number.isInteger(end) &&
        start > 0 &&
        end >= start
      ) {
        for (let week = start; week <= Math.min(end, 30); week += 1) {
          result.add(week);
        }
      }
    } else {
      const num = Number(token);
      if (Number.isInteger(num) && num > 0 && num <= 30) {
        result.add(num);
      }
    }
  }
  return Array.from(result).sort((a, b) => a - b);
}

export function ScheduleEditorPage({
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
  const [currentWeekInput, setCurrentWeekInput] = useState("");
  const [savingSettings, setSavingSettings] = useState(false);

  const [form, setForm] = useState<CourseFormState>(INITIAL_FORM);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [syncing, setSyncing] = useState(false);

  const reloadSchedule = async () => {
    const snapRes = await getScheduleSnapshot({
      view: "week",
      anchorDate: toIsoDate(new Date()),
    });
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
      setCourses(snapRes.data?.courses ?? []);
      setUnscheduledCourses(snapRes.data?.unscheduledCourses ?? []);
      if (settingsRes.data) {
        setSettings(settingsRes.data);
        setCurrentWeekInput(
          settingsRes.data.currentWeekOverride != null
            ? String(settingsRes.data.currentWeekOverride)
            : ""
        );
      }
    });
    return () => {
      active = false;
    };
  }, []);

  const handleSaveSettings = async (event: FormEvent) => {
    event.preventDefault();
    if (
      settings.semesterStartDate &&
      !isMondayIsoDate(settings.semesterStartDate)
    ) {
      setFeedback("所选第 1 周起始日期不是周一，请确认是否为学期第 1 周周一。");
      return;
    }

    const overrideNum =
      currentWeekInput.trim() === "" ? null : Number(currentWeekInput.trim());
    if (
      overrideNum != null &&
      (!Number.isInteger(overrideNum) ||
        overrideNum < 1 ||
        overrideNum > settings.totalWeeks)
    ) {
      setFeedback(`手动修正当前周需为 1 到 ${settings.totalWeeks} 的整数。`);
      return;
    }

    setSavingSettings(true);
    const res = await saveScheduleSettings({
      ...settings,
      currentWeekOverride: overrideNum,
    });
    setSavingSettings(false);
    if (res.ok && res.data) {
      setSettings(res.data);
      await reloadSchedule();
    }
    setFeedback(res.message);
  };

  const handleSubmitCourse = async (event: FormEvent) => {
    event.preventDefault();
    if (!form.name.trim()) {
      setFeedback("请填写课程名称后再保存。");
      return;
    }
    if (form.endSection < form.startSection) {
      setFeedback("结束节次不能早于起始节次。");
      return;
    }

    setSubmitting(true);
    const weeks = parseWeeksExpression(form.weeksText);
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
      weeks: weeks.length > 0 ? weeks : [1],
      note: form.note.trim() || null,
    });
    setSubmitting(false);
    if (res.ok) {
      setForm(INITIAL_FORM);
      await reloadSchedule();
    }
    setFeedback(res.message);
  };

  const handleDelete = async (courseId: string) => {
    const res = await deleteCourse(courseId);
    if (res.ok) {
      await reloadSchedule();
    }
    setFeedback(res.message);
  };

  const handleSync = async () => {
    setSyncing(true);
    const res = await syncSchedule({
      academicYear: settings.academicYear,
      termCode: settings.termCode,
    });
    setSyncing(false);
    if (res.data) {
      setCourses(res.data.courses);
      setUnscheduledCourses(res.data.unscheduledCourses);
    }
    setFeedback(res.message);
  };

  const currentYear = new Date().getFullYear();
  const yearOptions = [currentYear + 1, currentYear, currentYear - 1, currentYear - 2];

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
          disabled={syncing}
        >
          <RefreshCw size={15} strokeWidth={1.8} aria-hidden="true" />
          <span>{syncing ? "同步中" : "同步教务课表"}</span>
        </button>
      </div>

      <header className="page-header">
        <div>
          <h1 className="page-header__title">课表管理</h1>
          <p className="page-header__subtitle">
            初始化当前学期时间轴（教务接口不提供开学日期与当前周），并管理课程与未排课实践课
          </p>
        </div>
      </header>

      {feedback && (
        <div className="feedback-banner" role="status">
          <span>{feedback}</span>
          <button
            type="button"
            className="feedback-banner__close"
            onClick={() => setFeedback(null)}
          >
            关闭
          </button>
        </div>
      )}

      <section
        className="schedule-editor__panel"
        aria-label="学期时间轴初始化"
        data-testid="schedule-timeline-settings"
      >
        <div className="schedule-editor__panel-head">
          <div>
            <h2 className="schedule-editor__panel-title">学期时间轴设置</h2>
            <p className="schedule-editor__panel-desc">
              用于计算当前周次与过滤非本周课程；修改后立即生效，无需重复请求教务系统
            </p>
          </div>
        </div>

        <form className="schedule-form" onSubmit={handleSaveSettings}>
          <div className="schedule-form__row-3">
            <label className="schedule-form__field">
              <span className="schedule-form__label">学年（xnm）</span>
              <select
                className="schedule-form__input tabular"
                value={settings.academicYear ?? ""}
                onChange={(e) =>
                  setSettings((prev) => ({
                    ...prev,
                    academicYear: e.target.value || null,
                  }))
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
                  setSettings((prev) => ({
                    ...prev,
                    termCode: (e.target.value || null) as AcademicTermCode | null,
                  }))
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

            <label className="schedule-form__field">
              <span className="schedule-form__label">第 1 周周一日期</span>
              <input
                type="date"
                className="schedule-form__input tabular"
                value={settings.semesterStartDate ?? ""}
                onChange={(e) =>
                  setSettings((prev) => ({
                    ...prev,
                    semesterStartDate: e.target.value || null,
                  }))
                }
              />
            </label>
          </div>

          <div className="schedule-form__row-3">
            <label className="schedule-form__field">
              <span className="schedule-form__label">学期总周数（1-30）</span>
              <input
                type="number"
                min={1}
                max={30}
                className="schedule-form__input tabular"
                value={settings.totalWeeks}
                onChange={(e) =>
                  setSettings((prev) => ({
                    ...prev,
                    totalWeeks: Number(e.target.value) || 18,
                  }))
                }
              />
            </label>

            <label className="schedule-form__field">
              <span className="schedule-form__label">手动修正当前周（留空自动计算）</span>
              <input
                type="number"
                min={1}
                max={settings.totalWeeks}
                className="schedule-form__input tabular"
                placeholder="自动由起始日期推算"
                value={currentWeekInput}
                onChange={(e) => setCurrentWeekInput(e.target.value)}
              />
            </label>

            <label className="schedule-form__field">
              <span className="schedule-form__label">最大节次（1-20）</span>
              <input
                type="number"
                min={1}
                max={20}
                className="schedule-form__input tabular"
                value={settings.maxSections}
                onChange={(e) =>
                  setSettings((prev) => ({
                    ...prev,
                    maxSections: Number(e.target.value) || 12,
                  }))
                }
              />
            </label>
          </div>

          <div className="schedule-form__footer">
            <button
              type="submit"
              className="btn-primary"
              disabled={savingSettings}
            >
              {savingSettings ? "保存中" : "保存学期设置"}
            </button>
          </div>
        </form>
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
                      onClick={() => handleDelete(course.id)}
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
                    setForm((prev) => ({ ...prev, weekday: Number(e.target.value) }))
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
                    { length: Math.max(12, settings.maxSections) },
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
                    { length: Math.max(12, settings.maxSections) },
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
                onChange={(e) => setForm((prev) => ({ ...prev, note: e.target.value }))}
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
    </div>
  );
}
