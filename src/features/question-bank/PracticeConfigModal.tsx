import { useEffect, useMemo, useState } from "react";
import { ListOrdered, RotateCcw, Shuffle, X } from "lucide-react";
import { useViewportMode } from "../../platform/viewport";
import { ModalSheet } from "../../shared/ModalSheet";
import { SelectField, type SelectFieldOption } from "../../shared/SelectField";
import type {
  ActiveSessionBrief,
  ChapterStats,
  PracticeFilter,
  TypeCountItem,
} from "./types";

interface PracticeConfigModalProps {
  open: boolean;
  bankId: string;
  chapters: readonly ChapterStats[];
  typeCounts: readonly TypeCountItem[];
  activeSessions?: readonly ActiveSessionBrief[];
  defaultShuffleOptions: boolean;
  onClose: () => void;
  onStart: (
    mode: "topic" | "memorize",
    filter: PracticeFilter,
    forceNew?: boolean,
    resumeSessionId?: string
  ) => void;
}

interface StoredPracticeConfig {
  chapters: string[];
  sections: string[];
  typeLabels: string[];
  onlyUnanswered: boolean;
  onlyWrong: boolean;
  shuffleOptions: boolean;
  shuffleQuestions: boolean;
  studyStyle: "practice" | "memorize";
  limitVal: string;
}

const STORAGE_PREFIX = "superwzbc.qb.customConfig.";

const LIMIT_OPTIONS: readonly SelectFieldOption[] = [
  { value: "0", label: "不限题量（全部符合条件）" },
  { value: "20", label: "抽取 20 题" },
  { value: "40", label: "抽取 40 题" },
  { value: "60", label: "抽取 60 题" },
  { value: "100", label: "抽取 100 题" },
];

function readStoredConfig(bankId: string): Partial<StoredPracticeConfig> | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.localStorage.getItem(`${STORAGE_PREFIX}${bankId}`);
    return raw ? (JSON.parse(raw) as Partial<StoredPracticeConfig>) : null;
  } catch {
    return null;
  }
}

function writeStoredConfig(bankId: string, cfg: StoredPracticeConfig) {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(`${STORAGE_PREFIX}${bankId}`, JSON.stringify(cfg));
  } catch {
    // 静默忽略受限存储
  }
}

function sameList(a?: readonly string[], b?: readonly string[]): boolean {
  const left = a ?? [];
  const right = b ?? [];
  return left.length === right.length && left.every((item, idx) => item === right[idx]);
}

function matchesFilter(
  saved: PracticeFilter | null | undefined,
  current: PracticeFilter
): boolean {
  if (!saved) return false;
  if (saved.customQuestionIds && saved.customQuestionIds.length > 0) {
    return false;
  }
  return (
    sameList(saved.chapters, current.chapters) &&
    sameList(saved.sections, current.sections) &&
    sameList(saved.typeLabels, current.typeLabels) &&
    Boolean(saved.onlyUnanswered) === Boolean(current.onlyUnanswered) &&
    Boolean(saved.onlyWrong) === Boolean(current.onlyWrong) &&
    Boolean(saved.shuffleOptions) === Boolean(current.shuffleOptions) &&
    Boolean(saved.shuffleQuestions) === Boolean(current.shuffleQuestions) &&
    (saved.limit ?? 0) === (current.limit ?? 0)
  );
}

