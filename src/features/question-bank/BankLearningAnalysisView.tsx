import { useEffect, useMemo, useRef, useState } from "react";
import { ChevronDown, ChevronLeft, RefreshCw, Settings } from "lucide-react";
import { registerBackLayer } from "../../shared/backStack";
import { EmptyStateCard } from "../../shared/EmptyStateCard";
import { SelectField, type SelectFieldOption } from "../../shared/SelectField";
import { getBankMemoryAnalytics } from "./api";
import { BankMemoryChart } from "./BankMemoryChart";
import { BankSettingsModal } from "./BankSettingsModal";
import { readPracticePreferences, writePracticePreferences } from "./practicePrefs";
import { PracticePreferenceFields } from "./PracticePreferenceFields";
import type { BankDetailResponse, BankMemoryAnalytics, QuestionBankSummary } from "./types";

interface Props {
  bankId: string;
  studyDay: string;
  banks: QuestionBankSummary[];
  detail: BankDetailResponse | null;
  loadError: string | null;
  onLoad: (id: string) => void;
  onSelect: (id: string) => void;
  onChanged: (message: string, deleted: boolean) => void;
  onBack: () => void;
}

export function BankLearningAnalysisView({
  bankId,
  studyDay,
  banks,
  detail,
  loadError,
  onLoad,
  onSelect,
  onChanged,
  onBack,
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
  }, [bankId, studyDay, request, onLoad]);

  const scopeOptions = useMemo<SelectFieldOption[]>(
    () => [
      { value: "", label: "全部题库（全局曲线）" },
      ...banks.map((bank) => ({ value: bank.id, label: bank.name })),
    ],
    [banks]
  );

  const isGlobal = !bankId;
  const current = bankId && detail?.bank.id === bankId ? detail : null;
  const reload = () => setRequest((value) => value + 1);

  return (
    <div className="qb-page" data-testid="qb-learning-analysis">
      <header className="subpage-topbar">
        <button type="button" className="subpage-topbar__back" onClick={onBack}>
          <ChevronLeft size={18} aria-hidden="true" />
          <span>题库</span>
        </button>
        <h1 className="subpage-topbar__title">学习与个性化</h1>
        <div className="subpage-topbar__right">
          {banks.length > 0 && (
            <button type="button" className="subpage-topbar__action" onClick={reload}>
              <RefreshCw size={14} aria-hidden="true" />
              <span>刷新</span>
            </button>
          )}
        </div>
      </header>

      <details className="qb-more-options qb-study-preferences">
        <summary className="qb-more-options__toggle">
          <span>刷题偏好 · 全部题库</span>
          <ChevronDown size={15} aria-hidden="true" />
        </summary>
        <PracticePreferenceFields
          prefs={prefs}
          onChange={(key, value) => {
            const next = { ...prefs, [key]: value };
            setPrefs(next);
            writePracticePreferences(next);
          }}
        />
      </details>

      {banks.length > 0 ? (
        <>
          <div className={isGlobal ? "qb-field" : "qb-exam-picker"}>
            <SelectField
              ariaLabel="切换分析范围"
              testId="qb-analysis-scope-select"
              value={bankId}
              onChange={onSelect}
              options={scopeOptions}
            />
            {!isGlobal && (
              <button
                type="button"
                className="qb-light-btn"
                disabled={!current}
                onClick={() => setSettingsOpen(true)}
                data-testid="qb-plan-settings"
              >
                <Settings size={15} aria-hidden="true" />
                <span>题库设置</span>
              </button>
            )}
          </div>
          {!isGlobal && loadError && !current && (
            <EmptyStateCard
              tone="error"
              title="读取题库设置失败"
              description={loadError}
              actions={[{ label: "重试", onClick: reload }]}
            />
          )}
          <LearningChart
            key={bankId || "__all__"}
            bankId={bankId}
            isGlobal={isGlobal}
            request={`${studyDay}-${request}`}
            reload={reload}
          />
          {current && (
            <BankSettingsModal
              open={settingsOpen}
              bank={current.bank}
              plan={current.dailyStudyPlan}
              linkedExamCandidates={current.linkedExamCandidates}
              examLink={current.examLink}
              onSynced={reload}
              onClose={() => setSettingsOpen(false)}
              onUpdated={(message) => {
                onChanged(message, false);
                reload();
              }}
              onDeleted={(message) => onChanged(message, true)}
            />
          )}
        </>
      ) : (
        <EmptyStateCard
          title="暂无学习记录"
          description="导入题库并开始刷题后，可在这里查看基于全库真实作答校准的个性化遗忘曲线。"
        />
      )}
    </div>
  );
}

