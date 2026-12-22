import { useEffect, useMemo, useState, type FormEvent } from "react";
import { ChevronDown, ChevronUp, ClipboardCheck, Pin, X } from "lucide-react";
import { useViewportMode } from "../../platform/viewport";
import { ModalSheet } from "../../shared/ModalSheet";
import { SelectField } from "../../shared/SelectField";
import { upsertCountdown } from "./api";
import {
  formatFullDateWithWeekday,
  parseIsoYmd,
  resolveCountdownMetrics,
} from "./dateUtils";
import {
  COUNTDOWN_CATEGORIES,
  COUNTDOWN_PRESETS,
  COUNTDOWN_REPEAT_OPTIONS,
  type CountdownCategory,
  type CountdownExamCandidate,
  type CountdownItem,
  type CountdownRepeatRule,
} from "./types";

interface CountdownFormModalProps {
  open: boolean;
  editingItem: CountdownItem | null;
  defaultCategory?: CountdownCategory;
  examCandidates: readonly CountdownExamCandidate[];
  existingExamRefs: ReadonlySet<string>;
  onClose: () => void;
  onSaved: (item: CountdownItem, message: string) => void;
}

export function CountdownFormModal({
  open,
  editingItem,
  defaultCategory = "study",
  examCandidates,
  existingExamRefs,
  onClose,
  onSaved,
}: CountdownFormModalProps) {
  const viewport = useViewportMode();

  const [title, setTitle] = useState("");
  const [targetDate, setTargetDate] = useState("");
  const [category, setCategory] = useState<CountdownCategory>(defaultCategory);
  const [isPinned, setIsPinned] = useState(false);

  const [moreOpen, setMoreOpen] = useState(false);
  const [repeatRule, setRepeatRule] = useState<CountdownRepeatRule>("none");
  const [startDate, setStartDate] = useState("");
  const [includeStartDay, setIncludeStartDay] = useState(false);
  const [note, setNote] = useState("");
  const [sourceExamRef, setSourceExamRef] = useState<string | null>(null);

  const [examPickerOpen, setExamPickerOpen] = useState(false);
  const [selectedExamKey, setSelectedExamKey] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    if (!open) return;
    setError(null);
    setSubmitting(false);
    setExamPickerOpen(false);
    setSelectedExamKey("");

    if (editingItem) {
      setTitle(editingItem.title);
      setTargetDate(editingItem.targetDate);
      setCategory(editingItem.category);
      setIsPinned(editingItem.isPinned);
      setRepeatRule(editingItem.repeatRule);
      setStartDate(editingItem.startDate ?? "");
      setIncludeStartDay(editingItem.includeStartDay);
      setNote(editingItem.note ?? "");
      setSourceExamRef(editingItem.sourceExamRef);
      setMoreOpen(false);
    } else {
      setTitle("");
      setTargetDate("");
      setCategory(defaultCategory);
      setIsPinned(false);
      setRepeatRule("none");
      setStartDate("");
      setIncludeStartDay(false);
      setNote("");
      setSourceExamRef(null);
      setMoreOpen(false);
    }
  }, [open, editingItem, defaultCategory]);

  const extraFilledCount = useMemo(() => {
    let count = 0;
    if (repeatRule !== "none") count += 1;
    if (startDate.trim()) count += 1;
    if (includeStartDay) count += 1;
    if (note.trim()) count += 1;
    return count;
  }, [repeatRule, startDate, includeStartDay, note]);

  const livePreview = useMemo(() => {
    if (!parseIsoYmd(targetDate)) return null;
    const metrics = resolveCountdownMetrics({
      targetDate,
      repeatRule,
      startDate: parseIsoYmd(startDate) ? startDate : null,
      includeStartDay,
      category,
    });
    const dateLine = formatFullDateWithWeekday(metrics.effectiveDate);
    if (metrics.phase === "today") {
      return `${dateLine} · ${metrics.leadPhrase}`;
    }
    const dayDesc =
      metrics.phase === "upcoming"
        ? `距离目标还有 ${metrics.displayDays} 天`
        : includeStartDay
          ? `已来到第 ${metrics.displayDays} 天`
          : `已经过去 ${metrics.displayDays} 天`;
    const extras = [metrics.occurrenceLabel, metrics.humanBreakdown].filter(Boolean);
    return [dateLine, dayDesc, ...extras].join(" · ");
  }, [targetDate, repeatRule, startDate, includeStartDay, category]);

  const availableExams = useMemo(
    () =>
      examCandidates.filter(
        (cand) => !existingExamRefs.has(cand.refKey) || cand.refKey === sourceExamRef
      ),
    [examCandidates, existingExamRefs, sourceExamRef]
  );

  const handleApplyPreset = (presetId: string) => {
    const preset = COUNTDOWN_PRESETS.find((p) => p.id === presetId);
    if (!preset) return;
    setError(null);
    setTitle(preset.title);
    setCategory(preset.category);
    setRepeatRule(preset.repeatRule);
    setSourceExamRef(null);
    if (preset.includeStartDay !== undefined) {
      setIncludeStartDay(preset.includeStartDay);
    }
  };

  const handlePickExam = (refKey: string) => {
    setSelectedExamKey(refKey);
    const exam = examCandidates.find((c) => c.refKey === refKey);
    if (!exam) return;
    setError(null);
    const suffix =
      exam.examName && !exam.courseName.includes(exam.examName)
        ? ` · ${exam.examName}`
        : "";
    setTitle(`${exam.courseName}${suffix}`.slice(0, 60));
    setTargetDate(exam.examDate);
    setCategory("study");
    setRepeatRule("none");
    setSourceExamRef(exam.refKey);
    if (exam.location && !note.trim()) {
      setNote(`考场：${exam.location}`);
    }
  };

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    setError(null);

    const trimmedTitle = title.trim();
    if (!trimmedTitle) {
      setError("请输入关键日子名称。");
      return;
    }
    if (trimmedTitle.length > 60) {
      setError("名称请控制在 60 个字以内。");
      return;
    }
    if (!parseIsoYmd(targetDate)) {
      setError("请选择有效的目标日期。");
      return;
    }
    const cleanStartDate = startDate.trim();
    if (cleanStartDate) {
      if (!parseIsoYmd(cleanStartDate)) {
        setError("起始日期格式无效。");
        return;
      }
      if (repeatRule === "none" && cleanStartDate > targetDate) {
        setError("起始日期不能晚于目标日期。");
        return;
      }
    }
    if (note.trim().length > 300) {
      setError("备注请控制在 300 个字以内。");
      return;
    }

    setSubmitting(true);
    try {
      const res = await upsertCountdown({
        id: editingItem?.id ?? null,
        title: trimmedTitle,
        targetDate,
        category,
        repeatRule,
        startDate: cleanStartDate || null,
        includeStartDay,
        isPinned,
        note: note.trim() || null,
        sourceExamRef,
      });
      if (!res.ok || !res.data) {
        setError(res.message || "保存失败，请稍后重试。");
        return;
      }
      onSaved(res.data, res.message || (editingItem ? "已更新关键日子" : "已添加关键日子"));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <ModalSheet
      open={open}
      onClose={() => {
        if (!submitting) onClose();
      }}
      disableDismiss={submitting}
      labelledBy="countdown-form-modal-title"
      panelTestId="countdown-form-modal"
      variant={viewport === "mobile" ? "sheet" : "dialog"}
      panelClassName="countdown-form-modal"
    >
      <div className="shared-modal__head">
        <div className="shared-modal__head-text">
          <h2 id="countdown-form-modal-title" className="shared-modal__title">
            {editingItem ? "编辑关键日子" : "添加关键日子"}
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
        className="countdown-form__wrapper"
        onSubmit={handleSubmit}
        noValidate
      >
        <div className="shared-modal__scroll countdown-form__body">
          {error && (
            <div className="feedback-banner feedback-banner--error" role="alert">
              <span>{error}</span>
            </div>
          )}

          {!editingItem && (
            <div className="countdown-presets">
              <div className="countdown-presets__head">
                <span className="countdown-form__label">快捷预设</span>
                {availableExams.length > 0 && (
                  <button
                    type="button"
                    className={`countdown-exam-trigger${examPickerOpen ? " is-active" : ""}`}
                    onClick={() => setExamPickerOpen((prev) => !prev)}
                    data-testid="countdown-exam-import-toggle"
                  >
                    <ClipboardCheck size={13} strokeWidth={2} aria-hidden="true" />
                    <span>从教务考试导入</span>
                  </button>
                )}
              </div>

              <div className="countdown-presets__strip" role="group" aria-label="校园常用预设">
                {COUNTDOWN_PRESETS.map((preset) => (
                  <button
                    key={preset.id}
                    type="button"
                    className="countdown-preset-chip"
                    onClick={() => handleApplyPreset(preset.id)}
                    data-testid={`countdown-preset-${preset.id}`}
                  >
                    {preset.label}
                  </button>
                ))}
              </div>

              {examPickerOpen && availableExams.length > 0 && (
                <div className="countdown-exam-picker">
                  <SelectField
                    ariaLabel="选择一场教务考试导入"
                    placeholder="选择一场本地已同步的考试..."
                    value={selectedExamKey}
                    options={availableExams.map((exam) => ({
                      value: exam.refKey,
                      label: `${exam.examDate} · ${exam.courseName}`,
                    }))}
                    onChange={handlePickExam}
                    testId="countdown-exam-select"
                  />
                </div>
              )}
            </div>
          )}

          {/* 1. 名称 */}
          <label className="countdown-form__field">
            <span className="countdown-form__label">名称</span>
            <input
              type="text"
              className="countdown-form__input"
              placeholder="例如 英语六级、寒假放假、妈妈生日"
              maxLength={60}
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              data-testid="countdown-form-title"
              required
            />
          </label>

          {/* 2. 目标日期 */}
          <label className="countdown-form__field">
            <span className="countdown-form__label">目标日期</span>
            <input
              type="date"
              className="countdown-form__input tabular"
              value={targetDate}
              onChange={(e) => setTargetDate(e.target.value)}
              data-testid="countdown-form-date"
              required
            />
          </label>

          {livePreview && (
            <p className="countdown-form__preview tabular" data-testid="countdown-form-preview">
              {livePreview}
            </p>
          )}

          {/* 3. 分类 */}
          <div className="countdown-form__field">
            <span className="countdown-form__label">分类</span>
            <div
              className="countdown-cat-pills"
              role="radiogroup"
              aria-label="选择分类"
            >
              {COUNTDOWN_CATEGORIES.map((cat) => {
                const active = category === cat.id;
                return (
                  <button
                    key={cat.id}
                    type="button"
                    role="radio"
                    aria-checked={active}
                    className={`countdown-cat-pill${active ? " is-active" : ""}`}
                    onClick={() => setCategory(cat.id)}
                    data-testid={`countdown-cat-${cat.id}`}
                  >
                    {cat.label}
                  </button>
                );
              })}
            </div>
          </div>

          {/* 4. 置顶开关 */}
          <label className="countdown-switch-row">
            <span className="countdown-switch-row__text">
              <span className="countdown-switch-row__title">
                <Pin size={14} strokeWidth={2} aria-hidden="true" />
                <span>设为焦点置顶</span>
              </span>
              <span className="countdown-switch-row__desc">
                固定显示在页面顶部与首页倒计时卡片
              </span>
            </span>
            <input
              type="checkbox"
              className="countdown-checkbox"
              checked={isPinned}
              onChange={(e) => setIsPinned(e.target.checked)}
              data-testid="countdown-form-pin"
            />
          </label>

          {/* 5. 折叠更多选项 */}
          <div className="countdown-more">
            <button
              type="button"
              className="countdown-more__toggle"
              aria-expanded={moreOpen}
              onClick={() => setMoreOpen((prev) => !prev)}
              data-testid="countdown-form-more-toggle"
            >
              <span>
                更多选项
                {extraFilledCount > 0 ? `（已设 ${extraFilledCount} 项）` : ""}
              </span>
              {moreOpen ? (
                <ChevronUp size={16} strokeWidth={1.9} aria-hidden="true" />
              ) : (
                <ChevronDown size={16} strokeWidth={1.9} aria-hidden="true" />
              )}
            </button>

            {moreOpen && (
              <div className="countdown-more__fields">
                <div className="countdown-form__field">
                  <span className="countdown-form__label">重复周期</span>
                  <SelectField
                    ariaLabel="重复周期"
                    value={repeatRule}
                    options={COUNTDOWN_REPEAT_OPTIONS.map((opt) => ({
                      value: opt.value,
                      label: opt.label,
                    }))}
                    onChange={(nextVal) =>
                      setRepeatRule(nextVal as CountdownRepeatRule)
                    }
                    testId="countdown-form-repeat"
                  />
                </div>

                <div className="countdown-form__field">
                  <div className="countdown-form__label-row">
                    <span className="countdown-form__label">起始日期（选填，用于展示进度条）</span>
                    {startDate && (
                      <button
                        type="button"
                        className="countdown-form__clear"
                        onClick={() => setStartDate("")}
                      >
                        清除
                      </button>
                    )}
                  </div>
                  <input
                    type="date"
                    className="countdown-form__input tabular"
                    value={startDate}
                    onChange={(e) => setStartDate(e.target.value)}
                    data-testid="countdown-form-start-date"
                  />
                </div>

                <label className="countdown-switch-row countdown-switch-row--inset">
                  <span className="countdown-switch-row__text">
                    <span className="countdown-switch-row__title">包含起始日（+1 天）</span>
                    <span className="countdown-switch-row__desc">
                      按「第 N 天」口径计数，适合纪念日与打卡习惯
                    </span>
                  </span>
                  <input
                    type="checkbox"
                    className="countdown-checkbox"
                    checked={includeStartDay}
                    onChange={(e) => setIncludeStartDay(e.target.checked)}
                    data-testid="countdown-form-include-start"
                  />
                </label>

                <label className="countdown-form__field">
                  <span className="countdown-form__label">备注</span>
                  <textarea
                    className="countdown-form__input countdown-form__textarea"
                    rows={2}
                    maxLength={300}
                    placeholder="补充提醒、考场或目标计划（选填）"
                    value={note}
                    onChange={(e) => setNote(e.target.value)}
                    data-testid="countdown-form-note"
                  />
                </label>
              </div>
            )}
          </div>
        </div>

        <div className="countdown-form__footer">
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
            data-testid="countdown-form-submit"
          >
            {submitting ? "保存中..." : "保存"}
          </button>
        </div>
      </form>
    </ModalSheet>
  );
}
