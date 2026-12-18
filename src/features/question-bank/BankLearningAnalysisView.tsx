import { useCallback, useEffect, useRef, useState } from "react";
import { ChevronLeft } from "lucide-react";
import { registerBackLayer } from "../../shared/backStack";
import { getBankMemoryAnalytics } from "./api";
import { BankMemoryChart } from "./BankMemoryChart";
import type { BankMemoryAnalytics } from "./types";

interface BankLearningAnalysisViewProps {
  bankId: string;
  bankName: string;
  onBack: () => void;
}

export function BankLearningAnalysisView({
  bankId,
  bankName,
  onBack,
}: BankLearningAnalysisViewProps) {
  const [analytics, setAnalytics] = useState<BankMemoryAnalytics | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const requestRef = useRef(0);
  const backRef = useRef(onBack);
  backRef.current = onBack;

  const loadAnalytics = useCallback(async () => {
    const request = ++requestRef.current;
    setLoading(true);
    setError(null);
    const response = await getBankMemoryAnalytics(bankId);
    if (request !== requestRef.current) return;
    setLoading(false);
    if (response.ok && response.data) {
      setAnalytics(response.data);
    } else {
      setError(response.message || "读取学习分析失败");
    }
  }, [bankId]);

  useEffect(() => {
    const layer = registerBackLayer(() => backRef.current());
    return () => layer.unregister();
  }, []);

  useEffect(() => {
    void loadAnalytics();
    return () => {
      requestRef.current += 1;
    };
  }, [loadAnalytics]);

  return (
    <div className="qb-page" data-testid="qb-learning-analysis">
      <header className="subpage-topbar">
        <button type="button" className="subpage-topbar__back" onClick={onBack}>
          <ChevronLeft size={18} strokeWidth={2} aria-hidden="true" />
          <span>题库</span>
        </button>
        <h1 className="subpage-topbar__title">学习分析</h1>
      </header>
      <p className="subpage-subtitle">{bankName}</p>
      <BankMemoryChart
        analytics={analytics?.bankId === bankId ? analytics : null}
        loading={loading}
        error={error}
        onReload={() => void loadAnalytics()}
      />
    </div>
  );
}
