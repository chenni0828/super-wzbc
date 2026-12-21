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
  }, [bankId, request, onLoad]);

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
            request={request}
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
          description="导入题库并开始刷题后，可在这里查看基于全库真实作答校准的个性化艾宾浩斯遗忘曲线。"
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
  request: number;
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
                  ? "与标准曲线贴合"
                  : `全局间隔${scale > 1 ? "+" : "-"}${pctDelta}%`
                : `采集中 ${calibration.sampleCount}/5`}
            </span>
          </div>
          <p className="qb-calibration-card__desc">
            {calibration.active
              ? `基于全部题库近 90 天 ${calibration.sampleCount} 次延迟回忆样本（置信度 ${calibration.confidencePct}%${
                  calibration.observedRecallPct != null
                    ? ` · 加权回忆率 ${calibration.observedRecallPct}%`
                    : ""
                }）通过贝叶斯模型校准，已自动应用到全部题库的复习排期。`
              : `采集全部题库任意正式模式的延迟回忆记录（≥12 小时）满 5 次后，将自动拟合你的个人遗忘速率并应用到全部题库。`}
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
              新学题从次日开始复习，记住后按 1 / 2 / 4 / 7 / 15 天阶梯并随难度因子递增；答错、不会或模糊的题次日再练，本轮巩固复测不重复记入间隔样本。
            </p>
            <p>
              系统跨全部题库与所有正式学习模式（含今日学习、专项、错题、背题与模拟考）采集近 90 天间隔 ≥12 小时的真实回忆结果，并按 45 天半衰期赋予近期数据更高权重。
            </p>
            <p>
              采用以标准艾宾浩斯模型为先验的贝叶斯 MAP 估计器平滑拟合个人记忆稳定度倍率（范围 70%~135%），实时应用于全部题库的下次复习排期；考前 30 天仍会自动压缩超长间隔。
            </p>
          </div>
        </details>
      )}
    </>
  );
}
