import type { ElectricityUsageRecord } from "./types";

export type ElectricityChartMetric = "usage" | "balance";
export type ElectricityChartRange = "7d" | "14d" | "30d" | "all";

export interface DailyElectricityPoint {
  /** 日期 YYYY-MM-DD */
  date: string;
  /** 短日期 MM-DD */
  shortDate: string;
  /** 当日用电量（度，>= 0） */
  usedKwh: number;
  /** 当日充值度数（度，>= 0） */
  rechargedKwh: number;
  /** 当日结算剩余电量（度，欠费时为负数） */
  balanceKwh: number;
}

export interface ElectricityChartRangeOption {
  id: ElectricityChartRange;
  label: string;
}

export interface ElectricityChartStats {
  min: number;
  max: number;
  avg: number;
  total: number;
  rechargeDays: number;
  latest: DailyElectricityPoint | null;
}

export interface ChartYAxisScale {
  min: number;
  max: number;
  ticks: [number, number, number];
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function toShortDate(isoDate: string): string {
  const match = /^\d{4}-(\d{2}-\d{2})$/.exec(isoDate);
  return match ? match[1] : isoDate;
}

/**
 * 将后端按日期降序、且同日可能拆分为 usage + recharge 两条的明细列表，
 * 聚合归并为「按日期升序、每日唯一」的折线图序列。
 */
export function buildDailyElectricitySeries(
  records: readonly ElectricityUsageRecord[]
): DailyElectricityPoint[] {
  const byDate = new Map<string, DailyElectricityPoint>();
  const balanceSet = new Set<string>();

  for (const rec of records) {
    const date = rec.date?.trim();
    if (!date) continue;

    let entry = byDate.get(date);
    if (!entry) {
      const hasFiniteBalance = Number.isFinite(rec.balanceAfterKwh);
      entry = {
        date,
        shortDate: toShortDate(date),
        usedKwh: 0,
        rechargedKwh: 0,
        balanceKwh: hasFiniteBalance ? round2(rec.balanceAfterKwh) : 0,
      };
      byDate.set(date, entry);
      if (hasFiniteBalance) {
        balanceSet.add(date);
      }
    } else if (!balanceSet.has(date) && Number.isFinite(rec.balanceAfterKwh)) {
      // 输入按时间降序排列，同日仅保留首次遇到的最晚有效剩余电量，避免被较早记录覆盖
      entry.balanceKwh = round2(rec.balanceAfterKwh);
      balanceSet.add(date);
    }

    if (!Number.isFinite(rec.deltaKwh)) continue;

    if (rec.kind === "recharge") {
      if (rec.deltaKwh > 0) {
        entry.rechargedKwh = round2(entry.rechargedKwh + rec.deltaKwh);
      }
    } else if (rec.deltaKwh < 0) {
      entry.usedKwh = round2(entry.usedKwh + -rec.deltaKwh);
    }
  }

  return Array.from(byDate.values()).sort((a, b) =>
    a.date.localeCompare(b.date)
  );
}

/**
 * 根据总可用天数动态返回无冗余的时间范围选项。
 */
export function getAvailableChartRanges(
  totalDays: number
): ElectricityChartRangeOption[] {
  if (totalDays <= 7) {
    return [{ id: "all", label: "全部" }];
  }
  const options: ElectricityChartRangeOption[] = [{ id: "7d", label: "7日" }];
  if (totalDays > 14) {
    options.push({ id: "14d", label: "14日" });
  }
  if (totalDays > 30) {
    options.push({ id: "30d", label: "30日" });
  }
  options.push({ id: "all", label: "全部" });
  return options;
}

/**
 * 确定默认时间窗口：>14 天时默认展示近 14 日（移动端与桌面端疏密最适中），否则展示全部。
 */
export function resolveDefaultChartRange(
  totalDays: number
): ElectricityChartRange {
  return totalDays > 14 ? "14d" : "all";
}

export function sliceElectricitySeries(
  series: readonly DailyElectricityPoint[],
  range: ElectricityChartRange
): DailyElectricityPoint[] {
  switch (range) {
    case "7d":
      return series.slice(-7);
    case "14d":
      return series.slice(-14);
    case "30d":
      return series.slice(-30);
    case "all":
    default:
      return [...series];
  }
}

export function getPointMetricValue(
  point: DailyElectricityPoint,
  metric: ElectricityChartMetric
): number {
  return metric === "usage" ? point.usedKwh : point.balanceKwh;
}

export function computeSeriesStats(
  points: readonly DailyElectricityPoint[],
  metric: ElectricityChartMetric
): ElectricityChartStats {
  if (points.length === 0) {
    return {
      min: 0,
      max: 0,
      avg: 0,
      total: 0,
      rechargeDays: 0,
      latest: null,
    };
  }

  let min = Number.POSITIVE_INFINITY;
  let max = Number.NEGATIVE_INFINITY;
  let total = 0;
  let rechargeDays = 0;

  for (const pt of points) {
    const v = getPointMetricValue(pt, metric);
    if (v < min) min = v;
    if (v > max) max = v;
    total += v;
    if (pt.rechargedKwh > 0) {
      rechargeDays += 1;
    }
  }

  return {
    min: round2(min),
    max: round2(max),
    avg: round2(total / points.length),
    total: round2(total),
    rechargeDays,
    latest: points[points.length - 1],
  };
}

/**
 * 计算整洁的 3 档 Y 轴刻度，保证：
 * - 全为非负数时取 [0, 中值, 顶值]；
 * - 出现负数（欠费）时下界覆盖负值：正负混合取 [下界, 0, 顶值]，全为负取 [下界, 下界 / 2, 0]；
 * - 参考虚线（如 7 日均耗）不会超出坐标顶界；
 * - 全 0 数据自动兜底为 [0, 5, 10]，杜绝除零 NaN。
 */
function computeNiceUpperBound(raw: number): number {
  const padded = raw * 1.12;
  if (padded <= 1) return 1;
  const magnitude = Math.pow(10, Math.floor(Math.log10(padded)));
  const niceMultipliers = [1, 1.2, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10];
  for (const mul of niceMultipliers) {
    const candidate = mul * magnitude;
    if (candidate >= padded) {
      return round2(candidate);
    }
  }
  return round2(10 * magnitude);
}

export function computeNiceYAxis(
  values: readonly number[],
  refLine?: number | null
): ChartYAxisScale {
  let rawMax = 0;
  let rawMin = 0;
  for (const val of values) {
    if (!Number.isFinite(val)) continue;
    if (val > rawMax) rawMax = val;
    if (val < rawMin) rawMin = val;
  }
  if (refLine != null && Number.isFinite(refLine) && refLine > rawMax) {
    rawMax = refLine;
  }

  if (rawMin < 0) {
    const niceMin = -computeNiceUpperBound(Math.abs(rawMin));
    if (rawMax <= 0) {
      return {
        min: niceMin,
        max: 0,
        ticks: [niceMin, round2(niceMin / 2), 0],
      };
    }
    const niceMax = computeNiceUpperBound(rawMax);
    return {
      min: niceMin,
      max: niceMax,
      ticks: [niceMin, 0, niceMax],
    };
  }

  if (rawMax <= 0) {
    return { min: 0, max: 10, ticks: [0, 5, 10] };
  }

  const maxRounded = computeNiceUpperBound(rawMax);
  const midRounded = round2(maxRounded / 2);
  return {
    min: 0,
    max: maxRounded,
    ticks: [0, midRounded, maxRounded],
  };
}

/**
 * 格式化 Y 轴刻度文本：整数不带冗余小数，小刻度保留 1 位小数。
 */
export function formatAxisTickValue(value: number): string {
  if (!Number.isFinite(value)) return "0";
  if (Math.abs(value - Math.round(value)) < 0.001) {
    return String(Math.round(value));
  }
  return value.toFixed(1);
}

/**
 * 计算 Y 轴刻度「文字标签」的可见性（网格线不受影响，始终全部绘制）。
 *
 * 正负混合时刻度为 [下界, 0, 顶值]，当 |下界| 相对整个轴跨度很小时（如 -3 与 120），
 * 0 与最小刻度在图上相距不足 2% 轴高，标签会重叠。规则：
 * - 坐标轴跨零（min < 0 < max）时先渲染 0，再自上而下渲染其余刻度，保证 0 优先；
 *   不跨零时自上而下（y 递增）依次渲染；
 * - 某个刻度与「已渲染标签中纵向最近者」的 viewBox 距离小于 minGap 时跳过该标签；
 * - 0 刻度标签始终保留，因此跨零时 0 与顶值优先于最小刻度。
 *
 * @returns 与 ticks 下标一一对应的可见性布尔数组
 */
export function resolveVisibleYAxisTickLabels(
  ticks: readonly number[],
  scale: ChartYAxisScale,
  padTop: number,
  plotHeight: number,
  minGap = 12
): boolean[] {
  const visible = ticks.map(() => false);
  const ordered = ticks
    .map((tick, index) => ({
      index,
      isZero: Math.abs(tick) < 0.001,
      y: computePointY(tick, scale, padTop, plotHeight),
    }))
    .sort((a, b) => {
      const zeroFirst = scale.min < 0 && scale.max > 0;
      if (zeroFirst && a.isZero !== b.isZero) {
        return a.isZero ? -1 : 1;
      }
      return a.y - b.y;
    });

  const renderedYs: number[] = [];
  for (const entry of ordered) {
    const nearestGap = renderedYs.reduce(
      (nearest, y) => Math.min(nearest, Math.abs(y - entry.y)),
      Number.POSITIVE_INFINITY
    );
    if (!entry.isZero && nearestGap < minGap) {
      continue;
    }
    visible[entry.index] = true;
    renderedYs.push(entry.y);
  }
  return visible;
}

/**
 * 选择 X 轴底部稀疏日期标签索引，防止窄屏重叠。
 */
export function pickXAxisLabelIndices(count: number): number[] {
  if (count <= 0) return [];
  if (count === 1) return [0];
  if (count === 2) return [0, 1];
  if (count === 3) return [0, 1, 2];
  if (count <= 18) {
    return [0, Math.floor((count - 1) / 2), count - 1];
  }
  const step1 = Math.round((count - 1) / 3);
  const step2 = Math.round(((count - 1) * 2) / 3);
  return Array.from(new Set([0, step1, step2, count - 1]));
}

/**
 * 根据节点索引计算在绘图区中的 X 坐标（单点居中，多点首尾贴边均匀分布）。
 */
export function computePointX(
  index: number,
  count: number,
  padLeft: number,
  plotWidth: number
): number {
  if (count <= 1) {
    return padLeft + plotWidth / 2;
  }
  const ratio = index / (count - 1);
  return round2(padLeft + ratio * plotWidth);
}

/**
 * 根据数值与 Y 轴范围计算在绘图区中的 Y 坐标（SVG 向下为正）。
 */
export function computePointY(
  value: number,
  scale: ChartYAxisScale,
  padTop: number,
  plotHeight: number
): number {
  const span = scale.max - scale.min;
  if (!Number.isFinite(value) || span <= 0) {
    return round2(padTop + plotHeight);
  }
  const clamped = Math.min(Math.max(value, scale.min), scale.max);
  const ratio = (clamped - scale.min) / span;
  return round2(padTop + (1 - ratio) * plotHeight);
}

/**
 * 将指针在容器上的 clientX 映射为最近的数据点索引。
 */
export function findNearestPointIndex(params: {
  clientX: number;
  rectLeft: number;
  rectWidth: number;
  viewBoxWidth: number;
  padLeft: number;
  plotWidth: number;
  count: number;
}): number {
  const {
    clientX,
    rectLeft,
    rectWidth,
    viewBoxWidth,
    padLeft,
    plotWidth,
    count,
  } = params;
  if (count <= 1 || rectWidth <= 0 || plotWidth <= 0) {
    return 0;
  }
  const svgX = ((clientX - rectLeft) / rectWidth) * viewBoxWidth;
  const ratio = (svgX - padLeft) / plotWidth;
  const rawIndex = Math.round(ratio * (count - 1));
  return Math.min(Math.max(rawIndex, 0), count - 1);
}
