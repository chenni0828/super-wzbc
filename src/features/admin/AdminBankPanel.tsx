import { useState, type FormEvent } from "react";
import { BookOpen, CircleAlert, Pencil, Upload, X } from "lucide-react";
import { useViewportMode } from "../../platform/viewport";
import { EmptyStateCard } from "../../shared/EmptyStateCard";
import { ModalSheet } from "../../shared/ModalSheet";
import {
  formatBytes,
  formatShanghaiDateTime,
  inspectOfficialBankContent,
  MAX_OFFICIAL_BANK_BYTES,
  validateSafeExternalBankUrl,
} from "./adminFormat";
import type { AdminActionOutcome, CatalogItemView, PublishBankInput } from "./types";

const SAMPLE_BANK_CONTENT = [
  '{"sourceId":"cs-001","t":"single","c":"第1章 概论","s":"基础概念","q":"CPU 直接执行的语言是（ ）。","o":["高级语言","汇编语言","机器语言","流程图"],"a":"C","e":"硬件仅直接译码机器语言指令。"}',
  '{"sourceId":"cs-002","t":"judge","c":"第1章 概论","s":"基础概念","q":"1 KB 等于 1024 字节。","a":true,"e":"存储容量按 2 的幂次换算。"}',
].join("\n");

interface AdminBankPanelProps {
  banks: CatalogItemView[];
  busy: boolean;
  error: string | null;
  onRetry: () => void;
  onPublish: (input: PublishBankInput, itemId?: string) => Promise<AdminActionOutcome>;
  onToggleActive: (itemId: string, active: boolean) => Promise<AdminActionOutcome>;
}