function LearningChart({
  bankId,
  isGlobal,
  request,
  reload,
}: {
  bankId: string;
  isGlobal: boolean;
  request: string;
  reload: () => void;
}) {
  const [analytics, setAnalytics] = useState<BankMemoryAnalytics | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let active = true;
    setError(null);
    setAnalytics(null);
    void getBankMemoryAnalytics(bankId || null).then((res) => {
      if (!active) return;
      if (res.ok && res.data) setAnalytics(res.data);
      else setError(res.message || "无法读取学习情况");
    });
    return () => {
      active = false;
    };
  }, [bankId, request]);

  const calibration = analytics?.calibration;
  const scale = calibration?.intervalScale ?? analytics?.intervalScale ?? 1;
  const pctDelta = Math.round(Math.abs(scale - 1) * 100);

  return (
    <>
      {analytics && calibration && (
        <section
          className="qb-calibration-card tabular"
          aria-label="全局记忆曲线个性化校准状态"
          data-testid="qb-global-calibration-card"
        >
          <div className="qb-calibration-card__head">
            <span className="qb-calibration-card__title">
              全库个性化记忆校准
            </span>
            <span
              className={`qb-pill${calibration.active ? " qb-pill--notice" : ""}`}
            >
              {calibration.active
                ? pctDelta === 0
                  ? "采用基准间隔"
                  : `个人间隔${scale > 1 ? "+" : "-"}${pctDelta}%`
                : `采集中 ${calibration.sampleCount}/5`}
            </span>
          </div>
          <p className="qb-calibration-card__desc">
            {calibration.active
              ? `基于全部题库近 90 天 ${calibration.sampleCount} 次延迟回忆样本（样本充足度 ${calibration.confidencePct}%${
                  calibration.observedRecallPct != null
                    ? ` · 加权回忆率 ${calibration.observedRecallPct}%`
                    : ""
                }）校准个人间隔。每道题仍根据作答表现和考试日期安排复习。`
              : `近 90 天内，跨天且间隔至少 12 小时的正式回忆满 5 次后，开始校准个人复习间隔。`}
          </p>
        </section>
      )}

      <BankMemoryChart
        analytics={analytics}
        isGlobal={isGlobal}
        loading={!analytics && !error}
        error={error}
        onReload={reload}
      />

      {analytics && analytics.learnedCount > 0 && (
        <details className="qb-more-options">
          <summary className="qb-more-options__toggle">
            <span>个性化遗忘曲线如何计算并应用</span>
            <ChevronDown size={15} aria-hidden="true" />
          </summary>
          <div className="qb-more-options__body qb-daily__hint tabular">
            <p>
              首次答对通常隔 2 天再复习。答错或选择「不会」，按北京时间在次日复习。本轮复测不重复计分，复测答对也保留次日复习。
            </p>
            <p>
              系统根据近 90 天跨天且间隔至少 12 小时的正式回忆校准个人间隔，近期记录权重更高。背题预习和本轮复测不参与校准。
            </p>
            <p>
              每题的复习日期取决于实际间隔、答题历史和个人回忆能力。考前优先巩固容易遗忘的题，调整考期不会改变已测得的记忆强度。
            </p>
          </div>
        </details>
      )}
    </>
  );
}
