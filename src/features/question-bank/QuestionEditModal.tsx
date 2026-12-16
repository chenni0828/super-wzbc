import { useEffect, useState } from "react";
import { Plus, Trash2, X } from "lucide-react";
import { useViewportMode } from "../../platform/viewport";
import { ModalSheet } from "../../shared/ModalSheet";
import { SelectField, type SelectFieldOption } from "../../shared/SelectField";
import { deleteQuestion, upsertQuestion } from "./api";
import {
  QUESTION_TYPE_INTERACTION_LABELS,
  QUESTION_TYPE_LABELS,
  QUESTION_TYPE_ORDER,
  TYPE_LABEL_SUGGESTIONS,
  type QuestionAnswer,
  type QuestionItem,
  type QuestionOption,
  type QuestionType,
} from "./types";

interface QuestionEditModalProps {
  open: boolean;
  question: QuestionItem | null;
  onClose: () => void;
  onSaved: (updated: QuestionItem) => void;
  onDeleted: (questionId: string) => void;
}

const TYPE_OPTIONS: readonly SelectFieldOption[] = QUESTION_TYPE_ORDER.map(
  (qt) => ({
    value: qt,
    label: QUESTION_TYPE_INTERACTION_LABELS[qt],
  })
);

const LETTERS = ["A", "B", "C", "D", "E", "F"];

function extractOptionTexts(question: QuestionItem): string[] {
  const base = ["", "", "", ""];
  question.options.forEach((opt, idx) => {
    if (idx < 6) {
      while (base.length <= idx) base.push("");
      base[idx] = opt.text;
    }
  });
  return base;
}

function extractAnswerText(answer: QuestionAnswer): string {
  if (answer.kind === "fill_blank") {
    return answer.blanks.map((slot) => slot.join("|")).join(";");
  }
  if (answer.kind === "text") {
    return answer.text;
  }
  return "";
}

/**
 * 单题就地编辑 / 删除弹窗：
 * 用于在刷题或全库搜题发现 AI/文本导入错别字、错误答案或缺失解析时 3 秒原地修正。
 */
