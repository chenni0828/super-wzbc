import { useState, type FormEvent } from "react";
import { ArrowLeft, BookOpen, CircleAlert, Pencil, Upload, X } from "lucide-react";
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
import type {
  AdminActionOutcome,
  AdminDiffOutcome,
  CatalogDiffPreview,
  CatalogItemView,
  PublishBankInput,
} from "./types";

const QUESTION_TYPE_LABELS: Record<string, string> = {
  single: "单选",
  multi: "多选",
  judge: "判断",
  blank: "填空",
  open: "简答",
};

const SAMPLE_BANK_CONTENT = [
  '{"sourceId":"cs-001","t":"single","c":"第1章 概论","s":"基础概念","q":"CPU 直接执行的语言是（ ）。","o":["高级语言","汇编语言","机器语言","流程图"],"a":"C","e":"硬件仅直接译码机器语言指令。"}',
  '{"sourceId":"cs-002","t":"judge","c":"第1章 概论","s":"基础概念","q":"1 KB 等于 1024 字节。","a":true,"e":"存储容量按 2 的幂次换算。"}',
].join("\n");

interface AdminBankPanelProps {
  banks: CatalogItemView[];
  busy: boolean;
  error: string | null;
  onRetry: () => void;
  onDiff?: (input: PublishBankInput, itemId: string) => Promise<AdminDiffOutcome>;
  onPublish: (input: PublishBankInput, itemId?: string) => Promise<AdminActionOutcome>;
  onToggleActive: (itemId: string, active: boolean) => Promise<AdminActionOutcome>;
}