export function AdminBankPanel({
  banks,
  busy,
  error,
  onRetry,
  onPublish,
  onToggleActive,
}: AdminBankPanelProps) {
  const viewport = useViewportMode();
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState<CatalogItemView | null>(null);
  const [title, setTitle] = useState("");
  const [summary, setSummary] = useState("");
  const [content, setContent] = useState("");
  const [externalUrl, setExternalUrl] = useState("");
  const [formError, setFormError] = useState<string | null>(null);
  const [offlineTarget, setOfflineTarget] = useState<CatalogItemView | null>(null);
  const [offlineError, setOfflineError] = useState<string | null>(null);

  const trimmedContent = content.trim();
  const byteLength = new TextEncoder().encode(trimmedContent).byteLength;
  const lineCount = trimmedContent
    ? trimmedContent.split(/\r?\n/).filter((line) => line.trim().length > 0).length
    : 0;

  const closeModal = () => {
    if (!busy) setOpen(false);
  };

  const closeOffline = () => {
    if (busy) return;
    setOfflineTarget(null);
    setOfflineError(null);
  };

  const openCreate = () => {
    setEditing(null);
    setTitle("");
    setSummary("");
    setContent("");
    setExternalUrl("");
    setFormError(null);
    setOpen(true);
  };

  const openEdit = (bank: CatalogItemView) => {
    setEditing(bank);
    setTitle(bank.title);
    setSummary(bank.summary ?? "");
    setContent("");
    setExternalUrl(bank.externalUrl ?? "");
    setFormError(null);
    setOpen(true);
  };

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    if (!title.trim()) {
      setFormError("请填写题库名称");
      return;
    }
    const cleanExternalUrl = externalUrl.trim();
    const externalUrlErr = validateSafeExternalBankUrl(cleanExternalUrl || null);
    if (externalUrlErr) {
      setFormError(externalUrlErr);
      return;
    }
    let payloadContent = "";
    if (!editing || trimmedContent) {
      const check = inspectOfficialBankContent(content);
      if (check.error) {
        setFormError(check.error);
        return;
      }
      payloadContent = trimmedContent;
    }
    setFormError(null);
    const outcome = await onPublish(
      {
        title: title.trim(),
        summary: summary.trim(),
        content: payloadContent,
        externalUrl: cleanExternalUrl || null,
      },
      editing?.itemId
    );
    if (outcome.ok) {
      setOpen(false);
      setEditing(null);
      setTitle("");
      setSummary("");
      setContent("");
      setExternalUrl("");
    } else {
      setFormError(outcome.message);
    }
  };

  const handleConfirmOffline = async () => {
    if (!offlineTarget || busy) return;
    setOfflineError(null);
    const outcome = await onToggleActive(offlineTarget.itemId, false);
    if (outcome.ok) {
      setOfflineTarget(null);
    } else {
      setOfflineError(outcome.message);
    }
  };

  return (
    <section
      className="admin-panel"
      role="tabpanel"
      id="admin-panel-banks"
      aria-labelledby="admin-tab-banks"
    >
      <div className="admin-section-head">
        <div className="admin-section-head__text">
          <h2 className="admin-section-head__title">官方题库</h2>
          <p className="admin-section-head__desc">
            发布后，题库将公开下载。客户端可免登录导入，网页版需先登录。
          </p>
        </div>
        <button
          type="button"
          className="subpage-topbar__action subpage-topbar__action--primary admin-section-head__action"
          disabled={busy}
          onClick={openCreate}
        >
          <Upload size={14} strokeWidth={2.2} aria-hidden="true" />
          <span>发布题库</span>
        </button>
      </div>

      {error && banks.length === 0 ? (
        <EmptyStateCard
          tone="error"
          role="alert"
          icon={<CircleAlert size={17} strokeWidth={1.8} />}
          title="题库读取失败"
          description={error}
          actions={[{ label: "重试", onClick: onRetry }]}
        />
      ) : banks.length === 0 ? (
        <EmptyStateCard
          icon={<BookOpen size={17} strokeWidth={1.8} />}
          title="还没有发布题库"
          description="点「发布题库」发布第一份，本校同学即可在「题库 → 云题库」免登录导入。"
        />
      ) : (
        <div className="admin-list">
          <div className="admin-list__row admin-list__row--head">
            <h3 className="cloud-card__title">已发布题库</h3>
            <span className="admin-muted tabular">{banks.length} 个</span>
          </div>
          {banks.map((bank) => (
            <div key={bank.itemId} className="admin-list__row">
              <div className="admin-list__main">
                <span className="admin-list__title">{bank.title}</span>
                <span className="admin-list__meta tabular">
                  v{bank.version}
                  {bank.questionCount != null ? ` · ${bank.questionCount} 题` : ""}
                  {bank.byteLength != null ? ` · ${formatBytes(bank.byteLength)}` : ""}
                  {" · "}
                  {formatShanghaiDateTime(bank.updatedAt)} 更新
                  {bank.externalUrl ? " · 外部镜像" : ""}
                  {bank.summary ? ` · ${bank.summary}` : ""}
                  {!bank.fileId ? " · 未绑定文件" : ""}
                </span>
              </div>
              <div className="admin-list__side">
                <span
                  className={`admin-chip ${
                    bank.active ? "admin-chip--active" : "admin-chip--muted"
                  }`}
                >
                  {bank.active ? "已上架" : "已下架"}
                </span>
                <button
                  type="button"
                  className="btn-ghost admin-row-btn"
                  disabled={busy}
                  onClick={() => openEdit(bank)}
                >
                  <Pencil size={13} strokeWidth={2} aria-hidden="true" />
                  <span>编辑</span>
                </button>
                {bank.active ? (
                  <button
                    type="button"
                    className="btn-ghost admin-row-btn"
                    disabled={busy}
                    onClick={() => {
                      setOfflineError(null);
                      setOfflineTarget(bank);
                    }}
                  >
                    下架
                  </button>
                ) : (
                  <button
                    type="button"
                    className="btn-ghost admin-row-btn"
                    disabled={busy}
                    onClick={() => void onToggleActive(bank.itemId, true)}
                  >
                    重新上架
                  </button>
                )}
              </div>
            </div>
          ))}
        </div>
      )}

      <div className="cloud-card admin-guide">
        <span className="admin-guide__icon" aria-hidden="true">
          <BookOpen size={17} strokeWidth={1.8} />
        </span>
        <div className="admin-guide__body">
          <h3 className="cloud-card__title">每行一道题，标准 JSON / JSONL</h3>
          <p className="cloud-card__subtitle">
            内容可从题库页「导入」里的 AI 提示词生成；单份不超过 4 MB。
          </p>
          <div className="cloud-code-box admin-guide__sample tabular">
            {SAMPLE_BANK_CONTENT}
          </div>
        </div>
      </div>

      <ModalSheet
        open={open}
        onClose={closeModal}
        disableDismiss={busy}
        labelledBy="admin-bank-publish-title"
        variant={viewport === "mobile" ? "sheet" : "dialog"}
      >
        <div className="shared-modal__head">
          <div className="shared-modal__head-text">
            <h2 id="admin-bank-publish-title" className="shared-modal__title">
              {editing ? "编辑官方题库" : "发布官方题库"}
            </h2>
            <p className="shared-modal__subtitle">
              {editing
                ? "保存后立即生效；题目内容留空则沿用原文件。"
                : "发布后立即对全校同学可见。"}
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
              <label className="cloud-field__label" htmlFor="ob-title">
                题库名称
              </label>
              <input
                id="ob-title"
                type="text"
                maxLength={120}
                className="cloud-input"
                placeholder="例如：2026 秋季《计算机组成原理》期末题库"
                required
                value={title}
                onChange={(event) => setTitle(event.target.value)}
              />
            </div>
            <div className="cloud-field">
              <label className="cloud-field__label" htmlFor="ob-sum">
                一句话简介（选填）
              </label>
              <input
                id="ob-sum"
                type="text"
                maxLength={500}
                className="cloud-input"
                placeholder="说明适用课程或考试"
                value={summary}
                onChange={(event) => setSummary(event.target.value)}
              />
            </div>
            <div className="cloud-field">
              <div className="admin-field-row">
                <label className="cloud-field__label" htmlFor="ob-jsonl">
                  题目内容{editing ? "（留空沿用原内容）" : ""}
                </label>
                <button
                  type="button"
                  className="admin-inline-link"
                  disabled={busy}
                  onClick={() => setContent(SAMPLE_BANK_CONTENT)}
                >
                  填入示例
                </button>
              </div>
              <textarea
                id="ob-jsonl"
                className="admin-textarea"
                placeholder={
                  editing
                    ? "不修改题目内容就留空；填写后将替换原文件"
                    : SAMPLE_BANK_CONTENT.split("\n")[0]
                }
                required={!editing}
                value={content}
                onChange={(event) => setContent(event.target.value)}
              />
              <span className="admin-field-hint tabular">
                支持 JSON 与 JSONL。建议为每题填写固定的 sourceId，修改题干时保留原编号。已输入 {lineCount} 行 · 约{" "}
                {formatBytes(byteLength)}
                {byteLength > MAX_OFFICIAL_BANK_BYTES ? "（超过 4 MB 上限）" : ""}
              </span>
            </div>
            <div className="cloud-field">
              <label className="cloud-field__label" htmlFor="ob-external-url">
                外部加速下载直链（选填，HTTPS）
              </label>
              <input
                id="ob-external-url"
                type="url"
                maxLength={500}
                className="cloud-input"
                placeholder="留空默认走 Appwrite 托管；高峰期可填静态 .gz 镜像链接"
                value={externalUrl}
                onChange={(event) => setExternalUrl(event.target.value)}
              />
              <span className="admin-field-hint">
                配置后客户端优先从该 HTTPS 链接下载原始 .gz 并强制校验 SHA-256，失败自动回退 Appwrite 通道。
              </span>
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
        open={Boolean(offlineTarget)}
        onClose={closeOffline}
        disableDismiss={busy}
        labelledBy="admin-bank-offline-title"
        variant={viewport === "mobile" ? "sheet" : "dialog"}
      >
        {offlineTarget && (
          <>
            <div className="shared-modal__head">
              <div className="shared-modal__head-text">
                <h2 id="admin-bank-offline-title" className="shared-modal__title">
                  下架这套题库？
                </h2>
                <p className="shared-modal__subtitle">
                  下架后，云题库目录将不再展示此题库。已导入的题库不受影响，外部镜像需单独下架。
                </p>
              </div>
              <button
                type="button"
                className="shared-modal__close"
                onClick={closeOffline}
                disabled={busy}
                aria-label="关闭"
              >
                <X size={18} strokeWidth={2} aria-hidden="true" />
              </button>
            </div>
            <div className="shared-modal__scroll">
              {offlineError && (
                <div className="feedback-banner feedback-banner--error" role="alert">
                  <span>{offlineError}</span>
                </div>
              )}
              <div className="cloud-code-box">{offlineTarget.title}</div>
            </div>
            <div className="admin-modal-actions">
              <button
                type="button"
                className="btn-secondary"
                disabled={busy}
                onClick={closeOffline}
              >
                取消
              </button>
              <button
                type="button"
                className="cloud-btn-critical"
                disabled={busy}
                onClick={() => void handleConfirmOffline()}
              >
                {busy ? "处理中…" : "确认下架"}
              </button>
            </div>
          </>
        )}
      </ModalSheet>
    </section>
  );
}
