import {
  useId,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import {
  buildDailyElectricitySeries,
  computeNiceYAxis,
  computePointX,
  computePointY,
  computeSeriesStats,
  findNearestPointIndex,
  formatAxisTickValue,
  getAvailableChartRanges,
  getPointMetricValue,
  pickXAxisLabelIndices,
  resolveDefaultChartRange,
  sliceElectricitySeries,
  type ElectricityChartMetric,
  type ElectricityChartRange,
} from "./chartUtils";
import type { ElectricityUsageRecord } from "./types";

interface ElectricityTrendChartProps {
  usageRecords: readonly ElectricityUsageRecord[];
  avgDailyKwh?: number | null;
  hasSynced?: boolean;
}

const VIEW_WIDTH = 420;
const VIEW_HEIGHT = 178;
const PAD_RIGHT = 12;
const PAD_TOP = 16;
const PAD_BOTTOM = 26;

export function ElectricityTrendChart({
  usageRecords,
  avgDailyKwh = null,
  hasSynced = false,
}: ElectricityTrendChartProps) {
  const gradientId = useId();
  const svgRef = useRef<SVGSVGElement | null>(null);
  const draggingRef = useRef(false);
  const pointerDownXRef = useRef<number | null>(null);
  const pointerMovedRef = useRef(false);

  const [metric, setMetric] = useState<ElectricityChartMetric>("usage");
  const [selectedRange, setSelectedRange] =
    useState<ElectricityChartRange | null>(null);
  const [activeIndex, setActiveIndex] = useState<number | null>(null);
  const [pinned, setPinned] = useState(false);

  const dailySeries = useMemo(
    () => buildDailyElectricitySeries(usageRecords),
    [usageRecords]
  );

  const rangeOptions = useMemo(
    () => getAvailableChartRanges(dailySeries.length),
    [dailySeries.length]
  );

  const effectiveRange: ElectricityChartRange = useMemo(() => {
    if (
      selectedRange &&
      rangeOptions.some((option) => option.id === selectedRange)
    ) {
      return selectedRange;
    }
    return resolveDefaultChartRange(dailySeries.length);
  }, [selectedRange, rangeOptions, dailySeries.length]);

  const points = useMemo(
    () => sliceElectricitySeries(dailySeries, effectiveRange),
    [dailySeries, effectiveRange]
  );

  const stats = useMemo(
    () => computeSeriesStats(points, metric),
    [points, metric]
  );

  const showAvgRefLine =
    metric === "usage" &&
    avgDailyKwh != null &&
    Number.isFinite(avgDailyKwh) &&
    avgDailyKwh > 0 &&
    points.length > 0;

  const yAxis = useMemo(
    () =>
      computeNiceYAxis(
        points.map((pt) => getPointMetricValue(pt, metric)),
        showAvgRefLine ? avgDailyKwh : null
      ),
    [points, metric, showAvgRefLine, avgDailyKwh]
  );

  const padLeft = yAxis.max >= 1000 ? 44 : yAxis.max >= 100 ? 36 : 30;
  const plotWidth = VIEW_WIDTH - padLeft - PAD_RIGHT;
  const plotHeight = VIEW_HEIGHT - PAD_TOP - PAD_BOTTOM;
  const baselineY = PAD_TOP + plotHeight;

  const coords = useMemo(
    () =>
      points.map((pt, index) => ({
        point: pt,
        x: computePointX(index, points.length, padLeft, plotWidth),
        y: computePointY(
          getPointMetricValue(pt, metric),
          yAxis,
          PAD_TOP,
          plotHeight
        ),
      })),
    [points, padLeft, plotWidth, metric, yAxis, plotHeight]
  );

  const linePath = useMemo(() => {
    if (coords.length < 2) return "";
    return coords
      .map((c, idx) => `${idx === 0 ? "M" : "L"} ${c.x} ${c.y}`)
      .join(" ");
  }, [coords]);

  const areaPath = useMemo(() => {
    if (coords.length < 2) return "";
    const first = coords[0];
    const last = coords[coords.length - 1];
    return `${linePath} L ${last.x} ${baselineY} L ${first.x} ${baselineY} Z`;
  }, [coords, linePath, baselineY]);

  const avgRefY = useMemo(() => {
    if (!showAvgRefLine || avgDailyKwh == null) return null;
    return computePointY(avgDailyKwh, yAxis, PAD_TOP, plotHeight);
  }, [showAvgRefLine, avgDailyKwh, yAxis, plotHeight]);

  const xLabelIndices = useMemo(
    () => pickXAxisLabelIndices(points.length),
    [points.length]
  );

  const safeActiveIndex =
    activeIndex != null && activeIndex >= 0 && activeIndex < points.length
      ? activeIndex
      : null;
  const activeCoord =
    safeActiveIndex != null ? coords[safeActiveIndex] : null;
  const activePoint = activeCoord?.point ?? null;

  const hasRechargeInWindow = stats.rechargeDays > 0;
  const showAllDots = points.length <= 16;

  const resolveIndexFromPointer = (clientX: number): number | null => {
    const svg = svgRef.current;
    if (!svg || points.length === 0) return null;
    const rect = svg.getBoundingClientRect();
    if (rect.width <= 0) return null;
    return findNearestPointIndex({
      clientX,
      rectLeft: rect.left,
      rectWidth: rect.width,
      viewBoxWidth: VIEW_WIDTH,
      padLeft,
      plotWidth,
      count: points.length,
    });
  };

  const handleMetricChange = (next: ElectricityChartMetric) => {
    setMetric(next);
  };

  const handleRangeChange = (next: ElectricityChartRange) => {
    setSelectedRange(next);
    setActiveIndex(null);
    setPinned(false);
  };

  const togglePinAtIndex = (idx: number) => {
    if (pinned && safeActiveIndex === idx) {
      setPinned(false);
      setActiveIndex(null);
    } else {
      setActiveIndex(idx);
      setPinned(true);
    }
  };

  const handlePointerDown = (event: ReactPointerEvent<SVGSVGElement>) => {
    if (points.length === 0) return;
    draggingRef.current = true;
    pointerDownXRef.current = event.clientX;
    pointerMovedRef.current = false;
  };

  const handlePointerMove = (event: ReactPointerEvent<SVGSVGElement>) => {
    if (points.length === 0) return;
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
      if (idx != null) {
        setActiveIndex(idx);
      }
    }
  };

  const handlePointerUp = () => {
    draggingRef.current = false;
    pointerDownXRef.current = null;
  };

  const handlePointerLeave = (event: ReactPointerEvent<SVGSVGElement>) => {
    draggingRef.current = false;
    pointerDownXRef.current = null;
    if (event.pointerType === "mouse" && !pinned) {
      setActiveIndex(null);
    }
  };

  const handleSvgClick = (event: ReactMouseEvent<SVGSVGElement>) => {
    if (points.length === 0) return;
    if (pointerMovedRef.current) {
      pointerMovedRef.current = false;
      return;
    }
    const idx = resolveIndexFromPointer(event.clientX);
    if (idx != null) {
      togglePinAtIndex(idx);
    }
  };

  const handleKeyDown = (event: KeyboardEvent<SVGSVGElement>) => {
    if (points.length === 0) return;
    if (event.key === "ArrowLeft") {
      event.preventDefault();
      setPinned(true);
      setActiveIndex((prev) =>
        prev == null ? points.length - 1 : Math.max(0, prev - 1)
      );
    } else if (event.key === "ArrowRight") {
      event.preventDefault();
      setPinned(true);
      setActiveIndex((prev) =>
        prev == null ? 0 : Math.min(points.length - 1, prev + 1)
      );
    } else if (event.key === "Escape") {
      setPinned(false);
      setActiveIndex(null);
    }
  };

  const rangeScopeLabel =
    effectiveRange === "all"
      ? `共 ${points.length} 日`
      : `近 ${points.length} 日`;

  return (
    <section
      className="electricity-panel electricity-chart-panel"
      aria-label="用电趋势折线图"
      data-testid="electricity-trend-chart"
    >
      <div className="electricity-panel__head">
        <h2 className="electricity-panel__title">用电趋势</h2>

        <div
          className="electricity-tabs"
          role="tablist"
          aria-label="折线图指标维度"
        >
          <button
            type="button"
            role="tab"
            aria-selected={metric === "usage"}
            className={`electricity-tabs__item ${metric === "usage" ? "is-active" : ""}`}
            onClick={() => handleMetricChange("usage")}
            data-testid="electricity-chart-metric-usage"
          >
            日用电
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={metric === "balance"}
            className={`electricity-tabs__item ${metric === "balance" ? "is-active" : ""}`}
            onClick={() => handleMetricChange("balance")}
            data-testid="electricity-chart-metric-balance"
          >
            余电走势
          </button>
        </div>
      </div>

      {points.length === 0 ? (
        <div
          className="electricity-chart-empty"
          data-testid="electricity-chart-empty"
        >
          <p className="electricity-empty__title">暂无趋势数据</p>
          <p className="electricity-empty__desc">
            {hasSynced
              ? "当前寝室暂无可用于绘图的每日结算用电记录。"
              : "同步宿舍电费后，将自动基于每日结算读数绘制日用电与余电折线图。"}
          </p>
        </div>
      ) : (
        <>
          <div className="electricity-chart__meta-row">
            <div
              className="electricity-chart__readout tabular"
              data-testid="electricity-chart-readout"
              aria-live="polite"
            >
              {activePoint ? (
                <>
                  <strong className="electricity-chart__readout-primary">
                    {activePoint.date}
                  </strong>
                  <span className="electricity-chart__readout-sep" aria-hidden="true">
                    ·
                  </span>
                  {metric === "usage" ? (
                    <>
                      <span className="electricity-chart__readout-strong">
                        用电 {activePoint.usedKwh.toFixed(2)} 度
                      </span>
                      <span className="electricity-chart__readout-muted">
                        余 {activePoint.balanceKwh.toFixed(2)} 度
                      </span>
                    </>
                  ) : (
                    <>
                      <span className="electricity-chart__readout-strong">
                        结余 {activePoint.balanceKwh.toFixed(2)} 度
                      </span>
                      <span className="electricity-chart__readout-muted">
                        当日用电 {activePoint.usedKwh.toFixed(2)} 度
                      </span>
                    </>
                  )}
                  {activePoint.rechargedKwh > 0 && (
                    <span className="electricity-chart__readout-badge">
                      充 +{activePoint.rechargedKwh.toFixed(1)} 度
                    </span>
                  )}
                </>
              ) : metric === "usage" ? (
                <>
                  <span className="electricity-chart__readout-muted">
                    {rangeScopeLabel}
                  </span>
                  <span className="electricity-chart__readout-sep" aria-hidden="true">
                    ·
                  </span>
                  <span className="electricity-chart__readout-strong">
                    均耗 {stats.avg.toFixed(2)} 度/天
                  </span>
                  <span className="electricity-chart__readout-muted">
                    高 {stats.max.toFixed(1)} / 低 {stats.min.toFixed(1)} 度
                  </span>
                </>
              ) : (
                <>
                  <span className="electricity-chart__readout-muted">
                    {rangeScopeLabel}
                  </span>
                  <span className="electricity-chart__readout-sep" aria-hidden="true">
                    ·
                  </span>
                  <span className="electricity-chart__readout-strong">
                    最新 {stats.latest ? stats.latest.balanceKwh.toFixed(1) : "--"} 度
                  </span>
                  <span className="electricity-chart__readout-muted">
                    区间 {stats.min.toFixed(1)}–{stats.max.toFixed(1)} 度
                  </span>
                </>
              )}
            </div>

            {rangeOptions.length > 1 && (
              <div
                className="electricity-chart__ranges"
                role="group"
                aria-label="趋势时间范围"
              >
                {rangeOptions.map((option) => (
                  <button
                    key={option.id}
                    type="button"
                    aria-pressed={effectiveRange === option.id}
                    className={`electricity-chart__range-btn ${effectiveRange === option.id ? "is-active" : ""}`}
                    onClick={() => handleRangeChange(option.id)}
                    data-testid={`electricity-chart-range-${option.id}`}
                  >
                    {option.label}
                  </button>
                ))}
              </div>
            )}
          </div>

          <div className="electricity-chart__canvas">
            <svg
              ref={svgRef}
              className="electricity-chart__svg"
              viewBox={`0 0 ${VIEW_WIDTH} ${VIEW_HEIGHT}`}
              role="img"
              tabIndex={0}
              aria-label={
                metric === "usage"
                  ? `${rangeScopeLabel}每日用电量趋势折线图`
                  : `${rangeScopeLabel}每日结算剩余电量趋势折线图`
              }
              onPointerDown={handlePointerDown}
              onPointerMove={handlePointerMove}
              onPointerUp={handlePointerUp}
              onPointerCancel={handlePointerUp}
              onPointerLeave={handlePointerLeave}
              onClick={handleSvgClick}
              onKeyDown={handleKeyDown}
              data-testid="electricity-chart-svg"
            >
              <defs>
                <linearGradient id={gradientId} x1="0" y1="0" x2="0" y2="1">
                  <stop offset="0%" stopColor="currentColor" stopOpacity="0.1" />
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
                        isBase
                          ? "electricity-chart__axis-line"
                          : "electricity-chart__grid-line"
                      }
                    />
                    <text
                      x={padLeft - 6}
                      y={y + 3.5}
                      textAnchor="end"
                      className="electricity-chart__tick tabular"
                    >
                      {formatAxisTickValue(tick)}
                    </text>
                  </g>
                );
              })}

              {/* 日用电模式叠加近 7 日均耗参考虚线 */}
              {avgRefY != null && avgDailyKwh != null && (
                <g data-testid="electricity-chart-avg-line">
                  <line
                    x1={padLeft}
                    y1={avgRefY}
                    x2={VIEW_WIDTH - PAD_RIGHT}
                    y2={avgRefY}
                    className="electricity-chart__ref-line"
                  />
                  <text
                    x={VIEW_WIDTH - PAD_RIGHT}
                    y={avgRefY < PAD_TOP + 13 ? avgRefY + 11 : avgRefY - 4}
                    textAnchor="end"
                    className="electricity-chart__ref-label tabular"
                  >
                    7日均 {avgDailyKwh.toFixed(1)}
                  </text>
                </g>
              )}

              {/* 面积渐变填充与主折线 */}
              {areaPath && (
                <path
                  d={areaPath}
                  fill={`url(#${gradientId})`}
                  className="electricity-chart__area"
                />
              )}
              {linePath && (
                <path
                  d={linePath}
                  fill="none"
                  className="electricity-chart__line"
                  data-testid="electricity-chart-line"
                />
              )}

              {/* 选中状态的竖直引导线 */}
              {activeCoord && (
                <line
                  x1={activeCoord.x}
                  y1={PAD_TOP}
                  x2={activeCoord.x}
                  y2={baselineY}
                  className="electricity-chart__crosshair"
                />
              )}

              {/* 数据节点与点击靶点 */}
              {coords.map(({ point, x, y }, idx) => {
                const isActive = safeActiveIndex === idx;
                const isRecharge = point.rechargedKwh > 0;
                const isSingle = coords.length === 1;
                const visibleDot = isActive || isRecharge || isSingle || showAllDots;

                return (
                  <g
                    key={point.date}
                    className="electricity-chart__point-group"
                    data-testid={`electricity-chart-point-${point.date}`}
                    onClick={(e) => {
                      e.stopPropagation();
                      if (pointerMovedRef.current) {
                        pointerMovedRef.current = false;
                        return;
                      }
                      togglePinAtIndex(idx);
                    }}
                  >
                    <circle
                      cx={x}
                      cy={y}
                      r={10}
                      fill="transparent"
                      className="electricity-chart__hit"
                    />
                    {visibleDot && (
                      <circle
                        cx={x}
                        cy={y}
                        r={
                          isActive
                            ? 4.6
                            : isRecharge
                              ? 3.4
                              : isSingle
                                ? 4.2
                                : 2.3
                        }
                        className={
                          isActive
                            ? "electricity-chart__dot electricity-chart__dot--active"
                            : isRecharge
                              ? "electricity-chart__dot electricity-chart__dot--recharge"
                              : "electricity-chart__dot"
                        }
                      />
                    )}
                  </g>
                );
              })}

              {/* X 轴稀疏日期标签 */}
              {xLabelIndices.map((idx) => {
                const coord = coords[idx];
                if (!coord) return null;
                const anchor =
                  coords.length === 1
                    ? "middle"
                    : idx === 0
                      ? "start"
                      : idx === coords.length - 1
                        ? "end"
                        : "middle";
                return (
                  <text
                    key={`x-${coord.point.date}`}
                    x={coord.x}
                    y={VIEW_HEIGHT - 6}
                    textAnchor={anchor}
                    className="electricity-chart__tick tabular"
                  >
                    {coord.point.shortDate}
                  </text>
                );
              })}
            </svg>
          </div>

          <div className="electricity-chart__foot">
            <div className="electricity-chart__legend">
              <span className="electricity-chart__legend-item">
                <span className="electricity-chart__swatch electricity-chart__swatch--solid" />
                <span>{metric === "usage" ? "每日用电（度）" : "结算余电（度）"}</span>
              </span>
              {showAvgRefLine && (
                <span className="electricity-chart__legend-item">
                  <span className="electricity-chart__swatch electricity-chart__swatch--dashed" />
                  <span>近 7 日均耗</span>
                </span>
              )}
              {hasRechargeInWindow && (
                <span className="electricity-chart__legend-item">
                  <span className="electricity-chart__swatch electricity-chart__swatch--ring" />
                  <span>当日含充值</span>
                </span>
              )}
            </div>
            {points.length === 1 ? (
              <span className="electricity-chart__hint">
                再同步更多结算日数据后将连成折线
              </span>
            ) : pinned ? (
              <button
                type="button"
                className="electricity-chart__reset"
                onClick={() => {
                  setPinned(false);
                  setActiveIndex(null);
                }}
              >
                恢复区间汇总
              </button>
            ) : (
              <span className="electricity-chart__hint">点击或划动查看单日</span>
            )}
          </div>
        </>
      )}
    </section>
  );
}
