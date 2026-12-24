import { useState, type FormEvent } from "react";
import { CircleAlert, Megaphone, Pencil, X } from "lucide-react";
import { useViewportMode } from "../../platform/viewport";
import { EmptyStateCard } from "../../shared/EmptyStateCard";
import { ModalSheet } from "../../shared/ModalSheet";
import { formatShanghaiDateTime } from "./adminFormat";
import type {
  AdminActionOutcome,
  CatalogItemView,
  PublishAnnouncementInput,
} from "./types";

function beijingInput(iso?: string | null) {
  if (!iso) return "";
  return new Date(Date.parse(iso) + 8 * 3600000).toISOString().slice(0, 16);
}

function displayStatus(item: CatalogItemView) {
  if (!item.active) return "已撤回";
  if (item.startsAt && Date.parse(item.startsAt) > Date.now()) return "待发布";
  if (item.endsAt && Date.parse(item.endsAt) <= Date.now()) return "已结束";
  return "展示中";
}

interface AdminAnnouncementPanelProps {
  announcements: CatalogItemView[];
  busy: boolean;
  error: string | null;
  onRetry: () => void;
  onPublish: (
    input: PublishAnnouncementInput,
    itemId?: string
  ) => Promise<AdminActionOutcome>;
  onToggleActive: (itemId: string, active: boolean) => Promise<AdminActionOutcome>;
}

