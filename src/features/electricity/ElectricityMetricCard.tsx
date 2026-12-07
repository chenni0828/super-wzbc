import { useEffect, useState } from "react";
import { ChevronRight } from "lucide-react";
import { getElectricitySummary } from "./api";
import type { ElectricitySummary } from "./types";
import "./electricity.css";

interface ElectricityMetricCardProps {
  onOpenDetail: () => void;
}

export function ElectricityMetricCard({ onOpenDetail }: ElectricityMetricCardProps) {
  const [summary, setSummary] = useState<ElectricitySummary | null>(null);

  useEffect(() => {
    let active = true;
    void getElectricitySummary().then((res) => {
      if (!active) return;
      setSummary(res.data);
    });
    return () => {
      active = false;
    };
  }, []);

  const kwhText =
    summary?.remainingKwh != null ? summary.remainingKwh.toFixed(1) : "--.-";

  const roomText = summary?.customRoomAlias || summary?.roomLabel;
  const footText =
    summary?.estimatedDaysLeft != null
      ? roomText
        ? `${roomText}  预计可用 ${summary.estimatedDaysLeft} 天`
        : `预计可用 ${summary.estimatedDaysLeft} 天`
      : roomText || "等待智慧门户同步";

  return (
    <button
      type="button"
      className="metric-card"
      onClick={onOpenDetail}
      data-testid="metric-card-electricity"
    >
      <div className="metric-card__head">
        <span className="metric-card__label">宿舍电费</span>
        <ChevronRight
          size={16}
          strokeWidth={1.8}
          className="metric-card__chevron"
          aria-hidden="true"
        />
      </div>

      <div className="metric-card__value-row tabular">
        <span className="metric-card__value">{kwhText}</span>
        <span className="metric-card__unit">度</span>
      </div>

      <div className="metric-card__foot tabular">{footText}</div>
    </button>
  );
}
