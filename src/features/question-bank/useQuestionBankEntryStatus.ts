import { useEffect, useMemo } from "react";
import type { EntryStatus } from "../../shared/entryStatus";
import {
  invalidateMemorySnapshot,
  requestSnapshot,
  useSharedSnapshot,
} from "../../shared/snapshotCache";
import { getShanghaiDateKey } from "../../shared/time";
import { getQuestionBankOverview } from "./api";
import type { QuestionBankOverviewSummary } from "./types";
import { useStudyDay } from "./useStudyDay";

export const QB_OVERVIEW_CACHE_KEY = "questionBank.overview";
export const QB_BANKS_CACHE_KEY = "questionBank.banks";

let overviewDay = getShanghaiDateKey();

/** 写操作后失效题库全局概览与列表缓存，实时联动首页指标卡与功能箱入口状态。 */
export function invalidateQuestionBankSnapshots(): void {
  invalidateMemorySnapshot(QB_OVERVIEW_CACHE_KEY);
  invalidateMemorySnapshot(QB_BANKS_CACHE_KEY);
}

export function fetchSharedQuestionBankOverview(
  refreshKey: number
): Promise<QuestionBankOverviewSummary | null> {
  return requestSnapshot<QuestionBankOverviewSummary>(
    QB_OVERVIEW_CACHE_KEY, refreshKey, getQuestionBankOverview
  );
}

export function useQuestionBankOverview(refreshKey: number, enabled = true) {
  const day = useStudyDay(enabled);
  useEffect(() => {
    if (!enabled || overviewDay === day) return;
    overviewDay = day;
    invalidateQuestionBankSnapshots();
  }, [enabled, day]);
  const data = useSharedSnapshot(QB_OVERVIEW_CACHE_KEY, refreshKey, fetchSharedQuestionBankOverview, enabled);
  return day === overviewDay ? data : null;
}

/** 入口按相同口径展示剩余新题和到期题，避免把复习算成新学。 */
export function formatDailyTaskCounts(newRemaining: number, reviewDue: number): string {
  return [
    newRemaining > 0 ? `新题 ${newRemaining}` : "",
    reviewDue > 0 ? `复习 ${reviewDue}` : "",
  ].filter(Boolean).join(" · ");
}

export function useQuestionBankEntryStatus(
  refreshKey = 0
): EntryStatus | null {
  const data = useQuestionBankOverview(refreshKey);

  return useMemo<EntryStatus | null>(() => {
    if (!data) return null;
    if (data.bankCount === 0) {
      return { text: "未导入" };
    }
    const tasks = formatDailyTaskCounts(data.todayNewRemaining, data.dueCount);
    if (tasks) return { text: tasks, tone: "normal" };
    if (data.wrongCount > 0) {
      return {
        text: `${data.bankCount} 个题库 · 错题 ${data.wrongCount}`,
      };
    }
    return {
      text: `${data.bankCount} 个题库 · ${data.totalQuestions} 题`,
    };
  }, [data]);
}
