import { useEffect, useState, type FormEvent } from "react";
import { ChevronDown, ChevronUp, X } from "lucide-react";
import { useViewportMode } from "../../platform/viewport";
import { ModalSheet } from "../../shared/ModalSheet";
import { SelectField } from "../../shared/SelectField";
import { upsertCourse } from "./api";
import { WEEKDAY_SHORT_LABELS } from "./dateUtils";
import type { CourseItem } from "./types";

export const COURSE_MARK_OPTIONS = [
  { value: "", label: "无标记" },
  { value: "★", label: "★ 讲课" },
  { value: "☆", label: "☆ 实验" },
  { value: "〇", label: "〇 课外" },
  { value: "■", label: "■ 实践" },
  { value: "◆", label: "◆ 上机" },
] as const;

export type WeekParity = "all" | "odd" | "even";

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

function buildStructuredWeeks(
  startWeek: number,
  endWeek: number,
  parity: WeekParity
): number[] {
  if (
    !Number.isInteger(startWeek) ||
    !Number.isInteger(endWeek) ||
    startWeek < 1 ||
    endWeek < startWeek ||
    endWeek > 30
  ) {
    return [];
  }
  const result: number[] = [];
  for (let w = startWeek; w <= endWeek; w++) {
    if (parity === "odd" && w % 2 === 0) continue;
    if (parity === "even" && w % 2 !== 0) continue;
    result.push(w);
  }
  return result;
}

function detectStructuredWeeks(
  weeks: number[]
): { startWeek: number; endWeek: number; parity: WeekParity } | null {
  if (weeks.length === 0) return null;
  const sorted = Array.from(new Set(weeks)).sort((a, b) => a - b);
  const startWeek = sorted[0];
  const endWeek = sorted[sorted.length - 1];
  for (const parity of ["all", "odd", "even"] as const) {
    const candidate = buildStructuredWeeks(startWeek, endWeek, parity);
    if (
      candidate.length === sorted.length &&
      candidate.every((v, idx) => v === sorted[idx])
    ) {
      return { startWeek, endWeek, parity };
    }
  }
  return null;
}

function formatStructuredExpression(
  startWeek: number,
  endWeek: number,
  parity: WeekParity
): string {
  const base = startWeek === endWeek ? `${startWeek}` : `${startWeek}-${endWeek}`;
  if (parity === "odd") return `${base}周(单)`;
  if (parity === "even") return `${base}周(双)`;
  return base;
}

function formatCompactWeeksExpression(weeks: number[]): string {
  const sorted = Array.from(
    new Set(weeks.filter((w) => Number.isInteger(w) && w >= 1))
  ).sort((a, b) => a - b);
  if (sorted.length === 0) return "";
  const segments: string[] = [];
  let start = sorted[0];
  let prev = sorted[0];
  for (let i = 1; i < sorted.length; i += 1) {
    const cur = sorted[i];
    if (cur === prev + 1) {
      prev = cur;
    } else {
      segments.push(start === prev ? `${start}` : `${start}-${prev}`);
      start = cur;
      prev = cur;
    }
  }
  segments.push(start === prev ? `${start}` : `${start}-${prev}`);
  return segments.join(",");
}

interface CourseFormModalProps {
  open: boolean;
  editingCourse: CourseItem | null;
  totalSections: number;
  totalWeeks: number;
  onClose: () => void;
  onSaved: (message: string) => void;
}

