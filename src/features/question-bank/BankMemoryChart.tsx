import {
  memo,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { AlertCircle, Brain } from "lucide-react";
import { EmptyStateCard } from "../../shared/EmptyStateCard";
import {
  buildAreaPath,
  buildPolylinePath,
  computeCountYAxis,
  computePointX,
  computePointY,
  findNearestPointIndex,
  PERCENT_Y_AXIS,
  pickXAxisLabelIndices,
  resolveVisibleYAxisTickLabels,
  sliceForecastPoints,
  sliceTrendPoints,
  summarizeForecast,
  summarizeTrend,
  type ForecastRange,
  type MemoryChartTab,
  type TrendRange,
} from "./memoryChartUtils";
import type { BankMemoryAnalytics } from "./types";

interface BankMemoryChartProps {
  analytics: BankMemoryAnalytics | null;
  isGlobal?: boolean;
  loading: boolean;
  error: string | null;
  onReload: () => void;
}

const VIEW_WIDTH = 420;
const VIEW_HEIGHT = 186;
const PAD_RIGHT = 12;
const PAD_TOP = 18;
const PAD_BOTTOM = 26;
const MIN_OBSERVED_SAMPLES = 3;

export const BankMemoryChart = memo(function BankMemoryChart({
  analytics,
  isGlobal = false,
  loading,
  error,
  onReload,
}: BankMemoryChartProps) {
  const gradientId = useId();
  const svgRef = useRef<SVGSVGElement | null>(null);
  const svgRectRef = useRef<{ left: number; width: number } | null>(null);
  const draggingRef = useRef(false);
  const pointerDownXRef = useRef<number | null>(null);
  const pointerMovedRef = useRef(false);

  const [tab, setTab] = useState<MemoryChartTab>("forgetting");
  const [forecastRange, setForecastRange] = useState<ForecastRange>("7d");
  const [trendRange, setTrendRange] = useState<TrendRange>("14d");
  const [activeIndex, setActiveIndex] = useState<number | null>(null);
  const [pinned, setPinned] = useState(false);
  const [renderedWidth, setRenderedWidth] = useState(0);

  const hasChartData = Boolean(analytics && analytics.learnedCount > 0);

  useEffect(() => {
    const svg = svgRef.current;
    if (!svg || typeof ResizeObserver === "undefined") return;
    const measure = () => {
      svgRectRef.current = null;
      const width = svg.getBoundingClientRect().width;
      setRenderedWidth((prev) => (prev === width ? prev : width));
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(svg);
    return () => observer.disconnect();
  }, [hasChartData, tab]);

  const forecastPoints = useMemo(
    () =>
      analytics ? sliceForecastPoints(analytics.forecast14d, forecastRange) : [],
    [analytics, forecastRange]
  );

  const trendPoints = useMemo(
    () =>
      analytics ? sliceTrendPoints(analytics.dailyTrend30d, trendRange) : [],
    [analytics, trendRange]
  );

  const forgettingPoints = useMemo(
    () => analytics?.forgettingCurve ?? [],
    [analytics]
  );

  const pointCount =
    tab === "forecast"
      ? forecastPoints.length
      : tab === "forgetting"
        ? forgettingPoints.length
        : trendPoints.length;

  const forecastSummary = useMemo(
    () => summarizeForecast(forecastPoints),
    [forecastPoints]
  );

  const trendSummary = useMemo(
    () => summarizeTrend(trendPoints),
    [trendPoints]
  );

  const yAxis = useMemo(() => {
    if (tab === "forgetting") return PERCENT_Y_AXIS;
    if (tab === "forecast") {
      return computeCountYAxis(forecastPoints.map((pt) => pt.dueCount));
    }
    return computeCountYAxis(trendPoints.map((pt) => pt.totalCount));
  }, [tab, forecastPoints, trendPoints]);

  // 窄屏按实际渲染宽度补偿字号，防止 360px 下 SVG 刻度文字过小或粘连
  const tickFontSize = useMemo(() => {
    if (!(renderedWidth > 0)) return 10;
    const scale = renderedWidth / VIEW_WIDTH;
    const raw = Math.min(17, Math.max(10, 11 / scale));
    return Math.round(raw * 100) / 100;
  }, [renderedWidth]);

  const padLeft = useMemo(() => {
    const maxTickLen = yAxis.ticks.reduce((max, tick) => {
      const label = tab === "forgetting" ? `${tick}%` : String(tick);
      return Math.max(max, label.length);
    }, 2);
    return Math.min(
      64,
      Math.max(30, Math.ceil(maxTickLen * tickFontSize * 0.62 + 10))
    );
  }, [yAxis.ticks, tab, tickFontSize]);

  const plotWidth = VIEW_WIDTH - padLeft - PAD_RIGHT;
  const plotHeight = VIEW_HEIGHT - PAD_TOP - PAD_BOTTOM;
  const baselineY = PAD_TOP + plotHeight;

  const visibleTickLabels = useMemo(
    () =>
      resolveVisibleYAxisTickLabels(
        yAxis.ticks,
        yAxis,
        PAD_TOP,
        plotHeight,
        Math.max(12, tickFontSize * 1.2)
      ),
    [yAxis, plotHeight, tickFontSize]
  );

  const xLabelIndices = useMemo(
    () =>
      pickXAxisLabelIndices(
        pointCount,
        tab === "forgetting" ? 8 : forecastRange === "7d" && tab === "forecast" ? 7 : 5
      ),
    [pointCount, tab, forecastRange]
  );

  const primaryCoords = useMemo(() => {
    if (tab === "forecast") {
      return forecastPoints.map((pt, idx) => ({
        x: computePointX(idx, forecastPoints.length, padLeft, plotWidth),
        y: computePointY(pt.dueCount, yAxis, PAD_TOP, plotHeight),
      }));
    }
    if (tab === "forgetting") {
      return forgettingPoints.map((pt, idx) => ({
        x: computePointX(idx, forgettingPoints.length, padLeft, plotWidth),
        y: computePointY(
          pt.estimatedRetention ?? pt.standardRetention,
          yAxis,
          PAD_TOP,
          plotHeight
        ),
      }));
    }
    return trendPoints.map((pt, idx) => ({
      x: computePointX(idx, trendPoints.length, padLeft, plotWidth),
      y: computePointY(pt.totalCount, yAxis, PAD_TOP, plotHeight),
    }));
  }, [tab, forecastPoints, forgettingPoints, trendPoints, padLeft, plotWidth, yAxis, plotHeight]);

  const secondaryCoords = useMemo(() => {
    if (tab === "forgetting") {
      return forgettingPoints.map((pt, idx) => ({
        x: computePointX(idx, forgettingPoints.length, padLeft, plotWidth),
        y: computePointY(pt.standardRetention, yAxis, PAD_TOP, plotHeight),
      }));
    }
    if (tab === "trend") {
      return trendPoints.map((pt, idx) => ({
        x: computePointX(idx, trendPoints.length, padLeft, plotWidth),
        y: computePointY(pt.reviewCount, yAxis, PAD_TOP, plotHeight),
      }));
    }
    return [];
  }, [tab, forgettingPoints, trendPoints, padLeft, plotWidth, yAxis, plotHeight]);

  const observedDots = useMemo(() => {
    if (tab !== "forgetting") return [];
    return forgettingPoints
      .map((pt, idx) => {
        if (
          pt.observedRecall == null ||
          pt.sampleCount < MIN_OBSERVED_SAMPLES
        ) {
          return null;
        }
        return {
          idx,
          x: computePointX(idx, forgettingPoints.length, padLeft, plotWidth),
          y: computePointY(pt.observedRecall, yAxis, PAD_TOP, plotHeight),
          estY: primaryCoords[idx]?.y ?? baselineY,
          recall: pt.observedRecall,
          samples: pt.sampleCount,
        };
      })
      .filter((item): item is NonNullable<typeof item> => item !== null);
  }, [tab, forgettingPoints, padLeft, plotWidth, yAxis, plotHeight, primaryCoords, baselineY]);

  const primaryLinePath = useMemo(
    () => buildPolylinePath(primaryCoords),
    [primaryCoords]
  );
  const primaryAreaPath = useMemo(
    () => buildAreaPath(primaryCoords, baselineY),
    [primaryCoords, baselineY]
  );
  const secondaryLinePath = useMemo(
    () => buildPolylinePath(secondaryCoords),
    [secondaryCoords]
  );

  const examDayMarker = useMemo(() => {
    if (tab !== "forecast") return null;
    const idx = forecastPoints.findIndex((pt) => pt.isExamDay);
    if (idx < 0 || !primaryCoords[idx]) return null;
    return {
      idx,
      x: primaryCoords[idx].x,
      label: idx === 0 ? "今日考试" : "考试日",
    };
  }, [tab, forecastPoints, primaryCoords]);

  const safeActiveIndex =
    activeIndex != null && activeIndex >= 0 && activeIndex < pointCount
      ? activeIndex
      : null;
  const activeCoord =
    safeActiveIndex != null ? primaryCoords[safeActiveIndex] : null;

  const readSvgRect = (): { left: number; width: number } | null => {
    if (svgRectRef.current && svgRectRef.current.width > 0) {
      return svgRectRef.current;
    }
    const svg = svgRef.current;
    if (!svg) return null;
    const rect = svg.getBoundingClientRect();
    if (rect.width <= 0) return null;
    const cached = { left: rect.left, width: rect.width };
    svgRectRef.current = cached;
    return cached;
  };

  const resolveIndexFromPointer = (clientX: number): number | null => {
    const rect = readSvgRect();
    if (!rect) return null;
    return findNearestPointIndex({
      clientX,
      rectLeft: rect.left,
      rectWidth: rect.width,
      viewBoxWidth: VIEW_WIDTH,
      padLeft,
      plotWidth,
      count: pointCount,
    });
  };

  const resetPointerGesture = (event?: ReactPointerEvent<SVGSVGElement>) => {
    draggingRef.current = false;
    pointerDownXRef.current = null;
    pointerMovedRef.current = false;
    svgRectRef.current = null;
    if (
      event &&
      typeof event.currentTarget.hasPointerCapture === "function" &&
      event.currentTarget.hasPointerCapture(event.pointerId)
    ) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
  };

  const handleSwitchTab = (next: MemoryChartTab) => {
    setTab(next);
    setActiveIndex(null);
    setPinned(false);
  };

  const handlePointerDown = (event: ReactPointerEvent<SVGSVGElement>) => {
    if (pointCount === 0) return;
    if (event.pointerType === "mouse" && event.button !== 0) return;
    const rect = event.currentTarget.getBoundingClientRect();
    svgRectRef.current =
      rect.width > 0 ? { left: rect.left, width: rect.width } : null;
    draggingRef.current = true;
    pointerDownXRef.current = event.clientX;
    pointerMovedRef.current = false;
    if (typeof event.currentTarget.setPointerCapture === "function") {
      try {
        event.currentTarget.setPointerCapture(event.pointerId);
      } catch {
        // 忽略受限环境指针捕获失败
      }
    }
  };

  const handlePointerMove = (event: ReactPointerEvent<SVGSVGElement>) => {
    if (pointCount === 0) return;
    if (draggingRef.current && pointerDownXRef.current != null) {
      if (Math.abs(event.clientX - pointerDownXRef.current) > 3) {
        pointerMovedRef.current = true;
      }
      if (pointerMovedRef.current) {
        const idx = resolveIndexFromPointer(event.clientX);
        if (idx != null) {
          setActiveIndex(idx);
          setPinned(true);
        }
      }
      return;
    }
    if (event.pointerType === "mouse" && !pinned) {
      const idx = resolveIndexFromPointer(event.clientX);
      if (idx != null) setActiveIndex(idx);
    }
  };

  const handlePointerUp = (event: ReactPointerEvent<SVGSVGElement>) => {
    const wasDragging = draggingRef.current;
    const hadMoved = pointerMovedRef.current;
    const tapIdx =
      wasDragging && !hadMoved ? resolveIndexFromPointer(event.clientX) : null;
    resetPointerGesture(event);
    if (tapIdx != null) {
      if (pinned && safeActiveIndex === tapIdx) {
        setPinned(false);
        setActiveIndex(null);
      } else {
        setActiveIndex(tapIdx);
        setPinned(true);
      }
    }
  };

  const handlePointerLeave = (event: ReactPointerEvent<SVGSVGElement>) => {
    if (!draggingRef.current) svgRectRef.current = null;
    if (event.pointerType === "mouse" && !pinned && !draggingRef.current) {
      setActiveIndex(null);
    }
  };

  const handleKeyDown = (event: KeyboardEvent<SVGSVGElement>) => {
    if (pointCount === 0) return;
    if (event.key === "ArrowLeft") {
      event.preventDefault();
      setPinned(true);
      setActiveIndex((prev) =>
        prev == null ? pointCount - 1 : Math.max(0, prev - 1)
      );
    } else if (event.key === "ArrowRight") {
      event.preventDefault();
      setPinned(true);
      setActiveIndex((prev) =>
        prev == null ? 0 : Math.min(pointCount - 1, prev + 1)
      );
    } else if (event.key === "Escape") {
      setPinned(false);
      setActiveIndex(null);
    }
  };

  if (loading && !analytics) {
    return (
      <EmptyStateCard
        busy
        icon={<Brain size={17} strokeWidth={1.8} />}
        title="正在生成记忆曲线"
        description="正在汇总本题库的复习计划、记忆阶段与历史作答记录"
      />
    );
  }

  if (error && !analytics) {
    return (
      <EmptyStateCard
        tone="error"
        role="alert"
        icon={<AlertCircle size={17} strokeWidth={1.9} />}
        title="记忆曲线加载失败"
        description={error}
        actions={[{ label: "重试", onClick: onReload, showChevron: false }]}
      />
    );
  }

  if (!analytics || analytics.learnedCount === 0) {
    return (
      <EmptyStateCard
        icon={<Brain size={17} strokeWidth={1.8} />}
        testId="qb-curve-empty"
        title="尚未形成记忆曲线"
        description="完成今日学习或其他练习后，就能查看复习规划与学习趋势"
      />
    );
  }

  const dist = analytics.stageDistribution;
  const totalQ = Math.max(1, analytics.totalQuestions);
  const stageSegments = [
    {
      key: "long",
      label: "长期掌握",
      sub: "≥ 7 天",
      count: dist.longTerm,
      pct: (dist.longTerm / totalQ) * 100,
    },
    {
      key: "medium",
      label: "中期记忆",
      sub: "2–4 天",
      count: dist.mediumTerm,
      pct: (dist.mediumTerm / totalQ) * 100,
    },
    {
      key: "short",
      label: "短期巩固",
      sub: "≤ 1 天",
      count: dist.shortTerm,
      pct: (dist.shortTerm / totalQ) * 100,
    },
    {
      key: "unseen",
      label: "未学习",
      sub: "待首刷",
      count: dist.unseen,
      pct: (dist.unseen / totalQ) * 100,
    },
  ];

  const getXAxisLabel = (idx: number): string => {
    if (tab === "forecast") {
      return idx === 0 ? "今天" : forecastPoints[idx]?.label ?? "";
    }
    if (tab === "forgetting") {
      return forgettingPoints[idx]?.label ?? "";
    }
    return trendPoints[idx]?.label ?? "";
  };

  const renderReadout = () => {
    if (tab === "forecast") {
      const pt = safeActiveIndex != null ? forecastPoints[safeActiveIndex] : null;
      if (pt) {
        const dayTitle = safeActiveIndex === 0 ? `今天 (${pt.label})` : pt.date;
        return (
          <>
            <strong className="qb-chart__readout-strong">{dayTitle}</strong>
            <span className="qb-chart__readout-sep" aria-hidden="true">
              ·
            </span>
            <span className="qb-chart__readout-strong">
              计划复习 {pt.dueCount} 题
            </span>
            {safeActiveIndex === 0 && pt.overdueCount > 0 && (
              <span className="qb-chart__readout-muted">
                含逾期 {pt.overdueCount}
              </span>
            )}
            {safeActiveIndex === 0 && pt.dueCount > pt.dueNowCount && (
              <span className="qb-chart__readout-muted">
                已到期 {pt.dueNowCount}
              </span>
            )}
            {pt.isExamDay && (
              <span className="qb-chart__readout-badge">目标考试日</span>
            )}
          </>
        );
      }
      return (
        <>
          <span className="qb-chart__readout-muted">
            未来 {forecastPoints.length} 天
          </span>
          <span className="qb-chart__readout-sep" aria-hidden="true">
            ·
          </span>
          <span className="qb-chart__readout-strong">
            共 {forecastSummary.totalDue} 题到期
          </span>
          {forecastSummary.peakCount > 0 && (
            <span className="qb-chart__readout-muted">
              峰值 {forecastSummary.peakLabel}（{forecastSummary.peakCount} 题）
            </span>
          )}
        </>
      );
    }

    if (tab === "forgetting") {
      const pt =
        safeActiveIndex != null ? forgettingPoints[safeActiveIndex] : null;
      if (pt) {
        return (
          <>
            <strong className="qb-chart__readout-strong">
              间隔 {pt.label}
            </strong>
            <span className="qb-chart__readout-sep" aria-hidden="true">
              ·
            </span>
            <span className="qb-chart__readout-strong">
              我的曲线{" "}
              {pt.estimatedRetention != null
                ? `${Math.round(pt.estimatedRetention)}%`
                : "--"}
            </span>
            <span className="qb-chart__readout-muted">
              参考 {Math.round(pt.standardRetention)}%
            </span>
            {pt.observedRecall != null && pt.sampleCount > 0 && (
              <span className="qb-chart__readout-badge">
                实测 {Math.round(pt.observedRecall)}%（{pt.sampleCount} 次）
              </span>
            )}
          </>
        );
      }
      const day1 = forgettingPoints[2];
      const day7 = forgettingPoints[5];
      return (
        <>
          <span className="qb-chart__readout-strong">
            1天保持{" "}
            {day1?.estimatedRetention != null
              ? `${Math.round(day1.estimatedRetention)}%`
              : "--"}
          </span>
          <span className="qb-chart__readout-sep" aria-hidden="true">
            ·
          </span>
          <span className="qb-chart__readout-muted">
            7天{" "}
            {day7?.estimatedRetention != null
              ? `${Math.round(day7.estimatedRetention)}%`
              : "--"}
            （经典参考 {day7 ? Math.round(day7.standardRetention) : 23}%）
          </span>
        </>
      );
    }

    const pt = safeActiveIndex != null ? trendPoints[safeActiveIndex] : null;
    if (pt) {
      return (
        <>
          <strong className="qb-chart__readout-strong">{pt.date}</strong>
          <span className="qb-chart__readout-sep" aria-hidden="true">
            ·
          </span>
          <span className="qb-chart__readout-strong">
            共 {pt.totalCount} 题
          </span>
          <span className="qb-chart__readout-muted">
            新学 {pt.newCount} · 复习 {pt.reviewCount}
          </span>
          {pt.accuracyPct != null && (
            <span className="qb-chart__readout-badge">
              正确率 {pt.accuracyPct}%
            </span>
          )}
        </>
      );
    }

    return (
      <>
        <span className="qb-chart__readout-muted">
          近 {trendPoints.length} 天
        </span>
        <span className="qb-chart__readout-sep" aria-hidden="true">
          ·
        </span>
        <span className="qb-chart__readout-strong">
          共 {trendSummary.totalCount} 次
        </span>
        <span className="qb-chart__readout-muted">
          日均 {trendSummary.avgDaily} · 复习 {trendSummary.reviewCount}
          {trendSummary.accuracyPct != null
            ? ` · 正确率 ${trendSummary.accuracyPct}%`
            : ""}
        </span>
      </>
    );
  };

  return (
    <div className="qb-curve-stack" data-testid="qb-memory-analytics">
      {/* L1 顶部 3 格摘要指标 */}
      <section className="qb-kpi-strip tabular" aria-label="记忆核心指标">
        <div className="qb-kpi-card">
          <span className="qb-kpi-card__label">今日待复习</span>
          <span className="qb-kpi-card__val" data-testid="qb-curve-kpi-due">
            {analytics.dueTodayCount}
          </span>
          <span className="qb-kpi-card__sub">
            {analytics.overdueCount > 0
              ? `含逾期 ${analytics.overdueCount} 题`
              : analytics.dueNowCount > 0
                ? `立即可刷 ${analytics.dueNowCount} 题`
                : "今日节奏平稳"}
          </span>
        </div>

        <div className="qb-kpi-card">
          <span className="qb-kpi-card__label">当前保持率</span>
          <span
            className="qb-kpi-card__val"
            data-testid="qb-curve-kpi-retention"
          >
            {analytics.currentRetentionPct != null
              ? `${analytics.currentRetentionPct}%`
              : "--"}
          </span>
          <span className="qb-kpi-card__sub">
            已学 {analytics.learnedCount}/{analytics.totalQuestions} 题
          </span>
        </div>

        <div className="qb-kpi-card">
          <span className="qb-kpi-card__label">已掌握</span>
          <span
            className="qb-kpi-card__val"
            data-testid="qb-curve-kpi-mastered"
          >
            {analytics.masteredCount ?? dist.mediumTerm + dist.longTerm}
          </span>
          <span className="qb-kpi-card__sub">
            {`长期掌握 ${dist.longTerm} 题${
              !isGlobal &&
              analytics.daysUntilExam != null &&
              analytics.daysUntilExam >= 0
                ? analytics.daysUntilExam === 0
                  ? " · 今日考试"
                  : ` · 距考 ${analytics.daysUntilExam} 天`
                : ""
            }`}
          </span>
        </div>
      </section>

      {/* 主折线图卡片：三视图可切换（默认艾宾浩斯遗忘曲线） */}
      <section
        className="qb-chart-card"
        aria-label="个性化记忆折线图"
        data-testid="qb-memory-chart-card"
      >
        <div className="qb-chart-card__head">
          <h2 className="qb-section-title">个性化记忆曲线</h2>
          <div
            className="qb-chart-tabs"
            role="tablist"
            aria-label="记忆折线图维度"
          >
            <button
              type="button"
              role="tab"
              aria-selected={tab === "forgetting"}
              className={`qb-chart-tabs__btn${tab === "forgetting" ? " is-active" : ""}`}
              onClick={() => handleSwitchTab("forgetting")}
              data-testid="qb-chart-tab-forgetting"
            >
              遗忘曲线
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === "forecast"}
              className={`qb-chart-tabs__btn${tab === "forecast" ? " is-active" : ""}`}
              onClick={() => handleSwitchTab("forecast")}
              data-testid="qb-chart-tab-forecast"
            >
              复习规划
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === "trend"}
              className={`qb-chart-tabs__btn${tab === "trend" ? " is-active" : ""}`}
              onClick={() => handleSwitchTab("trend")}
              data-testid="qb-chart-tab-trend"
            >
              学习趋势
            </button>
          </div>
        </div>

        <div className="qb-chart__meta-row">
          <div
            className="qb-chart__readout tabular"
            data-testid="qb-chart-readout"
            aria-live="polite"
          >
            {renderReadout()}
          </div>

          {tab === "forecast" && (
            <div
              className="qb-chart__ranges"
              role="group"
              aria-label="复习规划范围"
            >
              {(["7d", "14d"] as const).map((r) => (
                <button
                  key={r}
                  type="button"
                  aria-pressed={forecastRange === r}
                  className={`qb-chart__range-btn${forecastRange === r ? " is-active" : ""}`}
                  onClick={() => {
                    setForecastRange(r);
                    setActiveIndex(null);
                    setPinned(false);
                  }}
                  data-testid={`qb-chart-range-${r}`}
                >
                  {r === "7d" ? "7天" : "14天"}
                </button>
              ))}
            </div>
          )}

          {tab === "trend" && (
            <div
              className="qb-chart__ranges"
              role="group"
              aria-label="学习趋势范围"
            >
              {(["7d", "14d", "30d"] as const).map((r) => (
                <button
                  key={r}
                  type="button"
                  aria-pressed={trendRange === r}
                  className={`qb-chart__range-btn${trendRange === r ? " is-active" : ""}`}
                  onClick={() => {
                    setTrendRange(r);
                    setActiveIndex(null);
                    setPinned(false);
                  }}
                  data-testid={`qb-chart-range-${r}`}
                >
                  {r === "7d" ? "7天" : r === "14d" ? "14天" : "30天"}
                </button>
              ))}
            </div>
          )}

          {tab === "forgetting" && (
            <span className="qb-chart__sample-pill tabular">
              独立回忆样本 {analytics.totalReviewPairs} 次
            </span>
          )}
        </div>

        <div className="qb-chart__canvas">
          <svg
            ref={svgRef}
            className="qb-chart__svg"
            style={
              {
                "--qb-chart-tick-size": `${tickFontSize}px`,
              } as CSSProperties
            }
            viewBox={`0 0 ${VIEW_WIDTH} ${VIEW_HEIGHT}`}
            role="img"
            tabIndex={0}
            aria-label={
              tab === "forecast"
                ? `未来 ${forecastPoints.length} 天每日待复习题量折线图`
                : tab === "forgetting"
                  ? "艾宾浩斯遗忘曲线与本题库记忆保持率对比折线图"
                  : `近 ${trendPoints.length} 天每日新学与复习趋势折线图`
            }
            onPointerDown={handlePointerDown}
            onPointerMove={handlePointerMove}
            onPointerUp={handlePointerUp}
            onPointerCancel={resetPointerGesture}
            onPointerLeave={handlePointerLeave}
            onKeyDown={handleKeyDown}
            data-testid="qb-chart-svg"
          >
            <defs>
              <linearGradient id={gradientId} x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" stopColor="currentColor" stopOpacity="0.11" />
                <stop offset="100%" stopColor="currentColor" stopOpacity="0" />
              </linearGradient>
            </defs>

            {/* 水平网格线与左侧 Y 轴刻度 */}
            {yAxis.ticks.map((tick, idx) => {
              const y = computePointY(tick, yAxis, PAD_TOP, plotHeight);
              const isBase = idx === 0;
              return (
                <g key={`${idx}-${tick}`}>
                  <line
                    x1={padLeft}
                    y1={y}
                    x2={VIEW_WIDTH - PAD_RIGHT}
                    y2={y}
                    className={
                      isBase ? "qb-chart__axis-line" : "qb-chart__grid-line"
                    }
                  />
                  {visibleTickLabels[idx] && (
                    <text
                      x={padLeft - 6}
                      y={y + tickFontSize * 0.35}
                      textAnchor="end"
                      className="qb-chart__tick tabular"
                    >
                      {tab === "forgetting" ? `${tick}%` : tick}
                    </text>
                  )}
                </g>
              );
            })}

            {/* 复习规划：目标考试日垂直虚线 */}
            {examDayMarker && (
              <g data-testid="qb-chart-exam-marker">
                <line
                  x1={examDayMarker.x}
                  y1={PAD_TOP}
                  x2={examDayMarker.x}
                  y2={baselineY}
                  className="qb-chart__ref-line"
                />
                <text
                  x={Math.min(
                    VIEW_WIDTH - PAD_RIGHT,
                    Math.max(padLeft + 18, examDayMarker.x)
                  )}
                  y={PAD_TOP - 4}
                  textAnchor={
                    examDayMarker.x > VIEW_WIDTH - 48
                      ? "end"
                      : examDayMarker.x < padLeft + 36
                        ? "start"
                        : "middle"
                  }
                  className="qb-chart__ref-label"
                >
                  {examDayMarker.label}
                </text>
              </g>
            )}

            {/* 主面积填充 */}
            {primaryAreaPath && (
              <path
                d={primaryAreaPath}
                fill={`url(#${gradientId})`}
                className="qb-chart__area"
              />
            )}

            {/* 次线（遗忘曲线标准参考虚线 / 学习趋势复习量虚线） */}
            {secondaryLinePath && (
              <path
                d={secondaryLinePath}
                fill="none"
                className={
                  tab === "forgetting"
                    ? "qb-chart__line qb-chart__line--reference"
                    : "qb-chart__line qb-chart__line--secondary"
                }
              />
            )}

            {/* 主折线 */}
            {primaryLinePath && (
              <path
                d={primaryLinePath}
                fill="none"
                className="qb-chart__line"
              />
            )}

            {/* 遗忘曲线：真实复习日志达标桶实测点 */}
            {observedDots.map((dot) => (
              <g key={`obs-${dot.idx}`} data-testid={`qb-chart-obs-${dot.idx}`}>
                <line
                  x1={dot.x}
                  y1={dot.estY}
                  x2={dot.x}
                  y2={dot.y}
                  className="qb-chart__obs-stem"
                />
                <circle
                  cx={dot.x}
                  cy={dot.y}
                  r={3.5}
                  className="qb-chart__dot qb-chart__dot--observed"
                />
              </g>
            ))}

            {/* 悬停 / 钉选十字准星 */}
            {activeCoord && (
              <line
                x1={activeCoord.x}
                y1={PAD_TOP}
                x2={activeCoord.x}
                y2={baselineY}
                className="qb-chart__crosshair"
              />
            )}

            {/* 主曲线节点圆点 */}
            {primaryCoords.map((coord, idx) => {
              const isActive = safeActiveIndex === idx;
              const isOverdueToday =
                tab === "forecast" &&
                idx === 0 &&
                (forecastPoints[0]?.overdueCount ?? 0) > 0;
              const showDot =
                isActive || isOverdueToday || pointCount <= 14;
              if (!showDot) return null;
              return (
                <circle
                  key={`pt-${idx}`}
                  cx={coord.x}
                  cy={coord.y}
                  r={isActive ? 4.2 : isOverdueToday ? 3.2 : 2.3}
                  className={
                    isActive
                      ? "qb-chart__dot qb-chart__dot--active"
                      : isOverdueToday
                        ? "qb-chart__dot qb-chart__dot--ring"
                        : "qb-chart__dot"
                  }
                />
              );
            })}

            {/* 底部 X 轴标签 */}
            {xLabelIndices.map((idx) => {
              const coord = primaryCoords[idx];
              if (!coord) return null;
              const anchor =
                idx === 0
                  ? "start"
                  : idx === pointCount - 1
                    ? "end"
                    : "middle";
              return (
                <text
                  key={`xl-${idx}`}
                  x={coord.x}
                  y={VIEW_HEIGHT - 6}
                  textAnchor={anchor}
                  className="qb-chart__tick tabular"
                >
                  {getXAxisLabel(idx)}
                </text>
              );
            })}
          </svg>
        </div>

        <div className="qb-chart__foot">
          <div className="qb-chart__legend">
            {tab === "forecast" ? (
              <>
                <span className="qb-chart__legend-item">
                  <span className="qb-chart__swatch qb-chart__swatch--solid" />
                  <span>每日到期题量</span>
                </span>
                {examDayMarker && (
                  <span className="qb-chart__legend-item">
                    <span className="qb-chart__swatch qb-chart__swatch--dashed" />
                    <span>目标考试日</span>
                  </span>
                )}
              </>
            ) : tab === "forgetting" ? (
              <>
                <span className="qb-chart__legend-item">
                  <span className="qb-chart__swatch qb-chart__swatch--solid" />
                  <span>
                    {isGlobal ? "全库个性化曲线" : "本题库记忆曲线"}
                  </span>
                </span>
                <span className="qb-chart__legend-item">
                  <span className="qb-chart__swatch qb-chart__swatch--dashed" />
                  <span>艾宾浩斯参考（重学节省率）</span>
                </span>
                <span className="qb-chart__legend-item">
                  <span className="qb-chart__swatch qb-chart__swatch--ring" />
                  <span>实测召回（≥3次）</span>
                </span>
              </>
            ) : (
              <>
                <span className="qb-chart__legend-item">
                  <span className="qb-chart__swatch qb-chart__swatch--solid" />
                  <span>当日总练习</span>
                </span>
                <span className="qb-chart__legend-item">
                  <span className="qb-chart__swatch qb-chart__swatch--dashed" />
                  <span>其中复习巩固</span>
                </span>
              </>
            )}
          </div>

          {pinned ? (
            <button
              type="button"
              className="qb-chart__reset"
              onClick={() => {
                setPinned(false);
                setActiveIndex(null);
              }}
            >
              恢复汇总
            </button>
          ) : (
            <span className="qb-chart__hint">滑动或点击曲线查看详情</span>
          )}
        </div>
      </section>

      {/* 底部 4 阶段记忆分布卡片 */}
      <section className="qb-stage-card" aria-label="记忆阶段分布">
        <div className="qb-stage-card__head">
          <h2 className="qb-section-title">记忆阶段分布</h2>
          <span className="qb-stage-card__total tabular">
            共 {analytics.totalQuestions} 题
          </span>
        </div>

        <div className="qb-stage-bar" role="img" aria-label="记忆阶段占比条">
          {stageSegments.map((seg) =>
            seg.count > 0 ? (
              <span
                key={seg.key}
                className={`qb-stage-bar__seg qb-stage-bar__seg--${seg.key}`}
                style={{ width: `${seg.pct}%` }}
                title={`${seg.label}：${seg.count} 题`}
              />
            ) : null
          )}
        </div>

        <div className="qb-stage-legend tabular">
          {stageSegments.map((seg) => (
            <div key={seg.key} className="qb-stage-legend__item">
              <span className="qb-stage-legend__head">
                <span
                  className={`qb-stage-legend__dot qb-stage-legend__dot--${seg.key}`}
                  aria-hidden="true"
                />
                <span className="qb-stage-legend__name">{seg.label}</span>
              </span>
              <span className="qb-stage-legend__val">
                <strong>{seg.count}</strong>
                <span className="qb-stage-legend__sub">{seg.sub}</span>
              </span>
            </div>
          ))}
        </div>
      </section>
    </div>
  );
});
