import { useEffect, useMemo, useState } from "react";
import { ChevronDown, ChevronUp, X } from "lucide-react";
import { useViewportMode } from "../../platform/viewport";
import { ModalSheet } from "../../shared/ModalSheet";
import { SelectField, type SelectFieldOption } from "../../shared/SelectField";
import {
  QUESTION_TYPE_ORDER,
  type ChapterStats,
  type ExamConfigInput,
  type ExamTypeRule,
  type QuestionType,
  type TypeCountItem,
} from "./types";

interface ExamConfigModalProps {
  open: boolean;
  bankId: string;
  bankName: string;
  chapters: readonly ChapterStats[];
  typeCounts: readonly TypeCountItem[];
  onClose: () => void;
  onStartExam: (config: ExamConfigInput) => Promise<void>;
}

const DURATION_OPTIONS: readonly SelectFieldOption[] = [
  { value: "30", label: "30 分钟（小测）" },
  { value: "45", label: "45 分钟（课堂测验）" },
  { value: "60", label: "60 分钟（标准测验）" },
  { value: "90", label: "90 分钟（期末模拟）" },
  { value: "120", label: "120 分钟（完整期末考）" },
];

const DEFAULT_SCORE_BY_TYPE: Record<QuestionType, number> = {
  single_choice: 2,
  multiple_choice: 3,
  true_false: 1,
  fill_blank: 2,
  open_ended: 10,
};

function computeSuggestedCount(
  qt: QuestionType,
  avail: number,
  preset: "quiz" | "standard" | "final"
): number {
  const cap =
    preset === "quiz"
      ? qt === "single_choice"
        ? 10
        : qt === "true_false"
          ? 5
          : 2
      : preset === "final"
        ? qt === "single_choice"
          ? 25
          : qt === "true_false"
            ? 15
            : qt === "multiple_choice"
              ? 10
              : 5
        : qt === "single_choice"
          ? 20
          : qt === "true_false"
            ? 10
            : 5;
  return Math.min(cap, avail);
}

