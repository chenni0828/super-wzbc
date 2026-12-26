import { useState, type FormEvent } from "react";
import { CircleAlert, RotateCcw, ShieldAlert, X } from "lucide-react";
import { useViewportMode } from "../../platform/viewport";
import { EmptyStateCard } from "../../shared/EmptyStateCard";
import { ModalSheet } from "../../shared/ModalSheet";
import {
  RESOURCE_BUDGET_KEYS,
  RESOURCE_ITEMS,
  describeAuditAction,
  describeAuditTarget,
  describeBudgetRatio,
  describeUsageLevel,
  describeUsageLevelHint,
  formatResourceValue,
  formatShanghaiDateTime,
} from "./adminFormat";
import type {
  AdminActionOutcome,
  AuditLogItem,
  GlobalUsageSummary,
  QuotaPolicy,
  QuotaPolicyPatch,
} from "./types";

interface AdminPolicyPanelProps {
  policy: QuotaPolicy | null;
  usage: GlobalUsageSummary | null;
  auditLogs: AuditLogItem[];
  busy: boolean;
  error: string | null;
  onRetry: () => void;
  onSavePolicy: (patch: QuotaPolicyPatch) => Promise<AdminActionOutcome>;
  onRollback: () => Promise<AdminActionOutcome>;
}

function describePeriod(period: string): string {
  const monthMatch = /^(\d{4})-(\d{2})$/.exec(period);
  if (monthMatch) return `${monthMatch[1]} 年 ${Number(monthMatch[2])} 月`;
  return period;
}

