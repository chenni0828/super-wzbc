import { useEffect, useMemo, useRef, useState } from "react";
import {
  AlertCircle,
  ChevronLeft,
  ChevronRight,
  Hourglass,
  Pin,
  Plus,
  Repeat,
} from "lucide-react";
import { EmptyStateCard } from "../../shared/EmptyStateCard";
import {
  FloatingNotice,
  type FloatingNoticeTone,
} from "../../shared/FloatingNotice";
import {
  readMemorySnapshot,
  snapshotGeneration,
  writeMemorySnapshot,
} from "../../shared/snapshotCache";
import { useLiveClock } from "../../shared/useLiveClock";
import { useSnapshotRequests } from "../../shared/useSnapshotRequests";
import {
  deleteCountdown,
  listCountdownExamCandidates,
  listCountdowns,
  toggleCountdownPin,
} from "./api";
import { CountdownDetailSheet } from "./CountdownDetailSheet";
import { CountdownFormModal } from "./CountdownFormModal";
import {
  evaluateCountdowns,
  formatFullDateWithWeekday,
  groupEvaluatedCountdowns,
  selectFeaturedCountdown,
  type EvaluatedCountdown,
} from "./dateUtils";
import {
  COUNTDOWN_CATEGORIES,
  COUNTDOWN_CATEGORY_LABELS,
  COUNTDOWN_REPEAT_SHORT_LABELS,
  type CountdownCategory,
  type CountdownExamCandidate,
  type CountdownItem,
} from "./types";
import { COUNTDOWN_LIST_CACHE_KEY } from "./useCountdownEntryStatus";
import "./countdown.css";

interface CountdownDetailPageProps {
  refreshKey?: number;
  showBackButton?: boolean;
  backLabel?: string;
  onBack: () => void;
}

type CategoryFilter = "all" | CountdownCategory;