export function AdminBankPanel({
  banks,
  busy,
  error,
  onRetry,
  onDiff,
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
  const [diffPreview, setDiffPreview] = useState<CatalogDiffPreview | null>(null);
  const [pendingPayload, setPendingPayload] = useState<PublishBankInput | null>(null);
  const [offlineTarget, setOfflineTarget] = useState<CatalogItemView | null>(null);
  const [offlineError, setOfflineError] = useState<string | null>(null);

  const trimmedContent = content.trim();
  const byteLength = new TextEncoder().encode(trimmedContent).byteLength;
  const lineCount = trimmedContent
    ? trimmedContent.split(/\r?\n/).filter((line) => line.trim().length > 0).length
    : 0;

  const resetDiffStep = () => {
    setDiffPreview(null);
    setPendingPayload(null);
  };

  const closeModal = () => {
    if (!busy) {
      setOpen(false);
      resetDiffStep();
    }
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
    resetDiffStep();
    setOpen(true);
  };

  const openEdit = (bank: CatalogItemView) => {
    setEditing(bank);
    setTitle(bank.title);
    setSummary(bank.summary ?? "");
    setContent("");
    setExternalUrl(bank.externalUrl ?? "");
    setFormError(null);
    resetDiffStep();
    setOpen(true);
  };

  const finishPublishSuccess = () => {
    setOpen(false);
    setEditing(null);
    setTitle("");
    setSummary("");
    setContent("");
    setExternalUrl("");
    resetDiffStep();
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
    const payload: PublishBankInput = {
      title: title.trim(),
      summary: summary.trim(),
      content: payloadContent,
      externalUrl: cleanExternalUrl || null,
    };

    // 编辑既有题库时，先与线上版本执行语义级变更对比，再由管理员确认是否发布。
    if (editing && onDiff) {
      const diffOutcome = await onDiff(payload, editing.itemId);
      if (diffOutcome.ok && diffOutcome.data) {
        setPendingPayload(payload);
        setDiffPreview(diffOutcome.data);
      } else {
        setFormError(diffOutcome.message || "变更对比失败，请稍后重试");
      }
      return;
    }

    const outcome = await onPublish(payload, editing?.itemId);
    if (outcome.ok) {
      finishPublishSuccess();
    } else {
      setFormError(outcome.message);
    }
  };

  const handleConfirmUpdate = async () => {
    if (busy || !editing || !pendingPayload || !diffPreview?.diff.hasAnyChange) return;
    setFormError(null);
    const outcome = await onPublish(pendingPayload, editing.itemId);
    if (outcome.ok) {
      finishPublishSuccess();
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
          description="点「发布题库」发布第一份，本校同学即可在「题库 → 官方题库」免登录导入。"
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
              {diffPreview
                ? `变更校验 · 当前 v${diffPreview.currentVersion}`
                : editing
                  ? "编辑官方题库"
                  : "发布官方题库"}
            </h2>
            <p className="shared-modal__subtitle">
              {diffPreview
                ? diffPreview.diff.hasAnyChange
                  ? "请核对以下变更明细，确认无误后再发布更新。"
                  : "当前内容与线上版本完全一致，无需重复上传。"
                : editing
                  ? "上传前会自动对比线上当前版本并列出具体改动；题目留空则沿用原文件。"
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
        {diffPreview && editing ? (
          <div className="admin-modal-form" data-testid="admin-bank-diff-preview">
            <div className="shared-modal__scroll admin-modal-body">
              {formError && (
                <div className="feedback-banner feedback-banner--error" role="alert">
                  <span>{formError}</span>
                </div>
              )}

              {!diffPreview.diff.hasAnyChange ? (
                <div className="admin-diff-empty" data-testid="admin-bank-diff-identical">
                  <strong>内容与当前 v{diffPreview.currentVersion} 完全一致</strong>
                  <p>
                    题库名称、简介、外部链接及所有题目内容与顺序均无实质变化，已拦截本次上传，避免空涨版本号触发无效更新。
                  </p>
                </div>
              ) : (
                <>
                  <div className="admin-diff-stats tabular" aria-label="变更统计">
                    <div className="admin-diff-stat">
                      <span className="admin-diff-stat__label">题量</span>
                      <strong className="admin-diff-stat__value">
                        {diffPreview.diff.summary.beforeCount} → {diffPreview.diff.summary.afterCount}
                      </strong>
                    </div>
                    <div className="admin-diff-stat">
                      <span className="admin-diff-stat__label">新增</span>
                      <strong className="admin-diff-stat__value">
                        +{diffPreview.diff.summary.addedCount}
                      </strong>
                    </div>
                    <div className="admin-diff-stat">
                      <span className="admin-diff-stat__label">修改</span>
                      <strong className="admin-diff-stat__value">
                        {diffPreview.diff.summary.modifiedCount}
                      </strong>
                    </div>
                    <div className="admin-diff-stat">
                      <span className="admin-diff-stat__label">移除</span>
                      <strong className="admin-diff-stat__value">
                        -{diffPreview.diff.summary.removedCount}
                      </strong>
                    </div>
                    <div className="admin-diff-stat">
                      <span className="admin-diff-stat__label">调序</span>
                      <strong className="admin-diff-stat__value">
                        {diffPreview.diff.summary.movedCount}
                      </strong>
                    </div>
                  </div>

                  {!diffPreview.diff.contentChanged &&
                    diffPreview.diff.metadataChanges.length > 0 && (
                      <p className="admin-diff-note" data-testid="admin-bank-diff-meta-only">
                        题目内容与当前版本一致：确认后仅更新题库信息并沿用原题库文件，学生端无需重新下载题库包。
                      </p>
                    )}

                  {diffPreview.diff.orderChanged &&
                    diffPreview.diff.summary.addedCount === 0 &&
                    diffPreview.diff.summary.removedCount === 0 &&
                    diffPreview.diff.summary.modifiedCount === 0 && (
                      <p className="admin-diff-note" data-testid="admin-bank-diff-order-only">
                        本次题目内容未变，仅调整了 {diffPreview.diff.summary.movedCount} 处题目排列顺序。
                      </p>
                    )}

                  {diffPreview.diff.summary.removedCount > 0 &&
                    diffPreview.diff.summary.missingSourceIdCount > 0 && (
                      <p className="admin-diff-note">
                        提示：新题库中有 {diffPreview.diff.summary.missingSourceIdCount} 题未填写 sourceId，修改题干会被识别为“移除旧题 + 新增新题”，可能影响已导入同学的原题笔记匹配。
                      </p>
                    )}

                  {diffPreview.diff.metadataChanges.length > 0 && (
                    <section className="admin-diff-group" aria-label="基本信息变更">
                      <h3 className="admin-diff-group__title">
                        基本信息变更（{diffPreview.diff.metadataChanges.length}）
                      </h3>
                      <div className="admin-diff-list">
                        {diffPreview.diff.metadataChanges.map((change) => (
                          <div key={change.field} className="admin-diff-item">
                            <span className="admin-diff-item__head">{change.label}</span>
                            <div className="admin-diff-kv">
                              <span className="admin-diff-kv__tag">原</span>
                              <span>{change.before}</span>
                            </div>
                            <div className="admin-diff-kv">
                              <span className="admin-diff-kv__tag admin-diff-kv__tag--after">新</span>
                              <span>{change.after}</span>
                            </div>
                          </div>
                        ))}
                      </div>
                    </section>
                  )}

                  {diffPreview.diff.modified.length > 0 && (
                    <section className="admin-diff-group" aria-label="修改题目明细">
                      <h3 className="admin-diff-group__title tabular">
                        修改题目（{diffPreview.diff.summary.modifiedCount}）
                      </h3>
                      <div className="admin-diff-list">
                        {diffPreview.diff.modified.map((item) => (
                          <div key={item.officialKey} className="admin-diff-item">
                            <div className="admin-diff-item__head">
                              <span className="admin-chip admin-chip--active">
                                {QUESTION_TYPE_LABELS[item.type] ?? item.type}
                              </span>
                              <span className="admin-diff-item__stem">{item.stemPreview}</span>
                            </div>
                            {item.changedFields.map((field) => (
                              <div key={field.field} className="admin-diff-field-block">
                                <span className="admin-diff-field-block__label">
                                  {field.label}
                                </span>
                                <div className="admin-diff-kv">
                                  <span className="admin-diff-kv__tag">原</span>
                                  <span>{field.before}</span>
                                </div>
                                <div className="admin-diff-kv">
                                  <span className="admin-diff-kv__tag admin-diff-kv__tag--after">新</span>
                                  <span>{field.after}</span>
                                </div>
                              </div>
                            ))}
                          </div>
                        ))}
                        {diffPreview.diff.truncated.modified > 0 && (
                          <p className="admin-field-hint tabular">
                            另有 {diffPreview.diff.truncated.modified} 道修改题目未全部展开
                          </p>
                        )}
                      </div>
                    </section>
                  )}

                  {diffPreview.diff.added.length > 0 && (
                    <section className="admin-diff-group" aria-label="新增题目明细">
                      <h3 className="admin-diff-group__title tabular">
                        新增题目（{diffPreview.diff.summary.addedCount}）
                      </h3>
                      <div className="admin-diff-list">
                        {diffPreview.diff.added.map((item) => (
                          <div key={item.officialKey} className="admin-diff-item">
                            <div className="admin-diff-item__head">
                              <span className="admin-chip admin-chip--strong">+</span>
                              <span className="admin-chip admin-chip--active">
                                {QUESTION_TYPE_LABELS[item.type] ?? item.type}
                              </span>
                              <span className="admin-diff-item__stem">{item.stemPreview}</span>
                            </div>
                            {item.chapter && (
                              <span className="admin-field-hint">{item.chapter}</span>
                            )}
                          </div>
                        ))}
                        {diffPreview.diff.truncated.added > 0 && (
                          <p className="admin-field-hint tabular">
                            另有 {diffPreview.diff.truncated.added} 道新增题目未全部展开
                          </p>
                        )}
                      </div>
                    </section>
                  )}

                  {diffPreview.diff.removed.length > 0 && (
                    <section className="admin-diff-group" aria-label="移除题目明细">
                      <h3 className="admin-diff-group__title tabular">
                        移除题目（{diffPreview.diff.summary.removedCount}）
                      </h3>
                      <div className="admin-diff-list">
                        {diffPreview.diff.removed.map((item) => (
                          <div key={item.officialKey} className="admin-diff-item">
                            <div className="admin-diff-item__head">
                              <span className="admin-chip admin-chip--muted">-</span>
                              <span className="admin-chip admin-chip--active">
                                {QUESTION_TYPE_LABELS[item.type] ?? item.type}
                              </span>
                              <span className="admin-diff-item__stem">{item.stemPreview}</span>
                            </div>
                            {item.chapter && (
                              <span className="admin-field-hint">{item.chapter}</span>
                            )}
                          </div>
                        ))}
                        {diffPreview.diff.truncated.removed > 0 && (
                          <p className="admin-field-hint tabular">
                            另有 {diffPreview.diff.truncated.removed} 道移除题目未全部展开
                          </p>
                        )}
                      </div>
                    </section>
                  )}

                  {diffPreview.diff.moved.length > 0 && (
                    <section className="admin-diff-group" aria-label="题目顺序调整明细">
                      <h3 className="admin-diff-group__title tabular">
                        顺序调整（{diffPreview.diff.summary.movedCount}）
                      </h3>
                      <div className="admin-diff-list">
                        {diffPreview.diff.moved.map((item) => (
                          <div key={item.officialKey} className="admin-diff-item">
                            <div className="admin-diff-item__head">
                              <span className="admin-chip admin-chip--active tabular">
                                #{item.fromIndex} → #{item.toIndex}
                              </span>
                              <span className="admin-diff-item__stem">{item.stemPreview}</span>
                            </div>
                          </div>
                        ))}
                        {diffPreview.diff.truncated.moved > 0 && (
                          <p className="admin-field-hint tabular">
                            另有 {diffPreview.diff.truncated.moved} 道顺位变动题目未全部展开
                          </p>
                        )}
                      </div>
                    </section>
                  )}
                </>
              )}
            </div>
            <div className="admin-modal-actions">
              <button
                type="button"
                className="btn-secondary"
                disabled={busy}
                onClick={() => {
                  setFormError(null);
                  resetDiffStep();
                }}
              >
                <ArrowLeft size={14} strokeWidth={2} aria-hidden="true" />
                <span>返回修改</span>
              </button>
              {diffPreview.diff.hasAnyChange ? (
                <button
                  type="button"
                  className="btn-primary"
                  disabled={busy}
                  data-testid="admin-bank-confirm-publish"
                  onClick={() => void handleConfirmUpdate()}
                >
                  {busy ? "更新中…" : `确认更新至 v${diffPreview.currentVersion + 1}`}
                </button>
              ) : (
                <button
                  type="button"
                  className="btn-secondary"
                  disabled={busy}
                  onClick={closeModal}
                >
                  关闭
                </button>
              )}
            </div>
          </div>
        ) : (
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
                    ? "不修改题目内容就留空；填写后将与线上版本对比差异"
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
              {busy
                ? editing && onDiff
                  ? "比对中…"
                  : "保存中…"
                : editing && onDiff
                  ? "校验变更"
                  : editing
                    ? "保存"
                    : "发布"}
            </button>
          </div>
        </form>
        )}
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
                  下架后，官方题库目录将不再展示此题库。已导入的题库不受影响，外部镜像需单独下架。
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
