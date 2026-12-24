import { useState, type FormEvent } from "react";
import { CircleAlert, Copy, KeyRound, Plus, X } from "lucide-react";
import { useViewportMode } from "../../platform/viewport";
import { EmptyStateCard } from "../../shared/EmptyStateCard";
import { ModalSheet } from "../../shared/ModalSheet";
import {
  describeInvite,
  formatShanghaiDate,
  validateInviteInput,
} from "./adminFormat";
import type { AdminActionOutcome, CreateInviteInput, InviteItem } from "./types";

interface AdminInvitesPanelProps {
  invites: InviteItem[];
  generatedCodes: string[];
  busy: boolean;
  error: string | null;
  onRetry: () => void;
  onCreate: (input: CreateInviteInput) => Promise<AdminActionOutcome>;
  onRevoke: (codeHash: string) => Promise<AdminActionOutcome>;
  onCopy: (text: string, successMessage: string) => void;
  onDismissCodes: () => void;
}

export function AdminInvitesPanel({
  invites,
  generatedCodes,
  busy,
  error,
  onRetry,
  onCreate,
  onRevoke,
  onCopy,
  onDismissCodes,
}: AdminInvitesPanelProps) {
  const viewport = useViewportMode();
  const [createOpen, setCreateOpen] = useState(false);
  const [count, setCount] = useState(5);
  const [maxUses, setMaxUses] = useState(1);
  const [days, setDays] = useState(30);
  const [note, setNote] = useState("");
  const [formError, setFormError] = useState<string | null>(null);
  const [revokeTarget, setRevokeTarget] = useState<InviteItem | null>(null);
  const [revokeError, setRevokeError] = useState<string | null>(null);

  const closeCreate = () => {
    if (!busy) setCreateOpen(false);
  };

  const closeRevoke = () => {
    if (busy) return;
    setRevokeTarget(null);
    setRevokeError(null);
  };

  const handleCreate = async (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    const invalid = validateInviteInput(count, maxUses, days);
    if (invalid) {
      setFormError(invalid);
      return;
    }
    setFormError(null);
    const outcome = await onCreate({
      count,
      maxUses,
      expiresInDays: days,
      note: note.trim(),
    });
    if (outcome.ok) {
      setCreateOpen(false);
      setNote("");
    } else {
      setFormError(outcome.message);
    }
  };

  const handleConfirmRevoke = async () => {
    if (!revokeTarget || busy) return;
    setRevokeError(null);
    const outcome = await onRevoke(revokeTarget.codeHash);
    if (outcome.ok) {
      setRevokeTarget(null);
    } else {
      setRevokeError(outcome.message);
    }
  };

  return (
    <section
      className="admin-panel"
      role="tabpanel"
      id="admin-panel-invites"
      aria-labelledby="admin-tab-invites"
    >
      <div className="admin-section-head">
        <div className="admin-section-head__text">
          <h2 className="admin-section-head__title">邀请码</h2>
          <p className="admin-section-head__desc">
            发给同学注册云账号用，每个码可以限定次数和有效期。
          </p>
        </div>
        <button
          type="button"
          className="subpage-topbar__action subpage-topbar__action--primary admin-section-head__action"
          disabled={busy}
          onClick={() => {
            setFormError(null);
            setCreateOpen(true);
          }}
        >
          <Plus size={14} strokeWidth={2.2} aria-hidden="true" />
          <span>签发邀请码</span>
        </button>
      </div>

      {generatedCodes.length > 0 && (
        <div className="cloud-card admin-codes-card">
          <div className="cloud-card__head">
            <div>
              <h3 className="cloud-card__title">
                已生成 {generatedCodes.length} 个邀请码
              </h3>
              <p className="cloud-card__subtitle">
                明文只显示这一次，请先复制保存。
              </p>
            </div>
            <div className="cloud-actions admin-codes-card__actions">
              <button
                type="button"
                className="btn-secondary"
                onClick={() =>
                  onCopy(
                    generatedCodes.join("\n"),
                    `已复制 ${generatedCodes.length} 个邀请码`
                  )
                }
              >
                <Copy size={14} strokeWidth={2} aria-hidden="true" />
                <span>复制全部</span>
              </button>
              <button
                type="button"
                className="btn-ghost"
                onClick={onDismissCodes}
              >
                我已保存
              </button>
            </div>
          </div>
          <div className="cloud-code-box tabular">
            {generatedCodes.join("\n")}
          </div>
        </div>
      )}

      {error && invites.length === 0 ? (
        <EmptyStateCard
          tone="error"
          role="alert"
          icon={<CircleAlert size={17} strokeWidth={1.8} />}
          title="邀请码读取失败"
          description={error}
          actions={[{ label: "重试", onClick: onRetry }]}
        />
      ) : invites.length === 0 ? (
        <EmptyStateCard
          icon={<KeyRound size={17} strokeWidth={1.8} />}
          title="还没有邀请码"
          description="点「签发邀请码」生成，发给同学即可注册。"
        />
      ) : (
        <div className="admin-list">
          {invites.map((invite) => {
            const status = describeInvite(invite);
            return (
              <div key={invite.codeHash} className="admin-list__row">
                <div className="admin-list__main">
                  <span className="admin-list__title admin-code tabular">
                    {invite.codePreview}
                  </span>
                  <span className="admin-list__meta tabular">
                    已用 {invite.usedCount}/{invite.maxUses} 次 ·{" "}
                    {formatShanghaiDate(invite.expiresAt)} 到期
                    {invite.note ? ` · 备注 ${invite.note}` : ""}
                  </span>
                </div>
                <div className="admin-list__side">
                  <span
                    className={`admin-chip ${
                      status.tone === "active"
                        ? "admin-chip--active"
                        : "admin-chip--muted"
                    }`}
                  >
                    {status.label}
                  </span>
                  {status.canRevoke && (
                    <button
                      type="button"
                      className="btn-ghost admin-row-btn"
                      disabled={busy}
                      onClick={() => {
                        setRevokeError(null);
                        setRevokeTarget(invite);
                      }}
                    >
                      作废
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}

      <ModalSheet
        open={createOpen}
        onClose={closeCreate}
        disableDismiss={busy}
        labelledBy="admin-invite-create-title"
        variant={viewport === "mobile" ? "sheet" : "dialog"}
      >
        <div className="shared-modal__head">
          <div className="shared-modal__head-text">
            <h2 id="admin-invite-create-title" className="shared-modal__title">
              签发邀请码
            </h2>
            <p className="shared-modal__subtitle">
              生成后明文只显示一次，请立即复制保存。
            </p>
          </div>
          <button
            type="button"
            className="shared-modal__close"
            onClick={closeCreate}
            disabled={busy}
            aria-label="关闭"
          >
            <X size={18} strokeWidth={2} aria-hidden="true" />
          </button>
        </div>
        <form className="admin-modal-form" onSubmit={(event) => void handleCreate(event)}>
          <div className="shared-modal__scroll admin-modal-body">
            {formError && (
              <div className="feedback-banner feedback-banner--error" role="alert">
                <span>{formError}</span>
              </div>
            )}
            <div className="admin-form-grid">
              <div className="cloud-field">
                <label className="cloud-field__label" htmlFor="inv-count">
                  数量（1–50）
                </label>
                <input
                  id="inv-count"
                  type="number"
                  min={1}
                  max={50}
                  step={1}
                  className="cloud-input tabular"
                  value={count}
                  onChange={(event) => setCount(Number(event.target.value))}
                  required
                />
              </div>
              <div className="cloud-field">
                <label className="cloud-field__label" htmlFor="inv-uses">
                  每个可用次数
                </label>
                <input
                  id="inv-uses"
                  type="number"
                  min={1}
                  max={100}
                  step={1}
                  className="cloud-input tabular"
                  value={maxUses}
                  onChange={(event) => setMaxUses(Number(event.target.value))}
                  required
                />
              </div>
              <div className="cloud-field">
                <label className="cloud-field__label" htmlFor="inv-days">
                  有效天数
                </label>
                <input
                  id="inv-days"
                  type="number"
                  min={1}
                  max={365}
                  step={1}
                  className="cloud-input tabular"
                  value={days}
                  onChange={(event) => setDays(Number(event.target.value))}
                  required
                />
              </div>
            </div>
            <div className="cloud-field">
              <label className="cloud-field__label" htmlFor="inv-note">
                备注（选填）
              </label>
              <input
                id="inv-note"
                type="text"
                maxLength={120}
                className="cloud-input"
                placeholder="例如：2026 秋季试点班"
                value={note}
                onChange={(event) => setNote(event.target.value)}
              />
            </div>
          </div>
          <div className="admin-modal-actions">
            <button
              type="button"
              className="btn-secondary"
              disabled={busy}
              onClick={closeCreate}
            >
              取消
            </button>
            <button type="submit" className="btn-primary" disabled={busy}>
              {busy ? "生成中…" : "生成"}
            </button>
          </div>
        </form>
      </ModalSheet>

      <ModalSheet
        open={Boolean(revokeTarget)}
        onClose={closeRevoke}
        disableDismiss={busy}
        labelledBy="admin-invite-revoke-title"
        variant={viewport === "mobile" ? "sheet" : "dialog"}
      >
        {revokeTarget && (
          <>
            <div className="shared-modal__head">
              <div className="shared-modal__head-text">
                <h2 id="admin-invite-revoke-title" className="shared-modal__title">
                  作废这个邀请码？
                </h2>
                <p className="shared-modal__subtitle">
                  作废后不能再用于注册，已经注册的账号不受影响。
                </p>
              </div>
              <button
                type="button"
                className="shared-modal__close"
                onClick={closeRevoke}
                disabled={busy}
                aria-label="关闭"
              >
                <X size={18} strokeWidth={2} aria-hidden="true" />
              </button>
            </div>
            <div className="shared-modal__scroll">
              {revokeError && (
                <div className="feedback-banner feedback-banner--error" role="alert">
                  <span>{revokeError}</span>
                </div>
              )}
              <div className="cloud-code-box tabular">
                {revokeTarget.codePreview}
              </div>
            </div>
            <div className="admin-modal-actions">
              <button
                type="button"
                className="btn-secondary"
                disabled={busy}
                onClick={closeRevoke}
              >
                取消
              </button>
              <button
                type="button"
                className="cloud-btn-critical"
                disabled={busy}
                onClick={() => void handleConfirmRevoke()}
              >
                {busy ? "处理中…" : "确认作废"}
              </button>
            </div>
          </>
        )}
      </ModalSheet>
    </section>
  );
}