export function PracticeConfigModal({
  open,
  bankId,
  chapters,
  typeCounts,
  activeSessions = [],
  defaultShuffleOptions,
  onClose,
  onStart,
}: PracticeConfigModalProps) {
  const viewport = useViewportMode();
  const [selectedChapters, setSelectedChapters] = useState<string[]>([]);
  const [selectedSections, setSelectedSections] = useState<string[]>([]);
  const [selectedTypeLabels, setSelectedTypeLabels] = useState<string[]>([]);
  const [onlyUnanswered, setOnlyUnanswered] = useState(false);
  const [onlyWrong, setOnlyWrong] = useState(false);
  const [shuffleOptions, setShuffleOptions] = useState(defaultShuffleOptions);
  const [shuffleQuestions, setShuffleQuestions] = useState(false);
  const [studyStyle, setStudyStyle] = useState<"practice" | "memorize">(
    "practice"
  );
  const [limitVal, setLimitVal] = useState("0");

  useEffect(() => {
    if (!open) return;
    const saved = readStoredConfig(bankId);
    const validChapters = new Set(chapters.map((c) => c.chapter));
    const validLabels = new Set(typeCounts.map((t) => t.label));
    if (saved) {
      const nextCh = (saved.chapters ?? []).filter((c) => validChapters.has(c));
      setSelectedChapters(nextCh);
      setSelectedSections(saved.sections ?? []);
      setSelectedTypeLabels(
        (saved.typeLabels ?? []).filter((l) => validLabels.has(l))
      );
      setOnlyUnanswered(Boolean(saved.onlyUnanswered));
      setOnlyWrong(Boolean(saved.onlyWrong));
      setShuffleOptions(
        typeof saved.shuffleOptions === "boolean"
          ? saved.shuffleOptions
          : defaultShuffleOptions
      );
      setShuffleQuestions(Boolean(saved.shuffleQuestions));
      setStudyStyle(saved.studyStyle === "memorize" ? "memorize" : "practice");
      setLimitVal(saved.limitVal ?? "0");
    } else {
      setShuffleOptions(defaultShuffleOptions);
    }
  }, [open, bankId, chapters, typeCounts, defaultShuffleOptions]);

  const availableSections = useMemo(() => {
    const source =
      selectedChapters.length > 0
        ? chapters.filter((c) => selectedChapters.includes(c.chapter))
        : chapters;
    return source.flatMap((c) => c.sections);
  }, [chapters, selectedChapters]);

  const toggleItem = <T,>(list: T[], item: T): T[] =>
    list.includes(item) ? list.filter((x) => x !== item) : [...list, item];

  const applyRandomPreset = () => {
    setSelectedChapters([]);
    setSelectedSections([]);
    setSelectedTypeLabels([]);
    setOnlyUnanswered(false);
    setOnlyWrong(false);
    setShuffleQuestions(true);
    setStudyStyle("practice");
    setLimitVal("20");
  };

  const applyUnansweredPreset = () => {
    setSelectedChapters([]);
    setSelectedSections([]);
    setSelectedTypeLabels([]);
    setOnlyUnanswered(true);
    setOnlyWrong(false);
    setShuffleQuestions(false);
    setStudyStyle("practice");
    setLimitVal("0");
  };

  const applySequentialAllPreset = () => {
    setSelectedChapters([]);
    setSelectedSections([]);
    setSelectedTypeLabels([]);
    setOnlyUnanswered(false);
    setOnlyWrong(false);
    setShuffleQuestions(false);
    setStudyStyle("practice");
    setLimitVal("0");
  };

  const resetAll = () => {
    setSelectedChapters([]);
    setSelectedSections([]);
    setSelectedTypeLabels([]);
    setOnlyUnanswered(false);
    setOnlyWrong(false);
    setShuffleOptions(defaultShuffleOptions);
    setShuffleQuestions(false);
    setStudyStyle("practice");
    setLimitVal("0");
  };

  const currentFilter = useMemo<PracticeFilter>(() => {
    const limitNum = Number(limitVal);
    return {
      chapters: selectedChapters,
      sections: selectedSections,
      typeLabels: selectedTypeLabels,
      onlyUnanswered,
      onlyWrong,
      shuffleOptions,
      shuffleQuestions,
      limit: limitNum > 0 ? limitNum : undefined,
    };
  }, [
    selectedChapters,
    selectedSections,
    selectedTypeLabels,
    onlyUnanswered,
    onlyWrong,
    shuffleOptions,
    shuffleQuestions,
    limitVal,
  ]);

  const targetMode: "topic" | "memorize" =
    studyStyle === "memorize" ? "memorize" : "topic";

  const matchedSession = useMemo(
    () =>
      activeSessions.find(
        (s) => s.mode === targetMode && matchesFilter(s.filter, currentFilter)
      ) ?? null,
    [activeSessions, targetMode, currentFilter]
  );

  const handleConfirm = (forceNew = false) => {
    writeStoredConfig(bankId, {
      chapters: selectedChapters,
      sections: selectedSections,
      typeLabels: selectedTypeLabels,
      onlyUnanswered,
      onlyWrong,
      shuffleOptions,
      shuffleQuestions,
      studyStyle,
      limitVal,
    });
    onStart(
      targetMode,
      currentFilter,
      forceNew,
      !forceNew ? matchedSession?.id : undefined
    );
    onClose();
  };

  return (
    <ModalSheet
      open={open}
      onClose={onClose}
      labelledBy="qb-topic-config-title"
      panelTestId="qb-topic-config-modal"
      variant={viewport === "mobile" ? "sheet" : "dialog"}
    >
      <div className="shared-modal__head">
        <div className="shared-modal__head-text">
          <h2 id="qb-topic-config-title" className="shared-modal__title">
            自由组合练习
          </h2>
          <p className="shared-modal__subtitle">
            按范围、顺序与练习方式自由组合，自动记住上次配置
          </p>
        </div>
        <button
          type="button"
          className="shared-modal__close"
          onClick={onClose}
          aria-label="关闭自由组合配置"
        >
          <X size={18} strokeWidth={1.9} aria-hidden="true" />
        </button>
      </div>

      <div className="shared-modal__scroll">
        <div className="qb-modal-stack">
          <div className="qb-field">
            <label className="qb-field__label">快捷预设</label>
            <div className="qb-filter-row">
              <button
                type="button"
                className="qb-light-btn"
                onClick={applySequentialAllPreset}
                data-testid="qb-preset-sequential-all"
              >
                <ListOrdered size={13} strokeWidth={2} aria-hidden="true" />
                <span>全库顺序刷</span>
              </button>
              <button
                type="button"
                className="qb-light-btn"
                onClick={applyRandomPreset}
                data-testid="qb-preset-random-20"
              >
                <Shuffle size={13} strokeWidth={2} aria-hidden="true" />
                <span>随机抽 20 题</span>
              </button>
              <button
                type="button"
                className="qb-light-btn"
                onClick={applyUnansweredPreset}
              >
                <span>仅刷未做题</span>
              </button>
              <button type="button" className="btn-ghost" onClick={resetAll}>
                重置
              </button>
            </div>
          </div>

          <div className="qb-field-row">
            <div className="qb-field">
              <label className="qb-field__label">练习方式</label>
              <div className="qb-filter-row">
                <button
                  type="button"
                  className={`qb-chip-btn${studyStyle === "practice" ? " is-active" : ""}`}
                  onClick={() => setStudyStyle("practice")}
                >
                  刷题作答
                </button>
                <button
                  type="button"
                  className={`qb-chip-btn${studyStyle === "memorize" ? " is-active" : ""}`}
                  onClick={() => setStudyStyle("memorize")}
                >
                  背题速览
                </button>
              </div>
            </div>

            <div className="qb-field">
              <label className="qb-field__label">出题顺序</label>
              <div className="qb-filter-row">
                <button
                  type="button"
                  className={`qb-chip-btn${!shuffleQuestions ? " is-active" : ""}`}
                  onClick={() => setShuffleQuestions(false)}
                >
                  按库顺序
                </button>
                <button
                  type="button"
                  className={`qb-chip-btn${shuffleQuestions ? " is-active" : ""}`}
                  onClick={() => setShuffleQuestions(true)}
                >
                  随机打乱
                </button>
              </div>
            </div>
          </div>

          {typeCounts.length > 0 && (
            <div className="qb-field">
              <label className="qb-field__label">题型筛选（留空不限）</label>
              <div className="qb-filter-row">
                {typeCounts.map((tc) => (
                  <button
                    key={tc.label}
                    type="button"
                    className={`qb-chip-btn tabular${selectedTypeLabels.includes(tc.label) ? " is-active" : ""}`}
                    onClick={() =>
                      setSelectedTypeLabels((prev) =>
                        toggleItem(prev, tc.label)
                      )
                    }
                  >
                    {tc.label} ({tc.count})
                  </button>
                ))}
              </div>
            </div>
          )}

          {chapters.length > 0 && (
            <div className="qb-field">
              <label className="qb-field__label">章节筛选（留空不限）</label>
              <div className="qb-filter-row">
                {chapters.map((ch) => (
                  <button
                    key={ch.chapter}
                    type="button"
                    className={`qb-chip-btn tabular${selectedChapters.includes(ch.chapter) ? " is-active" : ""}`}
                    onClick={() => {
                      setSelectedChapters((prev) =>
                        toggleItem(prev, ch.chapter)
                      );
                      setSelectedSections([]);
                    }}
                  >
                    {ch.chapter} ({ch.totalCount})
                  </button>
                ))}
              </div>
            </div>
          )}

          {availableSections.length > 0 && (
            <div className="qb-field">
              <label className="qb-field__label">知识点小节</label>
              <div className="qb-filter-row">
                {availableSections.slice(0, 24).map((sec) => (
                  <button
                    key={sec.section}
                    type="button"
                    className={`qb-chip-btn tabular${selectedSections.includes(sec.section) ? " is-active" : ""}`}
                    onClick={() =>
                      setSelectedSections((prev) =>
                        toggleItem(prev, sec.section)
                      )
                    }
                  >
                    {sec.section} ({sec.totalCount})
                  </button>
                ))}
              </div>
            </div>
          )}

          <div className="qb-field">
            <label className="qb-field__label">状态与选项</label>
            <div className="qb-filter-row">
              <button
                type="button"
                className={`qb-chip-btn${onlyUnanswered ? " is-active" : ""}`}
                onClick={() => {
                  setOnlyUnanswered((v) => !v);
                  if (!onlyUnanswered) setOnlyWrong(false);
                }}
              >
                仅刷未做题
              </button>
              <button
                type="button"
                className={`qb-chip-btn${onlyWrong ? " is-active" : ""}`}
                onClick={() => {
                  setOnlyWrong((v) => !v);
                  if (!onlyWrong) setOnlyUnanswered(false);
                }}
              >
                仅刷错题
              </button>
              <button
                type="button"
                className={`qb-chip-btn${shuffleOptions ? " is-active" : ""}`}
                onClick={() => setShuffleOptions((v) => !v)}
              >
                选项乱序
              </button>
            </div>
          </div>

          <div className="qb-field">
            <label className="qb-field__label">本次题量</label>
            <SelectField
              value={limitVal}
              options={LIMIT_OPTIONS}
              onChange={setLimitVal}
              ariaLabel="选择练习题量"
            />
          </div>
          {matchedSession && (
            <div
              className="qb-resume-match-hint tabular"
              data-testid="qb-topic-resume-hint"
            >
              该配置有未完成进度（已答 {matchedSession.answeredCount}/
              {matchedSession.totalCount} 题），可继续上次进度或重新抽题开始。
            </div>
          )}
        </div>
      </div>

      <div className="qb-modal-footer">
        {matchedSession ? (
          <>
            <button
              type="button"
              className="btn-secondary"
              onClick={() => handleConfirm(true)}
              data-testid="qb-topic-restart-btn"
            >
              <RotateCcw size={14} strokeWidth={2} aria-hidden="true" />
              <span>重新抽题</span>
            </button>
            <button
              type="button"
              className="btn-primary"
              onClick={() => handleConfirm(false)}
              data-testid="qb-topic-resume-btn"
            >
              继续上次进度
            </button>
          </>
        ) : (
          <>
            <button type="button" className="btn-secondary" onClick={onClose}>
              取消
            </button>
            <button
              type="button"
              className="btn-primary"
              onClick={() => handleConfirm(false)}
              data-testid="qb-topic-start-btn"
            >
              {studyStyle === "memorize" ? "开始背题" : "开始练习"}
            </button>
          </>
        )}
      </div>
    </ModalSheet>
  );
}