export function CountdownDetailPage({
  refreshKey = 0,
  showBackButton = true,
  backLabel = "功能",
  onBack,
}: CountdownDetailPageProps) {
  const [items, setItems] = useState<CountdownItem[]>(
    () =>
      readMemorySnapshot<CountdownItem[]>(COUNTDOWN_LIST_CACHE_KEY, refreshKey) ??
      []
  );
  const [examCandidates, setExamCandidates] = useState<CountdownExamCandidate[]>(
    []
  );
  const [activeCategory, setActiveCategory] = useState<CategoryFilter>("all");
  const [formOpen, setFormOpen] = useState(false);
  const [editingItem, setEditingItem] = useState<CountdownItem | null>(null);
  const [selectedItemId, setSelectedItemId] = useState<string | null>(null);

  const [isLoading, setIsLoading] = useState(
    () =>
      readMemorySnapshot<CountdownItem[]>(COUNTDOWN_LIST_CACHE_KEY, refreshKey) ===
      null
  );
  const [hasLoadError, setHasLoadError] = useState(false);
  const [loadErrorMessage, setLoadErrorMessage] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [feedbackTone, setFeedbackTone] = useState<FloatingNoticeTone>("info");

  const loadErrorRef = useRef<string | null>(null);
  const { mountedRef, busyMode, beginRead, runAction, reloadTick, reload } =
    useSnapshotRequests<"pin" | "delete">();
  const busy = busyMode !== null;

  const nowMs = useLiveClock({
    intervalMs: "midnight",
    enabled: items.length > 0,
  });

  useEffect(() => {
    const isCurrent = beginRead();
    if (!isCurrent) return;
    const generation = snapshotGeneration(COUNTDOWN_LIST_CACHE_KEY);
    if (
      readMemorySnapshot<CountdownItem[]>(COUNTDOWN_LIST_CACHE_KEY, refreshKey) ===
      null
    ) {
      setIsLoading(true);
    }

    void listCountdowns().then((res) => {
      if (
        !isCurrent() ||
        snapshotGeneration(COUNTDOWN_LIST_CACHE_KEY) !== generation
      ) {
        return;
      }
      setIsLoading(false);
      if (!res.ok) {
        const message = res.message || "读取本地倒计时失败";
        loadErrorRef.current = message;
        setHasLoadError(true);
        setLoadErrorMessage(message);
        setFeedbackTone("error");
        setFeedback(message);
        return;
      }
      if (loadErrorRef.current !== null) {
        loadErrorRef.current = null;
        setFeedback(null);
      }
      setHasLoadError(false);
      setLoadErrorMessage(null);
      const nextItems = res.data ?? [];
      setItems(nextItems);
      writeMemorySnapshot(COUNTDOWN_LIST_CACHE_KEY, nextItems, refreshKey);
    });
  }, [refreshKey, reloadTick, beginRead]);

  useEffect(() => {
    let active = true;
    void listCountdownExamCandidates()
      .then((res) => {
        if (!active || !res.ok || !res.data) return;
        setExamCandidates(res.data);
      })
      .catch(() => {
        // 教务考试候选为可选增强，失败不阻塞主流程
      });
    return () => {
      active = false;
    };
  }, [refreshKey]);

  const evaluatedAll = useMemo(
    () => evaluateCountdowns(items, nowMs),
    [items, nowMs]
  );

  const featured = useMemo(
    () => selectFeaturedCountdown(evaluatedAll),
    [evaluatedAll]
  );

  const categoryCounts = useMemo(() => {
    const counts: Record<CountdownCategory, number> = {
      study: 0,
      holiday: 0,
      life: 0,
      anniversary: 0,
    };
    for (const item of items) {
      counts[item.category] += 1;
    }
    return counts;
  }, [items]);

  const filteredEvaluated = useMemo(() => {
    if (activeCategory === "all") return evaluatedAll;
    return evaluatedAll.filter((entry) => entry.item.category === activeCategory);
  }, [evaluatedAll, activeCategory]);

  const { upcoming, past } = useMemo(
    () => groupEvaluatedCountdowns(filteredEvaluated),
    [filteredEvaluated]
  );

  const totalUpcomingCount = useMemo(
    () => evaluatedAll.filter((entry) => entry.metrics.signedDays >= 0).length,
    [evaluatedAll]
  );

  const selectedItem = useMemo(
    () =>
      selectedItemId
        ? items.find((item) => item.id === selectedItemId) ?? null
        : null,
    [items, selectedItemId]
  );

  const existingExamRefs = useMemo(() => {
    const set = new Set<string>();
    for (const item of items) {
      if (item.sourceExamRef) set.add(item.sourceExamRef);
    }
    return set;
  }, [items]);

  const openCreateModal = () => {
    setEditingItem(null);
    setFormOpen(true);
  };

  const openEditModal = (item: CountdownItem) => {
    setSelectedItemId(null);
    setEditingItem(item);
    setFormOpen(true);
  };

  const handleSaved = (saved: CountdownItem, message: string) => {
    setFormOpen(false);
    setEditingItem(null);
    setItems((prev) => {
      const normalized = saved.isPinned
        ? prev.map((it) => (it.id === saved.id ? it : { ...it, isPinned: false }))
        : prev;
      const exists = normalized.some((it) => it.id === saved.id);
      const next = exists
        ? normalized.map((it) => (it.id === saved.id ? saved : it))
        : [saved, ...normalized];
      writeMemorySnapshot(COUNTDOWN_LIST_CACHE_KEY, next, refreshKey);
      return next;
    });
    setFeedbackTone("info");
    setFeedback(message);
  };

  const handleTogglePin = (item: CountdownItem) =>
    runAction("pin", async () => {
      const res = await toggleCountdownPin(item.id, !item.isPinned);
      if (!mountedRef.current) return;
      if (!res.ok || !res.data) {
        setFeedbackTone("error");
        setFeedback(res.message || "更新置顶状态失败");
        return;
      }
      const updated = res.data;
      setItems((prev) => {
        const next = prev.map((it) => {
          if (it.id === updated.id) return updated;
          return updated.isPinned ? { ...it, isPinned: false } : it;
        });
        writeMemorySnapshot(COUNTDOWN_LIST_CACHE_KEY, next, refreshKey);
        return next;
      });
      setFeedbackTone("info");
      setFeedback(res.message);
    });

  const handleDelete = (item: CountdownItem) =>
    runAction("delete", async () => {
      const res = await deleteCountdown(item.id);
      if (!mountedRef.current) return;
      if (!res.ok) {
        setFeedbackTone("error");
        setFeedback(res.message || "删除关键日子失败");
        return;
      }
      setSelectedItemId(null);
      setItems((prev) => {
        const next = prev.filter((it) => it.id !== item.id);
        writeMemorySnapshot(COUNTDOWN_LIST_CACHE_KEY, next, refreshKey);
        return next;
      });
      setFeedbackTone("info");
      setFeedback(res.message || "已删除关键日子");
    });

  const handleRetryLoad = () => {
    loadErrorRef.current = null;
    setFeedback(null);
    setHasLoadError(false);
    setIsLoading(true);
    reload();
  };

  const subtitleText =
    items.length > 0
      ? `共 ${items.length} 个关键日子 · ${totalUpcomingCount} 个即将到来`
      : "记录考试、放假、生日与重要节点";

  const renderRow = (entry: EvaluatedCountdown) => {
    const { item, metrics } = entry;
    const repeatShort = COUNTDOWN_REPEAT_SHORT_LABELS[item.repeatRule];
    const metaParts = [
      COUNTDOWN_CATEGORY_LABELS[item.category],
      repeatShort || null,
      metrics.occurrenceLabel,
      metrics.progress ? `已过 ${metrics.progress.percent}%` : null,
    ].filter(Boolean);

    return (
      <li
        key={item.id}
        className={`countdown-row-wrap${metrics.isDimmedPast ? " is-ended" : ""}`}
      >
        <button
          type="button"
          className="countdown-row"
          onClick={() => setSelectedItemId(item.id)}
          data-testid={`countdown-row-${item.id}`}
        >
          <div className="countdown-row__date tabular">
            <span className="countdown-row__md">{metrics.effectiveMonthDay}</span>
            <span className="countdown-row__week">{metrics.effectiveWeekday}</span>
          </div>

          <div className="countdown-row__main">
            <span className="countdown-row__title-line">
              {item.isPinned && (
                <Pin
                  size={12}
                  strokeWidth={2.2}
                  className="countdown-row__pin-icon"
                  aria-label="已置顶"
                />
              )}
              <span className="countdown-row__title">{item.title}</span>
            </span>
            <span className="countdown-row__meta tabular">
              {metaParts.join(" · ")}
            </span>
          </div>

          <span
            className={`countdown-badge tabular${metrics.phase === "today" ? " countdown-badge--today" : ""}${metrics.isDimmedPast ? " is-ended" : ""}`}
          >
            {metrics.badgeText}
          </span>
        </button>
      </li>
    );
  };

  return (
    <div className="countdown-detail">
      <header className="subpage-topbar">
        {showBackButton ? (
          <button
            type="button"
            className="subpage-topbar__back"
            onClick={onBack}
            data-testid="subpage-back-btn"
          >
            <ChevronLeft size={18} strokeWidth={2} aria-hidden="true" />
            <span>{backLabel}</span>
          </button>
        ) : (
          <span className="subpage-topbar__spacer" aria-hidden="true" />
        )}

        <h1 className="subpage-topbar__title">倒计时</h1>

        <div className="subpage-topbar__right">
          <button
            type="button"
            className="subpage-topbar__action subpage-topbar__action--primary"
            onClick={openCreateModal}
            disabled={busy}
            data-testid="countdown-add-btn"
          >
            <Plus size={15} strokeWidth={2.2} aria-hidden="true" />
            <span>添加</span>
          </button>
        </div>
      </header>

      <p className="subpage-subtitle tabular" data-testid="countdown-subtitle">
        {subtitleText}
      </p>

      <FloatingNotice
        message={feedback}
        tone={hasLoadError || feedbackTone === "error" ? "error" : "info"}
        actions={
          hasLoadError
            ? [
                {
                  label: "重试",
                  disabled: busy || isLoading,
                  onClick: handleRetryLoad,
                },
              ]
            : undefined
        }
        onClose={() => setFeedback(null)}
      />

      {items.length === 0 ? (
        isLoading ? (
          <EmptyStateCard
            busy
            ariaLabel="关键日子倒计时"
            icon={<Hourglass size={17} strokeWidth={1.8} />}
            title="正在读取倒计时"
            description="正在读取本地关键日子记录，请稍候"
          />
        ) : hasLoadError ? (
          <EmptyStateCard
            tone="error"
            role="alert"
            ariaLabel="关键日子倒计时"
            icon={<AlertCircle size={17} strokeWidth={1.9} />}
            title="倒计时读取失败"
            description={loadErrorMessage ?? "读取本地倒计时记录失败"}
            actions={[
              {
                label: "重试",
                disabled: busy || isLoading,
                onClick: handleRetryLoad,
                showChevron: false,
              },
            ]}
          />
        ) : (
          <EmptyStateCard
            ariaLabel="关键日子倒计时"
            icon={<Hourglass size={17} strokeWidth={1.8} />}
            title="还没有添加关键日子"
            description="添加四六级、考研、寒暑假、生日或纪念日，支持正倒数、置顶与周期重复。"
            actions={[
              {
                label: "添加第一个日子",
                onClick: openCreateModal,
                testId: "countdown-empty-add-btn",
              },
            ]}
          />
        )
      ) : (
        <>
          {/* 顶部唯一视觉焦点：置顶或最近即将到来的倒计时主卡 */}
          {featured && (
            <button
              type="button"
              className="countdown-hero"
              onClick={() => setSelectedItemId(featured.item.id)}
              data-testid="countdown-hero-card"
            >
              <div className="countdown-hero__top">
                <div className="countdown-hero__tags">
                  {featured.item.isPinned && (
                    <span className="countdown-hero__tag countdown-hero__tag--pin">
                      <Pin size={11} strokeWidth={2.2} aria-hidden="true" />
                      <span>置顶</span>
                    </span>
                  )}
                  <span className="countdown-hero__tag">
                    {COUNTDOWN_CATEGORY_LABELS[featured.item.category]}
                  </span>
                  {featured.item.repeatRule !== "none" && (
                    <span className="countdown-hero__tag">
                      <Repeat size={11} strokeWidth={2} aria-hidden="true" />
                      <span>
                        {COUNTDOWN_REPEAT_SHORT_LABELS[featured.item.repeatRule]}
                      </span>
                    </span>
                  )}
                </div>

                <ChevronRight
                  size={16}
                  strokeWidth={1.8}
                  className="countdown-hero__chevron"
                  aria-hidden="true"
                />
              </div>

              <div className="countdown-hero__headline">
                <span className="countdown-hero__title">{featured.item.title}</span>
                <span className="countdown-hero__phrase">
                  {featured.metrics.leadPhrase}
                </span>
              </div>

              <div className="countdown-hero__bottom">
                <div className="countdown-hero__figure tabular">
                  {featured.metrics.phase === "today" ? (
                    <span className="countdown-hero__today-pill">今天</span>
                  ) : (
                    <>
                      <span className="countdown-hero__number">
                        {featured.metrics.displayDays}
                      </span>
                      <span className="countdown-hero__unit">天</span>
                    </>
                  )}
                </div>

                <div className="countdown-hero__meta tabular">
                  <span>
                    {formatFullDateWithWeekday(featured.metrics.effectiveDate)}
                  </span>
                  {(featured.metrics.occurrenceLabel ||
                    featured.metrics.humanBreakdown) && (
                    <span className="countdown-hero__meta-sub">
                      {[
                        featured.metrics.occurrenceLabel,
                        featured.metrics.humanBreakdown,
                      ]
                        .filter(Boolean)
                        .join(" · ")}
                    </span>
                  )}
                </div>
              </div>

              {featured.metrics.progress && (
                <div className="countdown-progress">
                  <div className="countdown-progress__track" aria-hidden="true">
                    <div
                      className="countdown-progress__fill"
                      style={{
                        transform: `scaleX(${featured.metrics.progress.percent / 100})`,
                      }}
                    />
                  </div>
                  <div className="countdown-progress__meta tabular">
                    <span>{featured.item.startDate} 起</span>
                    <span>已过 {featured.metrics.progress.percent}%</span>
                  </div>
                </div>
              )}
            </button>
          )}

          {/* 分类筛选栏 */}
          <div
            className="countdown-filters"
            role="tablist"
            aria-label="按分类筛选倒计时"
          >
            <button
              type="button"
              role="tab"
              aria-selected={activeCategory === "all"}
              className={`countdown-filter-pill tabular${activeCategory === "all" ? " is-active" : ""}`}
              onClick={() => setActiveCategory("all")}
              data-testid="countdown-filter-all"
            >
              全部 {items.length}
            </button>
            {COUNTDOWN_CATEGORIES.map((cat) => {
              const count = categoryCounts[cat.id];
              const active = activeCategory === cat.id;
              return (
                <button
                  key={cat.id}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  className={`countdown-filter-pill tabular${active ? " is-active" : ""}`}
                  onClick={() => setActiveCategory(cat.id)}
                  data-testid={`countdown-filter-${cat.id}`}
                >
                  {count > 0 ? `${cat.label} ${count}` : cat.label}
                </button>
              );
            })}
          </div>

          {filteredEvaluated.length === 0 ? (
            <EmptyStateCard
              tone="surface"
              icon={<Hourglass size={16} strokeWidth={1.8} />}
              title={`「${COUNTDOWN_CATEGORY_LABELS[activeCategory as CountdownCategory]}」分类下暂无日子`}
              description="你可以直接在此分类下添加新的关键日子，或切换查看全部。"
              actions={[
                {
                  label: "添加日子",
                  onClick: openCreateModal,
                },
                {
                  label: "查看全部",
                  variant: "ghost",
                  onClick: () => setActiveCategory("all"),
                },
              ]}
            />
          ) : (
            <div className="countdown-groups" aria-label="关键日子列表">
              {upcoming.length > 0 && (
                <section className="countdown-group">
                  <h2 className="countdown-group__head tabular">
                    即将到来 · {upcoming.length}
                  </h2>
                  <ul className="countdown-list">{upcoming.map(renderRow)}</ul>
                </section>
              )}

              {past.length > 0 && (
                <section className="countdown-group">
                  <h2 className="countdown-group__head tabular">
                    正数纪念与已过去 · {past.length}
                  </h2>
                  <ul className="countdown-list">{past.map(renderRow)}</ul>
                </section>
              )}
            </div>
          )}
        </>
      )}

      <p className="countdown-footnote">
        本地存储 · 退出智慧门户或学习通账号不会清除倒计时
      </p>

      <CountdownFormModal
        open={formOpen}
        editingItem={editingItem}
        defaultCategory={activeCategory === "all" ? "study" : activeCategory}
        examCandidates={examCandidates}
        existingExamRefs={existingExamRefs}
        onClose={() => {
          setFormOpen(false);
          setEditingItem(null);
        }}
        onSaved={handleSaved}
      />

      <CountdownDetailSheet
        item={selectedItem}
        nowMs={nowMs}
        busy={busy}
        onClose={() => setSelectedItemId(null)}
        onEdit={openEditModal}
        onTogglePin={handleTogglePin}
        onDelete={handleDelete}
      />
    </div>
  );
}