export function CourseFormModal({
  open,
  editingCourse,
  totalSections,
  totalWeeks,
  onClose,
  onSaved,
}: CourseFormModalProps) {
  const viewport = useViewportMode();
  const maxSection = Math.max(12, totalSections);
  const maxWeek = Math.max(16, Math.min(30, totalWeeks || 20));

  const [name, setName] = useState("");
  const [weekday, setWeekday] = useState(1);
  const [startSection, setStartSection] = useState(1);
  const [endSection, setEndSection] = useState(2);
  const [location, setLocation] = useState("");

  const [weekStart, setWeekStart] = useState(1);
  const [weekEnd, setWeekEnd] = useState(Math.min(16, maxWeek));
  const [weekParity, setWeekParity] = useState<WeekParity>("all");
  const [advancedWeeks, setAdvancedWeeks] = useState(false);
  const [weeksText, setWeeksText] = useState("1-16");

  const [moreOpen, setMoreOpen] = useState(false);
  const [courseMark, setCourseMark] = useState("");
  const [campus, setCampus] = useState("");
  const [teacher, setTeacher] = useState("");
  const [note, setNote] = useState("");

  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    if (!open) return;
    setError(null);
    setSubmitting(false);

    if (editingCourse) {
      setName(editingCourse.name);
      setWeekday(editingCourse.weekday);
      setStartSection(editingCourse.startSection);
      setEndSection(editingCourse.endSection);
      setLocation(editingCourse.location ?? "");
      setCourseMark(editingCourse.courseMark ?? "");
      setCampus(editingCourse.campus ?? "");
      setTeacher(editingCourse.teacher ?? "");
      setNote(editingCourse.note ?? "");
      setMoreOpen(false);

      const detected = detectStructuredWeeks(editingCourse.weeks);
      if (detected) {
        setWeekStart(detected.startWeek);
        setWeekEnd(detected.endWeek);
        setWeekParity(detected.parity);
        setWeeksText(
          formatStructuredExpression(
            detected.startWeek,
            detected.endWeek,
            detected.parity
          )
        );
        setAdvancedWeeks(false);
      } else {
        setWeekStart(1);
        setWeekEnd(Math.min(16, maxWeek));
        setWeekParity("all");
        setWeeksText(formatCompactWeeksExpression(editingCourse.weeks) || "1-16");
        setAdvancedWeeks(true);
      }
    } else {
      const defaultEnd = Math.min(16, maxWeek);
      setName("");
      setWeekday(1);
      setStartSection(1);
      setEndSection(2);
      setLocation("");
      setWeekStart(1);
      setWeekEnd(defaultEnd);
      setWeekParity("all");
      setWeeksText(`1-${defaultEnd}`);
      setAdvancedWeeks(false);
      setCourseMark("");
      setCampus("");
      setTeacher("");
      setNote("");
      setMoreOpen(false);
    }
  }, [open, editingCourse, maxWeek]);

  const extraFilledCount = [courseMark, campus, teacher, note].filter((v) =>
    Boolean(v.trim())
  ).length;

  const handleToggleAdvanced = () => {
    if (!advancedWeeks) {
      setError(null);
      setWeeksText(formatStructuredExpression(weekStart, weekEnd, weekParity));
      setAdvancedWeeks(true);
    } else {
      const parsed = parseWeeksExpression(weeksText);
      if (parsed.length === 0) {
        setError("当前周次格式无效，请修正为有效表达式后再切换常规模式。");
        return;
      }
      const detected = detectStructuredWeeks(parsed);
      if (!detected) {
        setError(
          "当前周次包含离散或多段范围，常规模式无法表达，请继续在高级模式编辑。"
        );
        return;
      }
      setError(null);
      setWeekStart(detected.startWeek);
      setWeekEnd(detected.endWeek);
      setWeekParity(detected.parity);
      setAdvancedWeeks(false);
    }
  };

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    setError(null);

    if (!name.trim()) {
      setError("请填写课程名称。");
      return;
    }
    if (endSection < startSection) {
      setError("结束节次不能早于起始节次。");
      return;
    }

    const weeks = advancedWeeks
      ? parseWeeksExpression(weeksText)
      : buildStructuredWeeks(weekStart, weekEnd, weekParity);

    if (weeks.length === 0) {
      setError(
        advancedWeeks
          ? "请输入有效的上课周次（如 1-16、1-16周(单) 或 1,3,5）。"
          : "请检查起止周范围与单双周设置。"
      );
      return;
    }

    setSubmitting(true);
    try {
      const res = await upsertCourse({
        id: editingCourse?.id ?? null,
        name: name.trim(),
        weekday,
        startSection,
        endSection,
        campus: campus.trim() || null,
        location: location.trim() || null,
        teacher: teacher.trim() || null,
        courseMark: courseMark || null,
        weeks,
        note: note.trim() || null,
      });
      if (!res.ok) {
        setError(res.message || "保存课程失败");
        return;
      }
      onSaved(res.message || (editingCourse ? "课程已更新" : "课程已添加"));
    } finally {
      setSubmitting(false);
    }
  };

  const sectionOptions = Array.from({ length: maxSection }, (_, idx) => idx + 1);
  const weekOptions = Array.from({ length: 30 }, (_, idx) => idx + 1);

  return (
    <ModalSheet
      open={open}
      onClose={() => {
        if (!submitting) onClose();
      }}
      disableDismiss={submitting}
      labelledBy="course-form-modal-title"
      panelTestId="course-form-modal"
      variant={viewport === "mobile" ? "sheet" : "dialog"}
      panelClassName="course-form-modal"
    >
      <div className="shared-modal__head">
        <div className="shared-modal__head-text">
          <h2 id="course-form-modal-title" className="shared-modal__title">
            {editingCourse ? "编辑课程" : "新增课程"}
          </h2>
        </div>
        <button
          type="button"
          className="shared-modal__close"
          onClick={onClose}
          disabled={submitting}
          aria-label="关闭"
        >
          <X size={18} strokeWidth={2} aria-hidden="true" />
        </button>
      </div>

      <form
        className="course-form-modal__form"
        onSubmit={handleSubmit}
        noValidate
      >
        <div className="shared-modal__scroll course-form-modal__body">
          {error && (
            <div className="feedback-banner feedback-banner--error" role="alert">
              <span>{error}</span>
            </div>
          )}

          {/* 1. 课程名称（必填） */}
          <label className="schedule-form__field">
            <span className="schedule-form__label">课程名称</span>
            <input
              type="text"
              className="schedule-form__input"
              placeholder="输入课程名称"
              value={name}
              onChange={(e) => setName(e.target.value)}
              data-testid="course-form-name"
              required
            />
          </label>

          {/* 2. 星期（7 胶囊横排） */}
          <div className="schedule-form__field">
            <span className="schedule-form__label">星期</span>
            <div
              className="course-weekday-pills"
              role="radiogroup"
              aria-label="选择星期"
            >
              {WEEKDAY_SHORT_LABELS.map((label, idx) => {
                const value = idx + 1;
                const active = weekday === value;
                return (
                  <button
                    key={value}
                    type="button"
                    role="radio"
                    aria-checked={active}
                    className={`course-weekday-pill${active ? " is-active" : ""}`}
                    onClick={() => setWeekday(value)}
                    data-testid={`course-weekday-${value}`}
                  >
                    {label}
                  </button>
                );
              })}
            </div>
          </div>

          {/* 3. 节次区间（合并为单个区间选择器） */}
          <div className="schedule-form__field">
            <span className="schedule-form__label">节次</span>
            <div className="course-range-field tabular">
              <span className="course-range-field__text">第</span>
              <SelectField
                size="sm"
                className="tabular"
                ariaLabel="起始节次"
                value={String(startSection)}
                options={sectionOptions.map((sec) => ({
                  value: String(sec),
                  label: String(sec),
                }))}
                onChange={(nextVal) => {
                  const start = Number(nextVal);
                  setStartSection(start);
                  if (endSection < start) setEndSection(start);
                }}
                testId="course-start-section"
              />
              <span className="course-range-field__sep">–</span>
              <SelectField
                size="sm"
                className="tabular"
                ariaLabel="结束节次"
                value={String(endSection)}
                options={sectionOptions
                  .filter((sec) => sec >= startSection)
                  .map((sec) => ({
                    value: String(sec),
                    label: String(sec),
                  }))}
                onChange={(nextVal) => setEndSection(Number(nextVal))}
                testId="course-end-section"
              />
              <span className="course-range-field__text">节</span>
            </div>
          </div>

          {/* 4. 生效周次（结构化为主 + 高级表达式降级入口） */}
          <div className="schedule-form__field">
            <div className="course-weeks-head">
              <span className="schedule-form__label">生效周次</span>
              <button
                type="button"
                className="course-weeks-mode-btn"
                onClick={handleToggleAdvanced}
                data-testid="course-weeks-advanced-toggle"
              >
                {advancedWeeks ? "切换常规" : "高级"}
              </button>
            </div>

            {advancedWeeks ? (
              <input
                type="text"
                className="schedule-form__input tabular"
                placeholder="例如 1-16、1-16周(单) 或 1,3,5"
                value={weeksText}
                onChange={(e) => setWeeksText(e.target.value)}
                data-testid="course-weeks-expression"
              />
            ) : (
              <div className="course-weeks-structured">
                <div className="course-range-field tabular">
                  <span className="course-range-field__text">第</span>
                  <SelectField
                    size="sm"
                    className="tabular"
                    ariaLabel="起始周"
                    value={String(weekStart)}
                    options={weekOptions.map((w) => ({
                      value: String(w),
                      label: String(w),
                    }))}
                    onChange={(nextVal) => {
                      const nextStart = Number(nextVal);
                      setWeekStart(nextStart);
                      if (weekEnd < nextStart) setWeekEnd(nextStart);
                    }}
                    testId="course-week-start"
                  />
                  <span className="course-range-field__sep">–</span>
                  <SelectField
                    size="sm"
                    className="tabular"
                    ariaLabel="结束周"
                    value={String(weekEnd)}
                    options={weekOptions
                      .filter((w) => w >= weekStart)
                      .map((w) => ({
                        value: String(w),
                        label: String(w),
                      }))}
                    onChange={(nextVal) => setWeekEnd(Number(nextVal))}
                    testId="course-week-end"
                  />
                  <span className="course-range-field__text">周</span>
                </div>

                <div
                  className="course-parity-pills"
                  role="radiogroup"
                  aria-label="单双周"
                >
                  {(
                    [
                      { id: "all", label: "全" },
                      { id: "odd", label: "单" },
                      { id: "even", label: "双" },
                    ] as const
                  ).map((opt) => (
                    <button
                      key={opt.id}
                      type="button"
                      role="radio"
                      aria-checked={weekParity === opt.id}
                      className={`course-parity-pill${weekParity === opt.id ? " is-active" : ""}`}
                      onClick={() => setWeekParity(opt.id)}
                      data-testid={`course-parity-${opt.id}`}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>
              </div>
            )}
          </div>

          {/* 上课地点（首屏选填） */}
          <label className="schedule-form__field">
            <span className="schedule-form__label">上课地点</span>
            <input
              type="text"
              className="schedule-form__input"
              placeholder="教学楼与教室号（选填）"
              value={location}
              onChange={(e) => setLocation(e.target.value)}
            />
          </label>

          {/* 更多选项（折叠低频选填字段） */}
          <div className="course-more-section">
            <button
              type="button"
              className="course-more-toggle"
              aria-expanded={moreOpen}
              onClick={() => setMoreOpen((prev) => !prev)}
              data-testid="course-form-more-toggle"
            >
              <span>
                更多选项
                {extraFilledCount > 0 ? `（已填 ${extraFilledCount} 项）` : ""}
              </span>
              {moreOpen ? (
                <ChevronUp size={16} strokeWidth={1.9} aria-hidden="true" />
              ) : (
                <ChevronDown size={16} strokeWidth={1.9} aria-hidden="true" />
              )}
            </button>

            {moreOpen && (
              <div className="course-more-fields">
                <div className="schedule-form__row-2">
                  <label className="schedule-form__field">
                    <span className="schedule-form__label">课程类型</span>
                    <SelectField
                      ariaLabel="课程类型"
                      value={courseMark}
                      options={COURSE_MARK_OPTIONS}
                      onChange={setCourseMark}
                    />
                  </label>

                  <label className="schedule-form__field">
                    <span className="schedule-form__label">校区</span>
                    <input
                      type="text"
                      className="schedule-form__input"
                      placeholder="例如 北校区"
                      value={campus}
                      onChange={(e) => setCampus(e.target.value)}
                    />
                  </label>
                </div>

                <label className="schedule-form__field">
                  <span className="schedule-form__label">授课教师</span>
                  <input
                    type="text"
                    className="schedule-form__input"
                    placeholder="教师姓名（选填）"
                    value={teacher}
                    onChange={(e) => setTeacher(e.target.value)}
                  />
                </label>

                <label className="schedule-form__field">
                  <span className="schedule-form__label">备注</span>
                  <textarea
                    className="schedule-form__input schedule-form__textarea"
                    rows={2}
                    placeholder="补充说明（选填）"
                    value={note}
                    onChange={(e) => setNote(e.target.value)}
                  />
                </label>
              </div>
            )}
          </div>
        </div>

        <div className="course-form-modal__footer">
          <button
            type="button"
            className="btn-secondary"
            disabled={submitting}
            onClick={onClose}
          >
            取消
          </button>
          <button
            type="submit"
            className="btn-primary"
            disabled={submitting}
            data-testid="course-form-submit"
          >
            {submitting ? "保存中" : "保存"}
          </button>
        </div>
      </form>
    </ModalSheet>
  );
}
