import { useEffect, useMemo, useState } from "react";
import type { EntryStatus } from "../../shared/entryStatus";
import {
  readMemorySnapshot,
  writeMemorySnapshot,
} from "../../shared/snapshotCache";
import { getElectricitySummary } from "./api";
import { ELECTRICITY_SUMMARY_CACHE_KEY } from "./ElectricityMetricCard";
import {
  computeElectricityPrediction,
  formatElectricityForecastHint,
  formatEstimatedKwhCompact,
} from "./predictionUtils";
import type { ElectricitySummary } from "./types";

export function useElectricityEntryStatus(refreshKey = 0): EntryStatus | null {
  const [summary, setSummary] = useState<ElectricitySummary | null>(() =>
    readMemorySnapshot<ElectricitySummary>(
      ELECTRICITY_SUMMARY_CACHE_KEY,
      refreshKey
    )
  );

  useEffect(() => {
    const cached = readMemorySnapshot<ElectricitySummary>(
      ELECTRICITY_SUMMARY_CACHE_KEY,
      refreshKey
    );
    if (cached) {
      setSummary(cached);
      return;
    }

    let active = true;
    void getElectricitySummary().then((res) => {
      if (!active || !res.ok) return;
      if (res.data) {
        writeMemorySnapshot(ELECTRICITY_SUMMARY_CACHE_KEY, res.data, refreshKey);
      }
      setSummary(res.data);
    });
    return () => {
      active = false;
    };
  }, [refreshKey]);

  return useMemo<EntryStatus | null>(() => {
    if (!summary) return null;
    const prediction = computeElectricityPrediction(summary, Date.now());
    if (prediction.status === "empty") {
      return { text: "等待同步" };
    }
    if (prediction.status === "depleted") {
      const isArrears =
        summary.remainingKwh != null && summary.remainingKwh < 0;
      return {
        text: isArrears
          ? `${summary.remainingKwh!.toFixed(1)} 度 · 已欠费`
          : "0 度 · 预计已用完",
        tone: "critical",
      };
    }
    const kwhText =
      prediction.isExtrapolated && prediction.estimatedRemainingKwh != null
        ? `约 ${formatEstimatedKwhCompact(prediction.estimatedRemainingKwh)} 度`
        : `${(summary.remainingKwh ?? 0).toFixed(1)} 度`;
    const hint = formatElectricityForecastHint(prediction);
    return {
      text: hint ? `${kwhText} · ${hint}` : kwhText,
    };
  }, [summary]);
}
