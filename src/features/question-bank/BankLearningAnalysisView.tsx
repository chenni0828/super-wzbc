import { useEffect, useRef, useState } from "react";
import { ChevronDown, ChevronLeft, RefreshCw, Settings } from "lucide-react";
import { registerBackLayer } from "../../shared/backStack";
import { EmptyStateCard } from "../../shared/EmptyStateCard";
import { SelectField } from "../../shared/SelectField";
import { getBankMemoryAnalytics } from "./api";
import { BankMemoryChart } from "./BankMemoryChart";
import { BankSettingsModal } from "./BankSettingsModal";
import { readPracticePreferences, writePracticePreferences } from "./practicePrefs";
import { PracticePreferenceFields } from "./PracticePreferenceFields";
import type { BankDetailResponse, BankMemoryAnalytics, QuestionBankSummary } from "./types";

interface Props {
  bankId: string;
  banks: QuestionBankSummary[];
  detail: BankDetailResponse | null;
  loadError: string | null;
  onLoad: (id: string) => void;
  onSelect: (id: string) => void;
  onChanged: (message: string, deleted: boolean) => void;
  onBack: () => void;
}

export function BankLearningAnalysisView({
  bankId, banks, detail, loadError, onLoad, onSelect, onChanged, onBack,
}: Props) {
  const [prefs, setPrefs] = useState(readPracticePreferences);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [request, setRequest] = useState(0);
  const backRef = useRef(onBack);
  backRef.current = onBack;
  useEffect(() => {
    const layer = registerBackLayer(() => backRef.current());
    return () => layer.unregister();
  }, []);

  useEffect(() => {
    if (bankId) onLoad(bankId);
  }, [bankId, request, onLoad]);

  const current = detail?.bank.id === bankId ? detail : null;
  const reload = () => setRequest((value) => value + 1);
  return (
    <div className="qb-page" data-testid="qb-learning-analysis">
      <header className="subpage-topbar">
        <button type="button" className="subpage-topbar__back" onClick={onBack}>
          <ChevronLeft size={18} aria-hidden="true" /><span>返回</span>
        </button>
        <h1 className="subpage-topbar__title">学习与个性化</h1>
        <div className="subpage-topbar__right">
          {bankId && (
            <button type="button" className="subpage-topbar__action" onClick={reload}>
              <RefreshCw size={14} aria-hidden="true" />刷新
            </button>
          )}
        </div>
      </header>

      <details className="qb-more-options qb-study-preferences">
        <summary className="qb-more-options__toggle">
          <span>刷题偏好 · 全部题库</span><ChevronDown size={15} aria-hidden="true" />
        </summary>
        <PracticePreferenceFields prefs={prefs} onChange={(key, value) => {
          const next = { ...prefs, [key]: value };
          setPrefs(next);
          writePracticePreferences(next);
        }} />
      </details>

      {bankId ? (
        <>
          <div className="qb-exam-picker">
            <SelectField ariaLabel="切换学习题库" value={bankId} onChange={onSelect}
              options={banks.map((bank) => ({ value: bank.id, label: bank.name }))} />
            <button type="button" className="qb-light-btn" disabled={!current}
              onClick={() => setSettingsOpen(true)} data-testid="qb-plan-settings">
              <Settings size={15} aria-hidden="true" />题库设置
            </button>
          </div>
          {loadError && !current && (
            <EmptyStateCard tone="error" title="读取题库设置失败" description={loadError}
              actions={[{ label: "重试", onClick: reload }]} />
          )}
          <LearningChart key={bankId} bankId={bankId} request={request} reload={reload} />
          {current && (
            <BankSettingsModal open={settingsOpen} bank={current.bank} plan={current.dailyStudyPlan}
              linkedExamCandidates={current.linkedExamCandidates} examLink={current.examLink}
              onSynced={reload} onClose={() => setSettingsOpen(false)}
              onUpdated={(message) => { onChanged(message, false); reload(); }}
              onDeleted={(message) => onChanged(message, true)} />
          )}
        </>
      ) : (
        <EmptyStateCard title="暂无学习记录" description="导入题库后，可在这里设置考试日、调整学习计划和查看记忆曲线。" />
      )}
    </div>
  );
}

function LearningChart({ bankId, request, reload }: {
  bankId: string;
  request: number;
  reload: () => void;
}) {
  const [analytics, setAnalytics] = useState<BankMemoryAnalytics | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let active = true;
    setError(null);
    setAnalytics(null);
    void getBankMemoryAnalytics(bankId).then((res) => {
      if (!active) return;
      if (res.ok && res.data) setAnalytics(res.data);
      else setError(res.message || "无法读取学习情况");
    });
    return () => { active = false; };
  }, [bankId, request]);

  const scale = analytics?.intervalScale ?? 1;
  return (
    <>
      <BankMemoryChart analytics={analytics} loading={!analytics && !error} error={error} onReload={reload} />
      {analytics && analytics.learnedCount > 0 && (
        <details className="qb-more-options">
          <summary className="qb-more-options__toggle">复习间隔如何调整</summary>
          <div className="qb-more-options__body qb-daily__hint tabular">
            <p>新学题从次日开始复习，记住后逐步延长间隔。不会、忘了或模糊的题，次日再练。本轮复测不重复计算。</p>
            <p>近 60 天累积 30 次跨日计划复习后，按回忆表现调整间隔，最多调整 15%。考前 30 天会适当缩短间隔。</p>
            <p>{Math.round(scale * 100) === 100
              ? "目前使用默认间隔。"
              : `当前较默认间隔${scale > 1 ? "延长" : "缩短"}约 ${Math.round(Math.abs(scale - 1) * 100)}%。`}</p>
          </div>
        </details>
      )}
    </>
  );
}