export function AdminPolicyPanel({
  policy,
  usage,
  auditLogs,
  busy,
  error,
  onRetry,
  onSavePolicy,
  onRollback,
}: AdminPolicyPanelProps) {
  const viewport = useViewportMode();
  const [quotaOpen, setQuotaOpen] = useState(false);
  const [draftFull, setDraftFull] = useState(0);
  const [draftProgress, setDraftProgress] = useState(0);
  const [draftRetention, setDraftRetention] = useState(1);
  const [quotaError, setQuotaError] = useState<string | null>(null);
  const [pauseOpen, setPauseOpen] = useState(false);
  const [pauseError, setPauseError] = useState<string | null>(null);
  const [rollbackOpen, setRollbackOpen] = useState(false);
  const [rollbackError, setRollbackError] = useState<string | null>(null);
  const [resumeError, setResumeError] = useState<string | null>(null);

  const modalVariant = viewport === "mobile" ? "sheet" : "dialog";

  const openQuota = () => {
    if (!policy) return;
    setDraftFull(policy.normalFullDaily);
    setDraftProgress(policy.normalProgressDaily);
    setDraftRetention(policy.backupRetentionCount);
    setQuotaError(null);
    setQuotaOpen(true);
  };

  const closeQuota = () => {
    if (!busy) setQuotaOpen(false);
  };

  const handleSaveQuota = async (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    if (!Number.isInteger(draftFull) || draftFull < 0 || draftFull > 50) {
      setQuotaError("普通同步次数需为 0–50 之间的整数");
      return;
    }
    if (
      !Number.isInteger(draftProgress) ||
      draftProgress < 0 ||
      draftProgress > 100
    ) {
      setQuotaError("学习进度同步次数需为 0–100 之间的整数");
      return;
    }
    if (
      !Number.isInteger(draftRetention) ||
      draftRetention < 1 ||
      draftRetention > 3
    ) {
      setQuotaError("保留备份数需为 1–3 之间的整数");
      return;
    }
    setQuotaError(null);
    const outcome = await onSavePolicy({
      normalFullDaily: draftFull,
      normalProgressDaily: draftProgress,
      backupRetentionCount: draftRetention,
    });
    if (outcome.ok) {
      setQuotaOpen(false);
    } else {
      setQuotaError(outcome.message);
    }
  };

  const handleResumeUploads = async () => {
    if (busy) return;
    setResumeError(null);
    const outcome = await onSavePolicy({ writePaused: false });
    if (!outcome.ok) setResumeError(outcome.message);
  };

  const handleConfirmPause = async () => {
    if (busy) return;
    setPauseError(null);
    const outcome = await onSavePolicy({ writePaused: true });
    if (outcome.ok) {
      setPauseOpen(false);
    } else {
      setPauseError(outcome.message);
    }
  };

  const handleConfirmRollback = async () => {
    if (busy) return;
    setRollbackError(null);
    const outcome = await onRollback();
    if (outcome.ok) {
      setRollbackOpen(false);
    } else {
      setRollbackError(outcome.message);
    }
  };

  return (
    <section
      className="admin-panel"
      role="tabpanel"
      id="admin-panel-policy"
      aria-labelledby="admin-tab-policy"
    >
      <div className="admin-section-head">
        <div className="admin-section-head__text">
          <h2 className="admin-section-head__title">额度与用量</h2>
          <p className="admin-section-head__desc">
            全站资源用量与上传开关，改动立即生效。
          </p>
        </div>
      </div>

      {error && !policy && !usage ? (
        <EmptyStateCard
          tone="error"
          role="alert"
          icon={<CircleAlert size={17} strokeWidth={1.8} />}
          title="用量与额度读取失败"
          description={error}
          actions={[{ label: "重试", onClick: onRetry }]}
        />
      ) : null}

      {usage && (
        <div className="cloud-card">
          <div className="cloud-card__head">
            <div>
              <h3 className="cloud-card__title">本月用量</h3>
              <p className="cloud-card__subtitle tabular">
                统计周期 {describePeriod(usage.period)} · 安全预算为平台额度的{" "}
                {describeBudgetRatio(policy?.budgetRatio ?? 0.8)}
              </p>
            </div>
            <span
              className={`admin-chip ${
                usage.level === "normal" ? "admin-chip--muted" : "admin-chip--strong"
              }`}
            >
              {describeUsageLevel(usage.level)}
            </span>
          </div>
          <p className="admin-usage-hint">{describeUsageLevelHint(usage.level)}</p>
          <div className="admin-usage-grid">
            {RESOURCE_ITEMS.map((item) => {
              const ratio = usage.ratios[item.key] ?? 0;
              const percent = Math.max(0, Math.round(ratio * 100));
              const width = Math.min(100, percent);
              const raw = usage.totals[item.key] ?? 0;
              const budgetValue = usage.budget?.[RESOURCE_BUDGET_KEYS[item.key]];
              return (
                <div key={item.key} className="admin-usage">
                  <div className="admin-usage__row">
                    <span className="admin-usage__label">{item.label}</span>
                    <span className="admin-usage__value tabular">{percent}%</span>
                  </div>
                  <div className="cloud-meter" aria-hidden="true">
                    <div
                      className="cloud-meter__fill"
                      style={{ transform: `scaleX(${width / 100})` }}
                    />
                  </div>
                  <span className="admin-usage__meta tabular">
                    已用 {formatResourceValue(item.key, raw)}
                    {typeof budgetValue === "number"
                      ? ` / 上限 ${formatResourceValue(item.key, budgetValue)}`
                      : ""}
                  </span>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {policy && (
        <div className="cloud-card">
          <div className="cloud-card__head">
            <div>
              <h3 className="cloud-card__title">每日额度</h3>
              <p className="cloud-card__subtitle tabular">
                当前第 {policy.version} 版 ·{" "}
                {formatShanghaiDateTime(policy.updatedAt)} 更新
              </p>
            </div>
            <button
              type="button"
              className="subpage-topbar__action"
              disabled={busy}
              onClick={openQuota}
            >
              调整额度
            </button>
          </div>
          <div className="admin-kv">
            <div className="admin-kv__row">
              <div className="admin-kv__text">
                <span className="admin-kv__label">每人每天普通同步</span>
                <span className="admin-kv__desc">
                  首次全量上传不占额度，之后按实际提交的增量计次
                </span>
              </div>
              <span className="admin-kv__value tabular">
                {policy.normalFullDaily} 次
              </span>
            </div>
            <div className="admin-kv__row">
              <div className="admin-kv__text">
                <span className="admin-kv__label">每人每天学习进度同步</span>
                <span className="admin-kv__desc">
                  只同步刷题、考试等学习记录
                </span>
              </div>
              <span className="admin-kv__value tabular">
                {policy.normalProgressDaily} 次
              </span>
            </div>
            <div className="admin-kv__row">
              <div className="admin-kv__text">
                <span className="admin-kv__label">保留历史备份</span>
                <span className="admin-kv__desc">
                  超出数量后自动删除最旧的一份
                </span>
              </div>
              <span className="admin-kv__value tabular">
                {policy.backupRetentionCount} 个
              </span>
            </div>
          </div>
          <div className="admin-card-foot">
            <button
              type="button"
              className="btn-ghost"
              disabled={busy}
              onClick={() => {
                setRollbackError(null);
                setRollbackOpen(true);
              }}
            >
              <RotateCcw size={14} strokeWidth={2} aria-hidden="true" />
              <span>恢复上一版</span>
            </button>
          </div>
        </div>
      )}

      {policy &&
        (policy.writePaused ? (
          <div className="cloud-card admin-alert" role="status">
            <div className="admin-alert__body">
              <strong className="admin-alert__title">全站上传已暂停</strong>
              <span className="admin-alert__desc">
                {resumeError ??
                  "所有同学的数据都先保存在本机，恢复后会自动继续上传。"}
              </span>
            </div>
            <button
              type="button"
              className="btn-secondary"
              disabled={busy}
              onClick={() => void handleResumeUploads()}
            >
              {busy ? "处理中…" : "恢复上传"}
            </button>
          </div>
        ) : (
          <div className="cloud-card admin-pause-row">
            <div className="admin-pause-row__text">
              <strong>暂停所有上传</strong>
              <span>
                遇到异常时使用：开启后全校同学都无法上传，数据仍保留在本机。
              </span>
            </div>
            <button
              type="button"
              className="cloud-btn-critical"
              disabled={busy}
              onClick={() => {
                setPauseError(null);
                setPauseOpen(true);
              }}
            >
              <ShieldAlert size={15} strokeWidth={2} aria-hidden="true" />
              <span>暂停所有上传</span>
            </button>
          </div>
        ))}

      <div className="admin-list">
        <div className="admin-list__row admin-list__row--head">
          <h3 className="cloud-card__title">最近操作</h3>
          <span className="admin-muted tabular">
            {auditLogs.length > 0
              ? `最近 ${Math.min(auditLogs.length, 20)} 条`
              : ""}
          </span>
        </div>
        {auditLogs.length === 0 ? (
          <div className="admin-list__row">
            <span className="admin-list__meta">还没有操作记录</span>
          </div>
        ) : (
          auditLogs.slice(0, 20).map((log) => {
            const target = describeAuditTarget(log.action, log.target);
            return (
              <div key={log.logId} className="admin-list__row">
                <div className="admin-list__main">
                  <span className="admin-list__title">
                    {describeAuditAction(log.action)}
                    {target ? ` · ${target}` : ""}
                  </span>
                  <span className="admin-list__meta tabular">
                    操作人 {log.operatorId} ·{" "}
                    {formatShanghaiDateTime(log.createdAt)}
                  </span>
                </div>
              </div>
            );
          })
        )}
      </div>

      <ModalSheet
        open={quotaOpen}
        onClose={closeQuota}
        disableDismiss={busy}
        labelledBy="admin-quota-title"
        variant={modalVariant}
      >
        <div className="shared-modal__head">
          <div className="shared-modal__head-text">
            <h2 id="admin-quota-title" className="shared-modal__title">
              调整额度
            </h2>
            <p className="shared-modal__subtitle">保存后立即对全校生效。</p>
          </div>
          <button
            type="button"
            className="shared-modal__close"
            onClick={closeQuota}
            disabled={busy}
            aria-label="关闭"
          >
            <X size={18} strokeWidth={2} aria-hidden="true" />
          </button>
        </div>
        <form className="admin-modal-form" onSubmit={(event) => void handleSaveQuota(event)}>
          <div className="shared-modal__scroll admin-modal-body">
            {quotaError && (
              <div className="feedback-banner feedback-banner--error" role="alert">
                <span>{quotaError}</span>
              </div>
            )}
            <div className="cloud-field">
              <label className="cloud-field__label" htmlFor="pol-full">
                每人每天普通同步次数
              </label>
              <input
                id="pol-full"
                type="number"
                min={0}
                max={50}
                step={1}
                className="cloud-input tabular"
                value={draftFull}
                onChange={(event) => setDraftFull(Number(event.target.value))}
                required
              />
              <span className="admin-field-hint">0–50，0 表示暂停首次上传后的普通同步</span>
            </div>
            <div className="cloud-field">
              <label className="cloud-field__label" htmlFor="pol-prog">
                每人每天学习进度同步次数
              </label>
              <input
                id="pol-prog"
                type="number"
                min={0}
                max={100}
                step={1}
                className="cloud-input tabular"
                value={draftProgress}
                onChange={(event) => setDraftProgress(Number(event.target.value))}
                required
              />
              <span className="admin-field-hint">0–100，0 表示不允许同步进度</span>
            </div>
            <div className="cloud-field">
              <label className="cloud-field__label" htmlFor="pol-ret">
                保留历史备份数
              </label>
              <input
                id="pol-ret"
                type="number"
                min={1}
                max={3}
                step={1}
                className="cloud-input tabular"
                value={draftRetention}
                onChange={(event) =>
                  setDraftRetention(Number(event.target.value))
                }
                required
              />
              <span className="admin-field-hint">1–3，超出后自动删除最旧的备份</span>
            </div>
          </div>
          <div className="admin-modal-actions">
            <button
              type="button"
              className="btn-secondary"
              disabled={busy}
              onClick={closeQuota}
            >
              取消
            </button>
            <button type="submit" className="btn-primary" disabled={busy}>
              {busy ? "保存中…" : "保存"}
            </button>
          </div>
        </form>
      </ModalSheet>

      <ModalSheet
        open={pauseOpen}
        onClose={() => {
          if (!busy) setPauseOpen(false);
        }}
        disableDismiss={busy}
        labelledBy="admin-pause-title"
        variant={modalVariant}
      >
        <div className="shared-modal__head">
          <div className="shared-modal__head-text">
            <h2 id="admin-pause-title" className="shared-modal__title">
              暂停所有上传？
            </h2>
            <p className="shared-modal__subtitle">
              开启后，全校同学（包括管理员）都无法上传数据。
            </p>
          </div>
          <button
            type="button"
            className="shared-modal__close"
            onClick={() => {
              if (!busy) setPauseOpen(false);
            }}
            disabled={busy}
            aria-label="关闭"
          >
            <X size={18} strokeWidth={2} aria-hidden="true" />
          </button>
        </div>
        <div className="shared-modal__scroll">
          {pauseError && (
            <div className="feedback-banner feedback-banner--error" role="alert">
              <span>{pauseError}</span>
            </div>
          )}
          <p className="shared-modal__subtitle">
            数据会留在各人本机，不会丢失；恢复后自动继续上传。
          </p>
        </div>
        <div className="admin-modal-actions">
          <button
            type="button"
            className="btn-secondary"
            disabled={busy}
            onClick={() => {
              if (!busy) setPauseOpen(false);
            }}
          >
            取消
          </button>
          <button
            type="button"
            className="cloud-btn-critical"
            disabled={busy}
            onClick={() => void handleConfirmPause()}
          >
            {busy ? "处理中…" : "确认暂停"}
          </button>
        </div>
      </ModalSheet>

      <ModalSheet
        open={rollbackOpen}
        onClose={() => {
          if (!busy) setRollbackOpen(false);
        }}
        disableDismiss={busy}
        labelledBy="admin-rollback-title"
        variant={modalVariant}
      >
        <div className="shared-modal__head">
          <div className="shared-modal__head-text">
            <h2 id="admin-rollback-title" className="shared-modal__title">
              恢复到上一版额度？
            </h2>
            <p className="shared-modal__subtitle">
              会用上一版的数值覆盖当前设置，并生成一个新版本。
            </p>
          </div>
          <button
            type="button"
            className="shared-modal__close"
            onClick={() => {
              if (!busy) setRollbackOpen(false);
            }}
            disabled={busy}
            aria-label="关闭"
          >
            <X size={18} strokeWidth={2} aria-hidden="true" />
          </button>
        </div>
        <div className="shared-modal__scroll">
          {rollbackError && (
            <div className="feedback-banner feedback-banner--error" role="alert">
              <span>{rollbackError}</span>
            </div>
          )}
        </div>
        <div className="admin-modal-actions">
          <button
            type="button"
            className="btn-secondary"
            disabled={busy}
            onClick={() => {
              if (!busy) setRollbackOpen(false);
            }}
          >
            取消
          </button>
          <button
            type="button"
            className="btn-primary"
            disabled={busy}
            onClick={() => void handleConfirmRollback()}
          >
            {busy ? "处理中…" : "确认恢复"}
          </button>
        </div>
      </ModalSheet>
    </section>
  );
}
