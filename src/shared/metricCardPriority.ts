export type MetricCardUrgency = "critical" | "attention" | "normal" | "empty";

const URGENCY_RANK: Record<MetricCardUrgency, number> = {
  critical: 0,
  attention: 2,
  normal: 3,
  empty: 4,
};

/**
 * 首页指标卡展示排序：紧急告警 > 考试周（最近一场考试 ≤7 天）> 注意 > 正常 > 空数据。
 * 同级卡片由调用方按默认顺序稳定排列。
 */
export function resolveMetricCardRank(
  urgency: MetricCardUrgency,
  daysUntilNextExam?: number | null
): number {
  if (urgency === "critical") return 0;
  if (
    typeof daysUntilNextExam === "number" &&
    Number.isFinite(daysUntilNextExam) &&
    daysUntilNextExam <= 7
  ) {
    return 1;
  }
  return URGENCY_RANK[urgency];
}