export function QuestionEditModal({
  open,
  question,
  onClose,
  onSaved,
  onDeleted,
}: QuestionEditModalProps) {
  const viewport = useViewportMode();
  const [questionType, setQuestionType] =
    useState<QuestionType>("single_choice");
  const [typeLabel, setTypeLabel] = useState("");
  const [chapter, setChapter] = useState("");
  const [section, setSection] = useState("");
  const [stem, setStem] = useState("");
  const [options, setOptions] = useState<string[]>(["", "", "", ""]);
  const [singleAns, setSingleAns] = useState("A");
  const [multiAns, setMultiAns] = useState<string[]>(["A"]);
  const [tfAns, setTfAns] = useState(true);
  const [textAns, setTextAns] = useState("");
  const [explanation, setExplanation] = useState("");
  const [userNote, setUserNote] = useState("");

  const [saving, setSaving] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open || !question) return;
    setQuestionType(question.questionType);
    setTypeLabel(question.typeLabel ?? "");
    setChapter(question.chapter);
    setSection(question.section);
    setStem(question.stem);
    setOptions(extractOptionTexts(question));
    setSingleAns(
      question.answer.kind === "single" ? question.answer.choice : "A"
    );
    setMultiAns(
      question.answer.kind === "multiple" ? question.answer.choices : ["A"]
    );
    setTfAns(
      question.answer.kind === "true_false" ? question.answer.value : true
    );
    setTextAns(extractAnswerText(question.answer));
    setExplanation(question.explanation ?? "");
    setUserNote(question.userNote ?? "");
    setConfirmDelete(false);
    setError(null);
  }, [open, question]);

  if (!question) return null;

  const handleSave = async () => {
    if (saving) return;
    if (!stem.trim()) {
      setError("题干内容不能为空");
      return;
    }

    let nextOptions: QuestionOption[] | undefined;
    let nextAnswer: QuestionAnswer;

    if (questionType === "single_choice" || questionType === "multiple_choice") {
      nextOptions = options
        .map((text, idx) => ({
          key: LETTERS[idx] ?? String(idx + 1),
          text: text.trim(),
        }))
        .filter((o) => o.text.length > 0);
      if (nextOptions.length < 2) {
        setError("选择题至少需要保留 2 个非空选项");
        return;
      }
      const validKeys = new Set(nextOptions.map((o) => o.key));
      if (questionType === "single_choice") {
        if (!validKeys.has(singleAns)) {
          setError(`所选答案 ${singleAns} 对应选项为空，请填写该选项或改选其他答案`);
          return;
        }
        nextAnswer = { kind: "single", choice: singleAns };
      } else {
        const cleanedMulti = multiAns.filter((k) => validKeys.has(k));
        if (cleanedMulti.length === 0 || cleanedMulti.length !== multiAns.length) {
          setError("多选题勾选的正确答案必须全部对应已填写的非空选项");
          return;
        }
        nextAnswer = { kind: "multiple", choices: [...cleanedMulti].sort() };
      }
    } else if (questionType === "true_false") {
      nextAnswer = { kind: "true_false", value: tfAns };
    } else if (questionType === "fill_blank") {
      const blanks = textAns
        .split(/[；;\n]/)
        .map((slot) =>
          slot
            .split("|")
            .map((s) => s.trim())
            .filter(Boolean)
        )
        .filter((arr) => arr.length > 0);
      if (blanks.length === 0) {
        setError("请填写填空题标准答案（多空用分号 ; 隔开）");
        return;
      }
      nextAnswer = { kind: "fill_blank", blanks };
    } else {
      if (!textAns.trim()) {
        setError("参考答案不能为空");
        return;
      }
      nextAnswer = { kind: "text", text: textAns.trim() };
    }

    setSaving(true);
    setError(null);
    try {
      const res = await upsertQuestion({
        id: question.id,
        bankId: question.bankId,
        questionType,
        typeLabel: typeLabel.trim() || undefined,
        chapter: chapter.trim(),
        section: section.trim(),
        stem: stem.trim(),
        options: nextOptions,
        answer: nextAnswer,
        explanation: explanation.trim(),
        userNote: userNote.trim(),
      });
      if (res.ok && res.data) {
        onSaved(res.data);
        onClose();
      } else {
        setError(res.message || "保存修改失败");
      }
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async () => {
    if (saving) return;
    setSaving(true);
    setError(null);
    try {
      const res = await deleteQuestion(question.id);
      if (res.ok) {
        onDeleted(question.id);
        onClose();
      } else {
        setError(res.message || "删除题目失败");
      }
    } finally {
      setSaving(false);
    }
  };

  return (
    <ModalSheet
      open={open}
      onClose={() => {
        if (!saving) onClose();
      }}
      disableDismiss={saving}
      labelledBy="qb-edit-question-title"
      panelTestId="qb-edit-question-modal"
      variant={viewport === "mobile" ? "sheet" : "dialog"}
    >
      <div className="shared-modal__head">
        <div className="shared-modal__head-text">
          <h2 id="qb-edit-question-title" className="shared-modal__title">
            编辑本题
          </h2>
          <p className="shared-modal__subtitle">
            原地修正错别字、标准答案或补充解析，保存后立即生效
          </p>
        </div>
        <button
          type="button"
          className="shared-modal__close"
          disabled={saving}
          onClick={onClose}
          aria-label="关闭编辑弹窗"
        >
          <X size={18} strokeWidth={1.9} aria-hidden="true" />
        </button>
      </div>

      <div className="shared-modal__scroll">
        {error && (
          <div className="feedback-banner feedback-banner--error" role="alert">
            {error}
          </div>
        )}

        <div className="qb-modal-stack">
          <div className="qb-field-row">
            <div className="qb-field">
              <label className="qb-field__label">答题交互</label>
              <SelectField
                value={questionType}
                options={TYPE_OPTIONS}
                onChange={(val) => {
                  const nextType = val as QuestionType;
                  setTypeLabel((prev) => {
                    const trimmed = prev.trim();
                    if (!trimmed || trimmed === QUESTION_TYPE_LABELS[questionType]) {
                      return "";
                    }
                    return prev;
                  });
                  setQuestionType(nextType);
                }}
                ariaLabel="修改答题交互"
              />
            </div>
            <div className="qb-field">
              <label className="qb-field__label" htmlFor="qb-edit-type-label">
                题型名称
              </label>
              <input
                id="qb-edit-type-label"
                type="text"
                className="qb-input"
                placeholder={QUESTION_TYPE_LABELS[questionType]}
                value={typeLabel}
                onChange={(e) => setTypeLabel(e.target.value)}
                data-testid="qb-edit-type-label-input"
              />
            </div>
          </div>

          <div className="qb-filter-row">
            {TYPE_LABEL_SUGGESTIONS[questionType].map((preset) => (
              <button
                key={preset}
                type="button"
                className={`qb-chip-btn${typeLabel === preset ? " is-active" : ""}`}
                onClick={() => setTypeLabel(preset)}
              >
                {preset}
              </button>
            ))}
          </div>

          <div className="qb-field">
            <label className="qb-field__label" htmlFor="qb-edit-stem">
              题干
            </label>
            <textarea
              id="qb-edit-stem"
              className="qb-textarea"
              value={stem}
              onChange={(e) => setStem(e.target.value)}
              data-testid="qb-edit-stem-input"
            />
          </div>

          {(questionType === "single_choice" ||
            questionType === "multiple_choice") && (
            <div className="qb-field">
              <div className="qb-section-head">
                <label className="qb-field__label">选项与正确答案</label>
                {options.length < LETTERS.length && (
                  <button
                    type="button"
                    className="btn-ghost"
                    onClick={() => setOptions((prev) => [...prev, ""])}
                  >
                    <Plus size={13} strokeWidth={2} aria-hidden="true" />
                    <span>添加选项</span>
                  </button>
                )}
              </div>
              {options.map((optText, idx) => {
                const letter = LETTERS[idx] ?? String(idx + 1);
                const active =
                  questionType === "single_choice"
                    ? singleAns === letter
                    : multiAns.includes(letter);
                return (
                  <div key={letter} className="qb-option-edit-row">
                    <button
                      type="button"
                      className={`qb-chip-btn${active ? " is-active" : ""}`}
                      onClick={() => {
                        if (questionType === "single_choice") {
                          setSingleAns(letter);
                        } else {
                          setMultiAns((prev) =>
                            prev.includes(letter)
                              ? prev.filter((x) => x !== letter)
                              : [...prev, letter]
                          );
                        }
                      }}
                    >
                      {letter}
                    </button>
                    <input
                      type="text"
                      className="qb-input"
                      placeholder={`选项 ${letter}`}
                      value={optText}
                      onChange={(e) => {
                        const next = [...options];
                        next[idx] = e.target.value;
                        setOptions(next);
                      }}
                    />
                    {options.length > 2 && (
                      <button
                        type="button"
                        className="qb-icon-btn"
                        aria-label={`移除选项 ${letter}`}
                        onClick={() => {
                          const next = options.filter((_, i) => i !== idx);
                          setOptions(next);
                          const validSet = new Set(
                            LETTERS.slice(0, next.length)
                          );
                          if (!validSet.has(singleAns)) {
                            setSingleAns("A");
                          }
                          setMultiAns((prev) =>
                            prev.filter((k) => validSet.has(k))
                          );
                        }}
                      >
                        <X size={13} strokeWidth={2} aria-hidden="true" />
                      </button>
                    )}
                  </div>
                );
              })}
            </div>
          )}

          {questionType === "true_false" && (
            <div className="qb-field">
              <label className="qb-field__label">正确答案</label>
              <div className="qb-inline-actions">
                <button
                  type="button"
                  className={`qb-chip-btn${tfAns ? " is-active" : ""}`}
                  onClick={() => setTfAns(true)}
                >
                  正确
                </button>
                <button
                  type="button"
                  className={`qb-chip-btn${!tfAns ? " is-active" : ""}`}
                  onClick={() => setTfAns(false)}
                >
                  错误
                </button>
              </div>
            </div>
          )}

          {(questionType === "fill_blank" || questionType === "open_ended") && (
            <div className="qb-field">
              <label className="qb-field__label" htmlFor="qb-edit-ans">
                {questionType === "fill_blank"
                  ? "标准答案（多空用 ; 隔开，同义答案用 | 隔开）"
                  : "参考答案"}
              </label>
              <textarea
                id="qb-edit-ans"
                className="qb-textarea"
                value={textAns}
                onChange={(e) => setTextAns(e.target.value)}
              />
            </div>
          )}

          <div className="qb-field-row">
            <div className="qb-field">
              <label className="qb-field__label" htmlFor="qb-edit-ch">
                章名称
              </label>
              <input
                id="qb-edit-ch"
                type="text"
                className="qb-input"
                value={chapter}
                onChange={(e) => setChapter(e.target.value)}
              />
            </div>
            <div className="qb-field">
              <label className="qb-field__label" htmlFor="qb-edit-sec">
                知识点小节
              </label>
              <input
                id="qb-edit-sec"
                type="text"
                className="qb-input"
                value={section}
                onChange={(e) => setSection(e.target.value)}
              />
            </div>
          </div>

          <div className="qb-field">
            <label className="qb-field__label" htmlFor="qb-edit-expl">
              解析
            </label>
            <textarea
              id="qb-edit-expl"
              className="qb-textarea"
              value={explanation}
              onChange={(e) => setExplanation(e.target.value)}
            />
          </div>

          <div className="qb-field">
            <label className="qb-field__label" htmlFor="qb-edit-note">
              个人笔记
            </label>
            <textarea
              id="qb-edit-note"
              className="qb-textarea qb-textarea--compact"
              value={userNote}
              onChange={(e) => setUserNote(e.target.value)}
            />
          </div>

          <div className="qb-inline-actions">
            {!confirmDelete ? (
              <button
                type="button"
                className="qb-light-btn qb-light-btn--danger"
                disabled={saving}
                onClick={() => setConfirmDelete(true)}
                data-testid="qb-edit-delete-trigger"
              >
                <Trash2 size={14} strokeWidth={1.9} aria-hidden="true" />
                <span>删除本题</span>
              </button>
            ) : (
              <button
                type="button"
                className="qb-light-btn qb-light-btn--danger"
                disabled={saving}
                onClick={() => void handleDelete()}
                data-testid="qb-edit-delete-confirm"
              >
                <span>确认永久删除本题</span>
              </button>
            )}
          </div>
        </div>
      </div>

      <div className="qb-modal-footer">
        <button
          type="button"
          className="btn-secondary"
          disabled={saving}
          onClick={onClose}
        >
          取消
        </button>
        <button
          type="button"
          className="btn-primary"
          disabled={saving}
          onClick={() => void handleSave()}
          data-testid="qb-edit-save-btn"
        >
          {saving ? "保存中..." : "保存修改"}
        </button>
      </div>
    </ModalSheet>
  );
}