export function AdminAnnouncementPanel({
  announcements,
  busy,
  error,
  onRetry,
  onPublish,
  onToggleActive,
}: AdminAnnouncementPanelProps) {
  const viewport = useViewportMode();
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState<CatalogItemView | null>(null);
  const [title, setTitle] = useState("");
  const [summary, setSummary] = useState("");
  const [active, setActive] = useState(true);
  const [start, setStart] = useState("");
  const [end, setEnd] = useState("");
  const [formError, setFormError] = useState<string | null>(null);
  const [withdrawTarget, setWithdrawTarget] = useState<CatalogItemView | null>(null);
  const [withdrawError, setWithdrawError] = useState<string | null>(null);

  const closeModal = () => {
    if (!busy) setOpen(false);
  };

  const closeWithdraw = () => {
    if (busy) return;
    setWithdrawTarget(null);
    setWithdrawError(null);
  };

  const openCreate = () => {
    setStart("");
    setEnd("");
    setEditing(null);
    setTitle("");
    setSummary("");
    setActive(true);
    setFormError(null);
    setOpen(true);
  };

  const openEdit = (item: CatalogItemView) => {
    setStart(beijingInput(item.startsAt));
    setEnd(beijingInput(item.endsAt));
    setEditing(item);
    setTitle(item.title);
    setSummary(item.summary ?? "");
    setActive(item.active);
    setFormError(null);
    setOpen(true);
  };

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    if (!title.trim() || !summary.trim()) {
      setFormError("请填写公告标题和内容");
      return;
    }
    if (start && end && start >= end) {
      setFormError("结束时间必须晚于开始时间");
      return;
    }
    setFormError(null);
    const outcome = await onPublish(
      {
        startsAt: start ? new Date(start + "+08:00").toISOString() : null,
        endsAt: end ? new Date(end + "+08:00").toISOString() : null,
        title: title.trim(),
        summary: summary.trim(),
        active,
      },
      editing?.itemId
    );
    if (outcome.ok) {
      setOpen(false);
      setEditing(null);
      setTitle("");
      setSummary("");
      setActive(true);
    } else {
      setFormError(outcome.message);
    }
  };

  const handleConfirmWithdraw = async () => {
    if (!withdrawTarget || busy) return;
    setWithdrawError(null);
    const outcome = await onToggleActive(withdrawTarget.itemId, false);
    if (outcome.ok) {
      setWithdrawTarget(null);
    } else {
      setWithdrawError(outcome.message);
    }
  };

  return (
    <section
      className="admin-panel"
      role="tabpanel"
      id="admin-panel-announcements"
      aria-labelledby="admin-tab-announcements"
    >
      <div className="admin-section-head">
        <div className="admin-section-head__text">
          <h2 className="admin-section-head__title">公告</h2>
          <p className="admin-section-head__desc">
            发布后，全校同学打开「云账号」页就能看到。
          </p>
        </div>
        <button
          type="button"
          className="subpage-topbar__action subpage-topbar__action--primary admin-section-head__action"
          disabled={busy}
          onClick={openCreate}
        >
          <Megaphone size={14} strokeWidth={2.1} aria-hidden="true" />
          <span>发布公告</span>
        </button>
      </div>

      {error && announcements.length === 0 ? (
        <EmptyStateCard
          tone="error"
          role="alert"
          icon={<CircleAlert size={17} strokeWidth={1.8} />}
          title="公告读取失败"
          description={error}
          actions={[{ label: "重试", onClick: onRetry }]}
        />
      ) : announcements.length === 0 ? (
        <EmptyStateCard
          icon={<Megaphone size={17} strokeWidth={1.8} />}
          title="还没有发布公告"
          description="点「发布公告」发布第一条，同学在云账号页即可看到。"
        />
      ) : (
        <div className="admin-list">
          <div className="admin-list__row admin-list__row--head">
            <h3 className="cloud-card__title">公告列表</h3>
            <span className="admin-muted tabular">{announcements.length} 条</span>
          </div>
          {announcements.map((item) => (
            <div key={item.itemId} className="admin-list__row">
              <div className="admin-list__main">
                <span className="admin-list__title">{item.title}</span>
                <span className="admin-list__meta tabular">
                  v{item.version} · {formatShanghaiDateTime(item.updatedAt)} 更新
                  {item.summary ? ` · ${item.summary}` : ""}
                </span>
              </div>
              <div className="admin-list__side">
                <span
                  className={`admin-chip ${
                    displayStatus(item) === "展示中" ? "admin-chip--active" : "admin-chip--muted"
                  }`}
                >
                  {displayStatus(item)}
                </span>
                <button
                  type="button"
                  className="btn-ghost admin-row-btn"
                  disabled={busy}
                  onClick={() => openEdit(item)}
                >
                  <Pencil size={13} strokeWidth={2} aria-hidden="true" />
                  <span>编辑</span>
                </button>
                {item.active ? (
                  <button
                    type="button"
                    className="btn-ghost admin-row-btn"
                    disabled={busy}
                    onClick={() => {
                      setWithdrawError(null);
                      setWithdrawTarget(item);
                    }}
                  >
                    撤回
                  </button>
                ) : (
                  <button
                    type="button"
                    className="btn-ghost admin-row-btn"
                    disabled={busy}
                    onClick={() => void onToggleActive(item.itemId, true)}
                  >
                    重新发布
                  </button>
                )}
              </div>
            </div>
          ))}
        </div>
      )}

      <div className="cloud-card admin-guide">
        <span className="admin-guide__icon" aria-hidden="true">
          <Megaphone size={17} strokeWidth={1.8} />
        </span>
        <div className="admin-guide__body">
          <h3 className="cloud-card__title">公告显示在哪里</h3>
          <p className="cloud-card__subtitle">
            公告会出现在同学「云账号」页的公告区；一条公告写完再发，避免重复。
          </p>
        </div>
      </div>

      <ModalSheet
        open={open}
        onClose={closeModal}
        disableDismiss={busy}
        labelledBy="admin-announcement-publish-title"
        variant={viewport === "mobile" ? "sheet" : "dialog"}
      >
        <div className="shared-modal__head">
          <div className="shared-modal__head-text">
            <h2
              id="admin-announcement-publish-title"
              className="shared-modal__title"
            >
              {editing ? "编辑公告" : "发布公告"}
            </h2>
            <p className="shared-modal__subtitle">
              {editing
                ? "保存后立即生效。"
                : "发布后展示在同学「云账号」页顶部。"}
            </p>
          </div>
          <button
            type="button"
            className="shared-modal__close"
            onClick={closeModal}
            disabled={busy}
            aria-label="关闭"
          >
            <X size={18} strokeWidth={2} aria-hidden="true" />
          </button>
        </div>
        <form className="admin-modal-form" onSubmit={(event) => void handleSubmit(event)}>
          <div className="shared-modal__scroll admin-modal-body">
            {formError && (
              <div className="feedback-banner feedback-banner--error" role="alert">
                <span>{formError}</span>
              </div>
            )}
            <div className="cloud-field">
              <label className="cloud-field__label" htmlFor="ann-title">
                公告标题
              </label>
              <input
                id="ann-title"
                type="text"
                maxLength={120}
                className="cloud-input"
                placeholder="例如：本周六凌晨系统维护"
                required
                value={title}
                onChange={(event) => setTitle(event.target.value)}
              />
            </div>
            <div className="cloud-field">
              <label className="cloud-field__label" htmlFor="ann-sum">
                公告内容
              </label>
              <textarea
                id="ann-sum"
                maxLength={500}
                className="admin-textarea admin-textarea--text"
                placeholder="写清楚时间、范围与影响即可"
                required
                value={summary}
                onChange={(event) => setSummary(event.target.value)}
              />
            </div>
            <label className="cloud-field">
              <span className="cloud-field__label">开始时间（北京时间，留空立即生效）</span>
              <input className="cloud-input" type="datetime-local" value={start} onChange={e => setStart(e.target.value)} />
            </label>
            <label className="cloud-field">
              <span className="cloud-field__label">结束时间（北京时间，留空长期展示）</span>
              <input className="cloud-input" type="datetime-local" value={end} onChange={e => setEnd(e.target.value)} />
            </label>
            <div className="admin-switch-row">
              <div>
                <span className="admin-switch-row__title">在指定时段展示</span>
                <span className="admin-switch-row__desc">
                  关闭后，这条公告不会出现在同学那边。
                </span>
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={active}
                aria-label="在指定时段展示"
                className="sync-switch"
                disabled={busy}
                onClick={() => setActive((value) => !value)}
              >
                <span className="sync-switch__thumb" />
              </button>
            </div>
          </div>
          <div className="admin-modal-actions">
            <button
              type="button"
              className="btn-secondary"
              disabled={busy}
              onClick={closeModal}
            >
              取消
            </button>
            <button type="submit" className="btn-primary" disabled={busy}>
              {busy ? "保存中…" : editing ? "保存" : "发布"}
            </button>
          </div>
        </form>
      </ModalSheet>

      <ModalSheet
        open={Boolean(withdrawTarget)}
        onClose={closeWithdraw}
        disableDismiss={busy}
        labelledBy="admin-announcement-withdraw-title"
        variant={viewport === "mobile" ? "sheet" : "dialog"}
      >
        {withdrawTarget && (
          <>
            <div className="shared-modal__head">
              <div className="shared-modal__head-text">
                <h2
                  id="admin-announcement-withdraw-title"
                  className="shared-modal__title"
                >
                  撤回这条公告？
                </h2>
                <p className="shared-modal__subtitle">
                  撤回后同学将不再看到它，之后可以重新发布。
                </p>
              </div>
              <button
                type="button"
                className="shared-modal__close"
                onClick={closeWithdraw}
                disabled={busy}
                aria-label="关闭"
              >
                <X size={18} strokeWidth={2} aria-hidden="true" />
              </button>
            </div>
            <div className="shared-modal__scroll">
              {withdrawError && (
                <div className="feedback-banner feedback-banner--error" role="alert">
                  <span>{withdrawError}</span>
                </div>
              )}
              <div className="cloud-code-box admin-textarea--text">
                {withdrawTarget.title}
              </div>
            </div>
            <div className="admin-modal-actions">
              <button
                type="button"
                className="btn-secondary"
                disabled={busy}
                onClick={closeWithdraw}
              >
                取消
              </button>
              <button
                type="button"
                className="cloud-btn-critical"
                disabled={busy}
                onClick={() => void handleConfirmWithdraw()}
              >
                {busy ? "处理中…" : "确认撤回"}
              </button>
            </div>
          </>
        )}
      </ModalSheet>
    </section>
  );
}
