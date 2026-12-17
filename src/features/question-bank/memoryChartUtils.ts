import type { DailyReviewTrendPoint, ReviewForecastPoint } from "./types";

export type MemoryChartTab = "forecast" | "forgetting" | "trend";
export type ForecastRange = "7d" | "14d";
export type TrendRange = "7d" | "14d" | "30d";

export interface NiceYAxis {
  min: number;
  max: number;
  step: number;
  ticks: number[];
}

export const PERCENT_Y_AXIS: NiceYAxis = {
  min: 0,
  max: 100,
  step: 25,
  ticks: [0, 25, 50, 75, 100],
};

/**
 * 为非负整数题量折线计算美观整刻度 Y 轴（4~5 条网格线，全 0 时保底 0..4 防坍塌）。
 */
export function computeCountYAxis(values: readonly number[]): NiceYAxis {
  let maxVal = 0;
  for (const v of values) {
    if (Number.isFinite(v) && v > maxVal) {
      maxVal = v;
    }
  }
  const safeMax = Math.max(4, maxVal);
  const rawStep = safeMax / 4;
  const magnitude = Math.pow(10, Math.floor(Math.log10(rawStep)));
  const normalized = rawStep / magnitude;
  let niceBase = 1;
  if (normalized <= 1) niceBase = 1;
  else if (normalized <= 2) niceBase = 2;
  else if (normalized <= 2.5) niceBase = 2.5;
  else if (normalized <= 5) niceBase = 5;
  else niceBase = 10;

  const step = Math.max(1, Math.ceil(niceBase * magnitude));
  const top = Math.max(step * 4, Math.ceil(safeMax / step) * step);
  const ticks: number[] = [];
  for (let v = 0; v <= top; v += step) {
    ticks.push(v);
  }
  if (ticks[ticks.length - 1] < top) {
    ticks.push(top);
  }
  return { min: 0, max: ticks[ticks.length - 1], step, ticks };
}

export function computePointX(
  index: number,
  count: number,
  padLeft: number,
  plotWidth: number
): number {
  if (count <= 1) {
    return padLeft + plotWidth / 2;
  }
  return padLeft + (index / (count - 1)) * plotWidth;
}

export function computePointY(
  value: number,
  yAxis: NiceYAxis,
  padTop: number,
  plotHeight: number
): number {
  const span = yAxis.max - yAxis.min;
  if (span <= 0) {
    return padTop + plotHeight;
  }
  const clamped = Math.max(yAxis.min, Math.min(yAxis.max, value));
  const ratio = (clamped - yAxis.min) / span;
  return padTop + plotHeight - ratio * plotHeight;
}

export function buildPolylinePath(
  coords: ReadonlyArray<{ x: number; y: number }>
): string {
  if (coords.length < 2) return "";
  return coords
    .map(
      (pt, idx) =>
        `${idx === 0 ? "M" : "L"} ${pt.x.toFixed(2)} ${pt.y.toFixed(2)}`
    )
    .join(" ");
}

export function buildAreaPath(
  coords: ReadonlyArray<{ x: number; y: number }>,
  baselineY: number
): string {
  if (coords.length < 2) return "";
  const line = buildPolylinePath(coords);
  const first = coords[0];
  const last = coords[coords.length - 1];
  return `${line} L ${last.x.toFixed(2)} ${baselineY.toFixed(2)} L ${first.x.toFixed(2)} ${baselineY.toFixed(2)} Z`;
}

export function findNearestPointIndex(params: {
  clientX: number;
  rectLeft: number;
  rectWidth: number;
  viewBoxWidth: number;
  padLeft: number;
  plotWidth: number;
  count: number;
}): number | null {
  const { clientX, rectLeft, rectWidth, viewBoxWidth, padLeft, plotWidth, count } =
    params;
  if (count <= 0 || rectWidth <= 0) return null;
  if (count === 1) return 0;
  const svgX = ((clientX - rectLeft) / rectWidth) * viewBoxWidth;
  const ratio = (svgX - padLeft) / Math.max(1, plotWidth);
  const clamped = Math.max(0, Math.min(1, ratio));
  return Math.round(clamped * (count - 1));
}

export function pickXAxisLabelIndices(
  count: number,
  maxLabels = 5
): number[] {
  if (count <= 0) return [];
  if (count <= maxLabels) {
    return Array.from({ length: count }, (_, i) => i);
  }
  const indices = new Set<number>([0, count - 1]);
  const slots = Math.max(2, maxLabels - 1);
  for (let i = 1; i < slots; i += 1) {
    indices.add(Math.round((i * (count - 1)) / slots));
  }
  return Array.from(indices).sort((a, b) => a - b);
}

export function resolveVisibleYAxisTickLabels(
  ticks: readonly number[],
  yAxis: NiceYAxis,
  padTop: number,
  plotHeight: number,
  minSpacing: number
): boolean[] {
  const visible = ticks.map(() => false);
  let lastY: number | null = null;
  for (let i = ticks.length - 1; i >= 0; i -= 1) {
    const y = computePointY(ticks[i], yAxis, padTop, plotHeight);
    if (lastY === null || Math.abs(y - lastY) >= minSpacing) {
      visible[i] = true;
      lastY = y;
    }
  }
  return visible;
}

export function sliceForecastPoints(
  points: readonly ReviewForecastPoint[],
  range: ForecastRange
): ReviewForecastPoint[] {
  const count = range === "7d" ? 7 : 14;
  return points.slice(0, count);
}

export function sliceTrendPoints(
  points: readonly DailyReviewTrendPoint[],
  range: TrendRange
): DailyReviewTrendPoint[] {
  const count = range === "7d" ? 7 : range === "14d" ? 14 : 30;
  if (points.length <= count) return [...points];
  return points.slice(points.length - count);
}

export function summarizeForecast(points: readonly ReviewForecastPoint[]) {
  let totalDue = 0;
  let peakCount = 0;
  let peakLabel = "";
  let examLabel: string | null = null;

  points.forEach((pt, idx) => {
    totalDue += pt.dueCount;
    const displayLabel = idx === 0 ? "今天" : pt.label;
    if (pt.dueCount > peakCount) {
      peakCount = pt.dueCount;
      peakLabel = displayLabel;
    }
    if (pt.isExamDay) {
      examLabel = displayLabel;
    }
  });

  return { totalDue, peakCount, peakLabel, examLabel };
}

export function summarizeTrend(points: readonly DailyReviewTrendPoint[]) {
  let totalCount = 0;
  let newCount = 0;
  let reviewCount = 0;
  let passCount = 0;
  let activeDays = 0;

  for (const pt of points) {
    totalCount += pt.totalCount;
    newCount += pt.newCount;
    reviewCount += pt.reviewCount;
    passCount += pt.passCount;
    if (pt.totalCount > 0) activeDays += 1;
  }

  const avgDaily =
    points.length > 0 ? Math.round((totalCount / points.length) * 10) / 10 : 0;
  const accuracyPct =
    totalCount > 0 ? Math.round((passCount / totalCount) * 100) : null;

  return {
    totalCount,
    newCount,
    reviewCount,
    activeDays,
    avgDaily,
    accuracyPct,
  };
}
