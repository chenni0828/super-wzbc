import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { BookOpen, Pencil, Search, Star, X } from "lucide-react";
import { EmptyStateCard } from "../../shared/EmptyStateCard";
import { SelectField, type SelectFieldOption } from "../../shared/SelectField";
import { searchQuestions } from "./api";
import { QuestionEditModal } from "./QuestionEditModal";
import {
  getQuestionTypeDisplayLabel,
  type ChapterStats,
  type QuestionItem,
  type TypeCountItem,
} from "./types";

interface BankQuestionsPanelProps {
  bankId: string;
  totalQuestions: number;
  chapters: readonly ChapterStats[];
  typeCounts: readonly TypeCountItem[];
  onOpenAppend: () => void;
  onQuestionsChanged: (message: string) => void;
}

const PAGE_SIZE = 50;

/**
 * 单题库内「题目管理」视图（对应 Anki Card Browser 轻量版）：
 * 支持按关键词、章节、题型、错题/收藏筛选浏览，点击条目直接原地编辑或删除。
 */
export function BankQuestionsPanel({
  bankId,
  totalQuestions,
  chapters,
  typeCounts,
  onOpenAppend,
  onQuestionsChanged,
}: BankQuestionsPanelProps) {
  const [query, setQuery] = useState("");
  const [chapterFilter, setChapterFilter] = useState("");
  const [typeFilter, setTypeFilter] = useState<string>("");
  const [onlyWrong, setOnlyWrong] = useState(false);
  const [onlyFavorite, setOnlyFavorite] = useState(false);

  const [items, setItems] = useState<QuestionItem[]>([]);
  const [totalMatched, setTotalMatched] = useState(0);
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [editingQuestion, setEditingQuestion] = useState<QuestionItem | null>(
    null
  );

  const requestSeqRef = useRef(0);

  const chapterOptions = useMemo<SelectFieldOption[]>(
    () => [
      { value: "", label: "全部章节" },
      ...chapters.map((ch) => ({
        value: ch.chapter,
        label: `${ch.chapter}（${ch.totalCount}）`,
      })),
    ],
    [chapters]
  );

  const typeOptions = useMemo<SelectFieldOption[]>(
    () => [
      { value: "", label: "全部题型" },
      ...typeCounts.map((tc) => ({
        value: tc.label,
        label: `${tc.label}（${tc.count}）`,
      })),
    ],
    [typeCounts]
  );

  const fetchPage = useCallback(
    async (offset: number, append: boolean) => {
      const seq = ++requestSeqRef.current;
      if (append) {
        setLoadingMore(true);
      } else {
        setLoading(true);
        setLoadError(null);
      }
      try {
        const res = await searchQuestions({
          query: query.trim(),
          bankId,
          chapter: chapterFilter || undefined,
          typeLabel: typeFilter || undefined,
          onlyWrong: onlyWrong || undefined,
          onlyFavorite: onlyFavorite || undefined,
          limit: PAGE_SIZE,
          offset,
        });
        if (seq !== requestSeqRef.current) return;
        if (res.ok && res.data) {
          setTotalMatched(res.data.totalMatched);
          setItems((prev) =>
            append ? [...prev, ...res.data!.items] : res.data!.items
          );
        } else {
          if (!append) {
            setItems([]);
            setTotalMatched(0);
            setLoadError(res.message || "读取题目列表失败");
          }
        }
      } finally {
        if (seq === requestSeqRef.current) {
          setLoading(false);
          setLoadingMore(false);
        }
      }
    },
    [bankId, query, chapterFilter, typeFilter, onlyWrong, onlyFavorite]
  );

  useEffect(() => {
    if (totalQuestions === 0) {
      setItems([]);
      setTotalMatched(0);
      setLoading(false);
      return;
    }
    const timer = window.setTimeout(() => {
      void fetchPage(0, false);
    }, 180);
    return () => window.clearTimeout(timer);
  }, [fetchPage, totalQuestions]);

  const hasActiveFilter = Boolean(
    query.trim() || chapterFilter || typeFilter || onlyWrong || onlyFavorite
  );

  const resetFilters = () => {
    setQuery("");
    setChapterFilter("");
    setTypeFilter("");
    setOnlyWrong(false);
    setOnlyFavorite(false);
  };

  if (totalQuestions === 0) {
    return (
      <div className="qb-pane" data-testid="qb-bank-questions-panel">
        <EmptyStateCard
          icon={<BookOpen size={17} strokeWidth={1.8} />}
          title="本题库还没有题目"
          description="导入文本、JSONL 或手动录入后，可在此检索与维护全部题目"
          actions={[
            {
              label: "追加题目",
              variant: "primary",
              onClick: onOpenAppend,
            },
          ]}
        />
      </div>
    );
  }

  return (
    <div className="qb-pane" data-testid="qb-bank-questions-panel">
      <div className="qb-search-bar">
        <Search
          size={16}
          strokeWidth={1.9}
          className="qb-search-bar__icon"
          aria-hidden="true"
        />
        <input
          type="search"
          className="qb-search-bar__input"
          placeholder="搜索本题库题干、选项、解析或笔记"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          data-testid="qb-bank-questions-search"
        />
        {query && (
          <button
            type="button"
            className="qb-search-bar__clear"
            onClick={() => setQuery("")}
            aria-label="清空搜索词"
          >
            <X size={14} strokeWidth={2} aria-hidden="true" />
          </button>
        )}
      </div>

      <div className="qb-browser-filters">
        {(chapters.length > 1 || typeCounts.length > 1) && (
          <div className="qb-browser-filters__group">
            {chapters.length > 1 && (
              <div className="qb-browser-filters__select">
                <SelectField
                  value={chapterFilter}
                  options={chapterOptions}
                  size="sm"
                  onChange={setChapterFilter}
                  ariaLabel="按章节筛选"
                  testId="qb-bank-questions-chapter-filter"
                />
              </div>
            )}
            {typeCounts.length > 1 && (
              <div className="qb-browser-filters__select">
                <SelectField
                  value={typeFilter}
                  options={typeOptions}
                  size="sm"
                  onChange={setTypeFilter}
                  ariaLabel="按题型筛选"
                  testId="qb-bank-questions-type-filter"
                />
              </div>
            )}
          </div>
        )}
        <div className="qb-browser-filters__group">
          <button
            type="button"
            className={`qb-chip-btn${onlyWrong ? " is-active" : ""}`}
            aria-pressed={onlyWrong}
            onClick={() => setOnlyWrong((v) => !v)}
          >
            仅错题
          </button>
          <button
            type="button"
            className={`qb-chip-btn${onlyFavorite ? " is-active" : ""}`}
            aria-pressed={onlyFavorite}
            onClick={() => setOnlyFavorite((v) => !v)}
          >
            仅收藏
          </button>
        </div>
        {hasActiveFilter && (
          <button
            type="button"
            className="btn-ghost qb-browser-filters__reset"
            onClick={resetFilters}
          >
            重置
          </button>
        )}
      </div>

      <div className="qb-section-head">
        <span className="qb-section-title tabular" data-testid="qb-bank-questions-count">
          {loading ? "正在加载题目…" : `共 ${totalMatched} 题`}
        </span>
      </div>

      {loading && items.length === 0 ? (
        <EmptyStateCard
          busy
          icon={<BookOpen size={17} strokeWidth={1.8} />}
          title="正在读取题目列表"
          description="按题库顺序加载题目与掌握状态"
        />
      ) : loadError && items.length === 0 ? (
        <EmptyStateCard
          tone="error"
          role="alert"
          icon={<BookOpen size={17} strokeWidth={1.8} />}
          title="读取题目列表失败"
          description={loadError}
          actions={[
            {
              label: "重试",
              onClick: () => void fetchPage(0, false),
              showChevron: false,
            },
          ]}
        />
      ) : items.length === 0 ? (
        <EmptyStateCard
          icon={<Search size={17} strokeWidth={1.8} />}
          title="当前条件下没有题目"
          description="请放宽筛选条件或清空关键词"
          actions={
            hasActiveFilter
              ? [
                  {
                    label: "重置筛选",
                    variant: "ghost",
                    onClick: resetFilters,
                    showChevron: false,
                  },
                ]
              : undefined
          }
        />
      ) : (
        <>
          <div className="qb-list-surface" data-testid="qb-bank-questions-list">
            {items.map((item) => (
              <button
                key={item.id}
                type="button"
                className="qb-search-row"
                onClick={() => setEditingQuestion(item)}
                data-testid={`qb-manage-row-${item.id}`}
              >
                <div className="qb-search-row__head">
                  <div className="qb-search-row__meta">
                    <span className="qb-pill qb-pill--type">
                      {getQuestionTypeDisplayLabel(item)}
                    </span>
                    {item.chapter && <span>{item.chapter}</span>}
                    {item.section && <span>· {item.section}</span>}
                    {item.state.isWrong && (
                      <span className="qb-pill">
                        {item.state.wrongReason === "unknown" ? "不会" : "错题"}
                      </span>
                    )}
                    {item.state.isFavorite && (
                      <Star
                        size={12}
                        strokeWidth={2}
                        fill="currentColor"
                        aria-label="已收藏"
                      />
                    )}
                  </div>
                  <Pencil
                    size={13}
                    strokeWidth={1.8}
                    className="qb-search-row__edit-icon"
                    aria-hidden="true"
                  />
                </div>
                <div className="qb-search-row__stem">{item.stem}</div>
              </button>
            ))}
          </div>

          {items.length < totalMatched && (
            <div className="qb-load-more-wrap">
              <button
                type="button"
                className="qb-light-btn tabular"
                disabled={loadingMore}
                onClick={() => void fetchPage(items.length, true)}
                data-testid="qb-bank-questions-load-more"
              >
                {loadingMore
                  ? "加载中..."
                  : `加载更多（已显示 ${items.length}/${totalMatched}）`}
              </button>
            </div>
          )}
        </>
      )}

      <QuestionEditModal
        open={Boolean(editingQuestion)}
        question={editingQuestion}
        onClose={() => setEditingQuestion(null)}
        onSaved={(updated) => {
          setItems((prev) =>
            prev.map((q) => (q.id === updated.id ? updated : q))
          );
          onQuestionsChanged("已保存题目修改");
        }}
        onDeleted={(deletedId) => {
          setItems((prev) => prev.filter((q) => q.id !== deletedId));
          setTotalMatched((prev) => Math.max(0, prev - 1));
          onQuestionsChanged("已删除题目");
        }}
      />
    </div>
  );
}
