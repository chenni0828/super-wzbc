import { useEffect, useMemo, useState } from "react";
import type { EntryStatus } from "../../shared/entryStatus";
import {
  invalidateMemorySnapshot,
  readMemorySnapshot,
  writeMemorySnapshot,
} from "../../shared/snapshotCache";
import { getQuestionBankOverview } from "./api";
import type { QuestionBankOverviewSummary } from "./types";

export const QB_OVERVIEW_CACHE_KEY = "questionBank.overview";
export const QB_BANKS_CACHE_KEY = "questionBank.banks";

let inflightRefreshKey: number | null = null;
let inflightRequest: Promise<QuestionBankOverviewSummary | null> | null = null;

/** 写操作后失效题库全局概览与列表缓存，实时联动首页指标卡与功能箱入口状态。 */
export function invalidateQuestionBankSnapshots(): void {
  invalidateMemorySnapshot(QB_OVERVIEW_CACHE_KEY);
  invalidateMemorySnapshot(QB_BANKS_CACHE_KEY);
}

export function fetchSharedQuestionBankOverview(
  refreshKey: number
): Promise<QuestionBankOverviewSummary | null> {
  if (inflightRequest && inflightRefreshKey === refreshKey) {
    return inflightRequest;
  }

  inflightRefreshKey = refreshKey;
  const req = getQuestionBankOverview()
    .then((res) => {
      if (!res.ok || !res.data) return null;
      writeMemorySnapshot(QB_OVERVIEW_CACHE_KEY, res.data, refreshKey);
      return res.data;
    })
    .catch(() => null)
    .finally(() => {
      if (inflightRequest === req) {
        inflightRequest = null;
        inflightRefreshKey = null;
      }
    });

  inflightRequest = req;
  return req;
}

export function useQuestionBankEntryStatus(
  refreshKey = 0
): EntryStatus | null {
  const [data, setData] = useState<QuestionBankOverviewSummary | null>(() =>
    readMemorySnapshot<QuestionBankOverviewSummary>(
      QB_OVERVIEW_CACHE_KEY,
      refreshKey
    )
  );

  useEffect(() => {
    const cached = readMemorySnapshot<QuestionBankOverviewSummary>(
      QB_OVERVIEW_CACHE_KEY,
      refreshKey
    );
    if (cached) {
      setData(cached);
      return;
    }

    let active = true;
    void fetchSharedQuestionBankOverview(refreshKey).then((res) => {
      if (!active || !res) return;
      setData(res);
    });
    return () => {
      active = false;
    };
  }, [refreshKey]);

  return useMemo<EntryStatus | null>(() => {
    if (!data) return null;
    if (data.bankCount === 0) {
      return { text: "未导入" };
    }
    const todayNew = data.todayNewRemaining ?? 0;
    const todayTotal = data.todayTotalRemaining ?? data.dueCount + todayNew;
    if (todayTotal > 0) {
      return {
        text: todayNew > 0 ? `今日待学 ${todayTotal} 题` : `待复习 ${todayTotal} 题`,
        tone: "normal",
      };
    }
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