export function ExamConfigModal({
  open,
  bankId,
  bankName,
  chapters,
  typeCounts,
  onClose,
  onStartExam,
}: ExamConfigModalProps) {
  const viewport = useViewportMode();
  const [title, setTitle] = useState(`${bankName} · 模拟考试`);
  const [duration, setDuration] = useState("60");
  const [selectedChapters, setSelectedChapters] = useState<string[]>([]);
  const [showMoreOptions, setShowMoreOptions] = useState(false);
  const [rules, setRules] = useState<
    Record<string, { count: number; score: number }>
  >({});
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // 根据所选章节实时计算各业务题型可用题数（未选章节时使用全库统计）
  const effectiveTypeCounts = useMemo<TypeCountItem[]>(() => {
    if (selectedChapters.length === 0) {
      return [...typeCounts];
    }
    const chosen = chapters.filter((c) => selectedChapters.includes(c.chapter));
    const hasPerChapterCounts = chosen.some(
      (c) => c.typeCounts && c.typeCounts.length > 0
    );
    if (!hasPerChapterCounts) {
      return [...typeCounts];
    }
    const aggregated = new Map<string, TypeCountItem>();
    for (const ch of chosen) {
      for (const tc of ch.typeCounts ?? []) {
        const prev = aggregated.get(tc.label);
        if (prev) {
          prev.count += tc.count;
        } else {
          aggregated.set(tc.label, { ...tc });
        }
      }
    }
    const orderIndex = (qt: QuestionType) => {
      const idx = QUESTION_TYPE_ORDER.indexOf(qt);
      return idx >= 0 ? idx : 99;
    };
    return Array.from(aggregated.values()).sort(
      (a, b) => orderIndex(a.questionType) - orderIndex(b.questionType)
    );
  }, [chapters, selectedChapters, typeCounts]);

  const applyPreset = (
    preset: "quiz" | "standard" | "final",
    countsSource: readonly TypeCountItem[] = effectiveTypeCounts
  ) => {
    setDuration(preset === "quiz" ? "30" : preset === "final" ? "90" : "60");
    const next: Record<string, { count: number; score: number }> = {};
    for (const tc of countsSource) {
      next[tc.label] = {
        count: computeSuggestedCount(tc.questionType, tc.count, preset),
        score: DEFAULT_SCORE_BY_TYPE[tc.questionType] ?? 2,
      };
    }
    setRules(next);
  };

  useEffect(() => {
    if (!open) return;
    setTitle(`${bankName} · 模拟考试`);
    setSelectedChapters([]);
    setShowMoreOptions(false);
    setError(null);
    applyPreset("standard", typeCounts);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, bankName, typeCounts]);

  // 切换章节范围导致可用题数缩小时，自动钳制已有规则题数
  useEffect(() => {
    if (!open) return;
    setRules((prev) => {
      const next = { ...prev };
      let changed = false;
      for (const tc of effectiveTypeCounts) {
        const cur = next[tc.label];
        if (!cur) {
          next[tc.label] = {
            count: computeSuggestedCount(tc.questionType, tc.count, "standard"),
            score: DEFAULT_SCORE_BY_TYPE[tc.questionType] ?? 2,
          };
          changed = true;
        } else if (cur.count > tc.count) {
          next[tc.label] = { ...cur, count: tc.count };
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [open, effectiveTypeCounts]);

  const summary = useMemo(() => {
    let totalCount = 0;
    let totalScore = 0;
    for (const tc of effectiveTypeCounts) {
      const r = rules[tc.label];
      if (!r || r.count <= 0) continue;
      const clamped = Math.min(tc.count, r.count);
      totalCount += clamped;
      totalScore += clamped * r.score;
    }
    return { totalCount, totalScore };
  }, [effectiveTypeCounts, rules]);

  const handleConfirm = async () => {
    if (starting) return;
    const typeRules: ExamTypeRule[] = effectiveTypeCounts
      .map((tc) => {
        const r = rules[tc.label];
        return {
          typeLabel: tc.label,
          count: Math.max(0, Math.min(tc.count, r?.count ?? 0)),
          scorePerQuestion: Math.max(0.5, r?.score ?? 1),
        };
      })
      .filter((r) => r.count > 0);

    if (typeRules.length === 0) {
      setError("请至少为一种题型设置大于 0 的出题数量");
      return;
    }
    setStarting(true);
    setError(null);
    try {
      await onStartExam({
        bankId,
        title: title.trim() || `${bankName} · 模拟考试`,
        durationMinutes: Number(duration) || 60,
        chapters: selectedChapters,
        typeRules,
      });
      onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : "生成试卷失败");
    } finally {
      setStarting(false);
    }
  };

  return (
    <ModalSheet
      open={open}
      onClose={() => {
        if (!starting) onClose();
      }}
      disableDismiss={starting}
      labelledBy="qb-exam-config-title"
      panelTestId="qb-exam-config-modal"
      variant={viewport === "mobile" ? "sheet" : "dialog"}
    >
      <div className="shared-modal__head">
        <div className="shared-modal__head-text">
          <h2 id="qb-exam-config-title" className="shared-modal__title">
            模拟考试组卷
          </h2>
          <p className="shared-modal__subtitle tabular">
            共 {summary.totalCount} 题 · 满分 {summary.totalScore} 分 ·{" "}
            {duration} 分钟
          </p>
        </div>
        <button
          type="button"
          className="shared-modal__close"
          disabled={starting}
          onClick={onClose}
          aria-label="关闭模拟考配置"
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
          <div className="qb-field">
            <label className="qb-field__label">组卷预设</label>
            <div className="qb-filter-row">
              <button
                type="button"
                className="qb-light-btn"
                onClick={() => applyPreset("quiz")}
              >
                小测 · 30 分
              </button>
              <button
                type="button"
                className="qb-light-btn"
                onClick={() => applyPreset("standard")}
              >
                标准 · 60 分
              </button>
              <button
                type="button"
                className="qb-light-btn"
                onClick={() => applyPreset("final")}
              >
                期末模拟 · 90 分
              </button>
            </div>
          </div>

          {chapters.length > 0 && (
            <div className="qb-field">
              <label className="qb-field__label">
                出题章节范围（留空为全库抽题）
              </label>
              <div className="qb-filter-row">
                {chapters.map((ch) => (
                  <button
                    key={ch.chapter}
                    type="button"
                    className={`qb-chip-btn tabular${selectedChapters.includes(ch.chapter) ? " is-active" : ""}`}
                    onClick={() =>
                      setSelectedChapters((prev) =>
                        prev.includes(ch.chapter)
                          ? prev.filter((x) => x !== ch.chapter)
                          : [...prev, ch.chapter]
                      )
                    }
                    data-testid={`qb-exam-chapter-${ch.chapter}`}
                  >
                    {ch.chapter} ({ch.totalCount})
                  </button>
                ))}
              </div>
            </div>
          )}

          <div className="qb-field">
            <label className="qb-field__label">考试时长</label>
            <SelectField
              value={duration}
              options={DURATION_OPTIONS}
              onChange={setDuration}
              ariaLabel="考试时长"
            />
          </div>

          <div className="qb-field">
            <div className="qb-exam-rule-head">
              <span className="qb-field__label">题型与分值</span>
              <span className="qb-exam-rule-head__col">题数</span>
              <span className="qb-exam-rule-head__col">单题分</span>
            </div>
            <div className="qb-modal-stack qb-modal-stack--tight">
              {effectiveTypeCounts.map((tc) => {
                const cur = rules[tc.label] ?? { count: 0, score: 2 };
                return (
                  <div key={tc.label} className="qb-exam-rule-row">
                    <div className="qb-exam-rule-row__label">
                      <span>{tc.label}</span>
                      <span
                        className="qb-exam-rule-row__avail tabular"
                        data-testid={`qb-exam-avail-${tc.label}`}
                      >
                        可用 {tc.count} 题
                      </span>
                    </div>
                    <input
                      type="number"
                      min={0}
                      max={tc.count}
                      className="qb-input tabular"
                      aria-label={`${tc.label}题数`}
                      value={Math.min(tc.count, cur.count)}
                      onChange={(e) => {
                        const val = Math.max(
                          0,
                          Math.min(tc.count, Number(e.target.value) || 0)
                        );
                        setRules((prev) => ({
                          ...prev,
                          [tc.label]: { ...cur, count: val },
                        }));
                      }}
                    />
                    <input
                      type="number"
                      min={0.5}
                      step={0.5}
                      max={50}
                      className="qb-input tabular"
                      aria-label={`${tc.label}每题分值`}
                      value={cur.score}
                      onChange={(e) => {
                        const val = Math.max(0.5, Number(e.target.value) || 1);
                        setRules((prev) => ({
                          ...prev,
                          [tc.label]: { ...cur, score: val },
                        }));
                      }}
                    />
                  </div>
                );
              })}
            </div>
          </div>

          <div className="qb-field">
            <button
              type="button"
              className="btn-ghost qb-more-options-toggle"
              onClick={() => setShowMoreOptions((v) => !v)}
            >
              <span>更多选项（自定义试卷名称）</span>
              {showMoreOptions ? (
                <ChevronUp size={14} strokeWidth={2} aria-hidden="true" />
              ) : (
                <ChevronDown size={14} strokeWidth={2} aria-hidden="true" />
              )}
            </button>
            {showMoreOptions && (
              <input
                id="qb-exam-title"
                type="text"
                className="qb-input"
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                placeholder="自定义试卷名称"
              />
            )}
          </div>
        </div>
      </div>

      <div className="qb-modal-footer">
        <button
          type="button"
          className="btn-secondary"
          disabled={starting}
          onClick={onClose}
        >
          取消
        </button>
        <button
          type="button"
          className="btn-primary"
          disabled={starting || summary.totalCount === 0}
          onClick={() => void handleConfirm()}
          data-testid="qb-exam-start-btn"
        >
          {starting ? "组卷中..." : `开始考试（${summary.totalCount} 题）`}
        </button>
      </div>
    </ModalSheet>
  );
}
