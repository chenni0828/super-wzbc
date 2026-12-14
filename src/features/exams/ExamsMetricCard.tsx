import { useEffect, useMemo, useState } from "react";
import { ChevronRight } from "lucide-react";
import { readMemorySnapshot } from "../../shared/snapshotCache";
import { useLiveClock } from "../../shared/useLiveClock";
import { useMetricValueMotion } from "../../shared/useMetricValueMotion";
import type { ExamItem, ExamsListResponse } from "./types";
import {
  EXAMS_LIST_CACHE_KEY,
  fetchSharedExamsList,
} from "./useExamsEntryStatus";
import "../../shared/metricCard.css";

interface ExamsMetricCardProps {
  refreshKey?: number;
  onOpenDetail: () => void;
  /** 可选外部注入考试列表，便于确定性冒烟测试 */
  dataOverride?: ExamsListResponse | null;
  /** 可选覆盖当前时间戳（毫秒），便于确定性冒烟测试 */
  nowMsOverride?: number;
}

const ONE_DAY_MS = 24 * 60 * 60 * 1000;

function getShanghaiDayKey(ms: number): string {
  return new Date(ms + 8 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

interface ExamCardView {
  valueText: string;
  unitText: string | null;
  isStatusValue: boolean;
  isNotice: boolean;
  footerText: string;
  ellipsisFooter: boolean;
  accessibleSummary: string;
  needsLiveTick: boolean;
}

function buildExamCardView(
  data: ExamsListResponse | null,
  nowMs: number
): ExamCardView {
  if (!data || (data.items.length === 0 && !data.lastSyncedAt)) {
    return {
      valueText: "--",
      unitText: "场",
      isStatusValue: false,
      isNotice: false,
      footerText: "等待教务同步",
      ellipsisFooter: false,
      accessibleSummary: "近期考试，尚未同步",
      needsLiveTick: false,
    };
  }

  if (data.items.length === 0) {
    return {
      valueText: "0",
      unitText: "场",
      isStatusValue: false,
      isNotice: false,
      footerText: "本学期暂无考试",
      ellipsisFooter: false,
      accessibleSummary: "近期考试，本学期暂无考试",
      needsLiveTick: false,
    };
  }

  const parsed: Array<{ item: ExamItem; startMs: number; endMs: number }> =
    data.items
      .map((item) => ({
        item,
        startMs: Date.parse(item.startsAt),
        endMs: Date.parse(item.endsAt),
      }))
      .sort((a, b) => {
        const aTime = Number.isNaN(a.startMs)
          ? Number.POSITIVE_INFINITY
          : a.startMs;
        const bTime = Number.isNaN(b.startMs)
          ? Number.POSITIVE_INFINITY
          : b.startMs;
        return aTime - bTime;
      });

  const activeList = parsed.filter(
    (entry) => Number.isNaN(entry.endMs) || entry.endMs > nowMs
  );

  if (activeList.length === 0) {
    return {
      valueText: "已结束",
      unitText: null,
      isStatusValue: true,
      isNotice: false,
      footerText: `共 ${data.items.length} 场考试`,
      ellipsisFooter: false,
      accessibleSummary: `近期考试，本学期共 ${data.items.length} 场考试已全部结束`,
      needsLiveTick: false,
    };
  }

  const inProgress = activeList.find(
    (entry) =>
      !Number.isNaN(entry.startMs) &&
      !Number.isNaN(entry.endMs) &&
      nowMs >= entry.startMs &&
      nowMs < entry.endMs
  );
  if (inProgress) {
    const courseName = inProgress.item.courseName || "当前考试";
    return {
      valueText: "进行中",
      unitText: null,
      isStatusValue: true,
      isNotice: true,
      footerText: courseName,
      ellipsisFooter: true,
      accessibleSummary: `近期考试，${courseName} 正在进行中，共余 ${activeList.length} 场`,
      needsLiveTick: true,
    };
  }

  const next = activeList[0];
  if (Number.isNaN(next.startMs)) {
    const courseName = next.item.courseName || "待核对考试时间";
    return {
      valueText: String(activeList.length),
      unitText: "场",
      isStatusValue: false,
      isNotice: false,
      footerText: courseName,
      ellipsisFooter: true,
      accessibleSummary: `近期考试，待考 ${activeList.length} 场，最近为 ${courseName}`,
      needsLiveTick: false,
    };
  }

  const diffMs = Math.max(60_000, next.startMs - nowMs);
  const diffMin = Math.max(1, Math.floor(diffMs / 60_000));
  const days = Math.floor(diffMin / 1440);
  const hours = Math.floor((diffMin % 1440) / 60);
  const mins = diffMin % 60;
  const isToday = getShanghaiDayKey(next.startMs) === getShanghaiDayKey(nowMs);
  const isWithinDay = diffMs <= ONE_DAY_MS;
  const courseName = next.item.courseName || "近期考试";

  // 严格遵守 §2.1.1：即将开考属于注意态（反色胶囊），一律不用红
  let valueText: string;
  let unitText: string;
  if (days >= 1) {
    valueText = String(days);
    unitText = "天";
  } else if (hours >= 1) {
    valueText = String(hours);
    unitText = "小时";
  } else {
    valueText = String(mins);
    unitText = "分";
  }

  return {
    valueText,
    unitText,
    isStatusValue: false,
    isNotice: isToday || isWithinDay,
    footerText: courseName,
    ellipsisFooter: true,
    accessibleSummary: `近期考试，距离 ${courseName} 还有 ${valueText} ${unitText}，待考 ${activeList.length} 场`,
    needsLiveTick: isWithinDay,
  };
}

/**
 * 首页「近期考试」指标卡（复用 .metric-card 体系）：
 * - 主值展示最近一场考试倒计时或进行中状态，绝不使用红色警示；
 * - 副文案展示最近开考课程名（允许单行省略），未同步/无考试明确区分空态。
 */
export function ExamsMetricCard({
  refreshKey = 0,
  onOpenDetail,
  dataOverride,
  nowMsOverride,
}: ExamsMetricCardProps) {
  const [fetched, setFetched] = useState<ExamsListResponse | null>(() =>
    dataOverride !== undefined
      ? null
      : readMemorySnapshot<ExamsListResponse>(EXAMS_LIST_CACHE_KEY, refreshKey)
  );

  useEffect(() => {
    if (dataOverride !== undefined) return;
    const cached = readMemorySnapshot<ExamsListResponse>(
      EXAMS_LIST_CACHE_KEY,
      refreshKey
    );
    if (cached) {
      setFetched(cached);
      return;
    }

    let active = true;
    void fetchSharedExamsList(refreshKey).then((res) => {
      if (!active || !res) return;
      setFetched(res);
    });
    return () => {
      active = false;
    };
  }, [refreshKey, dataOverride]);

  const data = dataOverride !== undefined ? dataOverride : fetched;

  const hasTimedUpcoming = useMemo(() => {
    if (!data || data.items.length === 0) return false;
    const now = nowMsOverride ?? Date.now();
    return data.items.some((item) => {
      const startMs = Date.parse(item.startsAt);
      const endMs = Date.parse(item.endsAt);
      if (Number.isNaN(endMs) || endMs <= now) return false;
      return Number.isNaN(startMs) || startMs - now <= ONE_DAY_MS;
    });
  }, [data, nowMsOverride]);

  const effectiveNowMs = useLiveClock({
    intervalMs: 60_000,
    enabled: hasTimedUpcoming,
    overrideMs: nowMsOverride,
  });

  const view = useMemo(
    () => buildExamCardView(data, effectiveNowMs),
    [data, effectiveNowMs]
  );

  const valueMotion = useMetricValueMotion(
    `${view.valueText}|${view.unitText ?? ""}`
  );

  return (
    <button
      type="button"
      className="metric-card"
      onClick={onOpenDetail}
      aria-label={view.accessibleSummary}
      data-testid="metric-card-exams"
    >
      <div className="metric-card__head">
        <span className="metric-card__label">近期考试</span>
        <ChevronRight
          size={16}
          strokeWidth={1.8}
          className="metric-card__chevron"
          aria-hidden="true"
        />
      </div>

      <div
        className="metric-card__value-row tabular"
        data-testid="exams-metric-value"
      >
        <span
          key={valueMotion.motionKey}
          className={`metric-card__value-swap${valueMotion.animate ? " is-animating" : ""}`}
        >
          <span
            className={`metric-card__value${view.isStatusValue ? " metric-card__value--status" : ""}`}
          >
            {view.valueText}
          </span>
          {view.unitText && (
            <span className="metric-card__unit">{view.unitText}</span>
          )}
        </span>
      </div>

      <div
        className={`metric-card__foot tabular${view.isNotice ? " metric-card__foot--notice" : ""}${view.ellipsisFooter ? " metric-card__foot--ellipsis" : ""}`}
      >
        <span className="metric-card__foot-text">{view.footerText}</span>
      </div>
    </button>
  );
}
