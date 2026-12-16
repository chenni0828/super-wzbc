import { useEffect, useState } from "react";
import { Calendar, Copy, RotateCcw, Share2, Trash2, X } from "lucide-react";
import { useViewportMode } from "../../platform/viewport";
import { ModalSheet } from "../../shared/ModalSheet";
import { SelectField, type SelectFieldOption } from "../../shared/SelectField";
import { copyTextToClipboard } from "../system/api";
import {
  deleteQuestionBank,
  exportQuestionBank,
  resetQuestionBankProgress,
  triggerTextFileDownload,
  updateQuestionBank,
} from "./api";
import type {
  ExportFormat,
  LinkedExamCandidate,
  QuestionBankSummary,
} from "./types";

interface BankSettingsModalProps {
  open: boolean;
  bank: QuestionBankSummary;
  linkedExamCandidates: readonly LinkedExamCandidate[];
  onClose: () => void;
  onUpdated: (message: string) => void;
  onDeleted: (message: string) => void;
}

const STREAK_OPTIONS: readonly SelectFieldOption[] = [
  { value: "1", label: "连续答对 1 次移出" },
  { value: "2", label: "连续答对 2 次移出（推荐）" },
  { value: "3", label: "连续答对 3 次移出" },
  { value: "5", label: "连续答对 5 次移出" },
];

export function BankSettingsModal({
  open,
  bank,
  linkedExamCandidates,
  onClose,
  onUpdated,
  onDeleted,
}: BankSettingsModalProps) {
  const viewport = useViewportMode();
  const [name, setName] = useState(bank.name);
  const [courseName, setCourseName] = useState(bank.courseName ?? "");
  const [targetExamDate, setTargetExamDate] = useState(
    bank.targetExamDate ?? ""
  );
  const [shuffleDefault, setShuffleDefault] = useState(
    bank.shuffleOptionsDefault
  );
  const [wrongStreak, setWrongStreak] = useState(
    String(bank.wrongAutoResolveStreak)
  );

  const [saving, setSaving] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [lastExportContent, setLastExportContent] = useState<string | null>(
    null
  );
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [confirmReset, setConfirmReset] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [modalNotice, setModalNotice] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setName(bank.name);
    setCourseName(bank.courseName ?? "");
    setTargetExamDate(bank.targetExamDate ?? "");
    setShuffleDefault(bank.shuffleOptionsDefault);
    setWrongStreak(String(bank.wrongAutoResolveStreak));
    setConfirmDelete(false);
    setConfirmReset(false);
    setError(null);
    setModalNotice(null);
  }, [open, bank]);

  useEffect(() => {
    if (!modalNotice) return;
    const timer = window.setTimeout(() => setModalNotice(null), 3600);
    return () => window.clearTimeout(timer);
  }, [modalNotice]);

  const handleSave = async () => {
    if (saving) return;
    if (!name.trim()) {
      setError("题库名称不能为空");
      return;
    }
    setSaving(true);
    setError(null);
    try {
      const res = await updateQuestionBank({
        bankId: bank.id,
        name: name.trim(),
        courseName: courseName.trim(),
        targetExamDate: targetExamDate.trim(),
        shuffleOptionsDefault: shuffleDefault,
        wrongAutoResolveStreak: Number(wrongStreak) || 2,
      });
      if (res.ok) {
        onUpdated(res.message || "已保存题库设置");
        onClose();
      } else {
        setError(res.message || "保存失败");
      }
    } finally {
      setSaving(false);
    }
  };

  const handleExport = async (format: ExportFormat) => {
    if (exporting) return;
    setExporting(true);
    setError(null);
    try {
      const res = await exportQuestionBank({
        bankId: bank.id,
        format,
        shareOnMobile: true,
      });
      if (res.ok && res.data) {
        setLastExportContent(res.data.content);
        setModalNotice(res.message || `已导出 ${res.data.fileName}`);
      } else {
        setError(res.message || "导出题库失败");
      }
    } finally {
      setExporting(false);
    }
  };

  const handleCopyExport = async () => {
    if (!lastExportContent) return;
    const ok = await copyTextToClipboard(lastExportContent);
    if (ok) {
      setError(null);
      setModalNotice("已将题库内容复制到剪贴板，可直接发给同学导入");
    } else {
      triggerTextFileDownload(`${bank.name}.jsonl`, lastExportContent);
    }
  };

  const handleResetProgress = async () => {
    setSaving(true);
    try {
      const res = await resetQuestionBankProgress(bank.id, "all");
      if (res.ok) {
        setConfirmReset(false);
        onUpdated(res.message || "已重置该题库进度");
        onClose();
      } else {
        setError(res.message || "重置进度失败");
      }
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async () => {
    setSaving(true);
    try {
      const res = await deleteQuestionBank(bank.id);
      if (res.ok) {
        onDeleted(res.message || "已删除题库");
        onClose();
      } else {
        setError(res.message || "删除题库失败");
      }
    } finally {
      setSaving(false);
    }
  };

  return (
    <ModalSheet
      open={open}
      onClose={() => {
        if (!saving && !exporting) onClose();
      }}
      disableDismiss={saving || exporting}
      labelledBy="qb-settings-modal-title"
      panelTestId="qb-settings-modal"
      variant={viewport === "mobile" ? "sheet" : "dialog"}
    >
      <div className="shared-modal__head">
        <div className="shared-modal__head-text">
          <h2 id="qb-settings-modal-title" className="shared-modal__title">
            题库设置与分享
          </h2>
          <p className="shared-modal__subtitle">
            配置考前艾宾浩斯截断日期、刷题偏好或导出题库包给同学
          </p>
        </div>
        <button
          type="button"
          className="shared-modal__close"
          disabled={saving || exporting}
          onClick={onClose}
          aria-label="关闭设置弹窗"
        >
          <X size={18} strokeWidth={1.9} aria-hidden="true" />
        </button>
      </div>

      <div className="shared-modal__scroll">
        {error && (
          <div className="feedback-banner feedback-banner--error" role="alert">
            {error}
          </div>
        )}
        {modalNotice && (
          <div className="qb-modal-notice" role="status">
            <span>{modalNotice}</span>
            <button
              type="button"
              className="qb-modal-notice__close"
              onClick={() => setModalNotice(null)}
              aria-label="关闭提示"
            >
              <X size={14} strokeWidth={2} aria-hidden="true" />
            </button>
          </div>
        )}

        <div className="qb-modal-stack">
          <div className="qb-field-row">
            <div className="qb-field">
              <label className="qb-field__label" htmlFor="qb-set-name">
                题库名称
              </label>
              <input
                id="qb-set-name"
                type="text"
                className="qb-input"
                value={name}
                onChange={(e) => setName(e.target.value)}
              />
            </div>
            <div className="qb-field">
              <label className="qb-field__label" htmlFor="qb-set-course">
                对应课程（选填）
              </label>
              <input
                id="qb-set-course"
                type="text"
                className="qb-input"
                placeholder="如：计算机组成原理"
                value={courseName}
                onChange={(e) => setCourseName(e.target.value)}
              />
            </div>
          </div>

          <div className="qb-field">
            <div className="qb-section-head">
              <label className="qb-field__label" htmlFor="qb-set-exam-date">
                目标考试日（距考试 30 天内自动压缩艾宾浩斯复习间隔）
              </label>
              {targetExamDate && (
                <button
                  type="button"
                  className="btn-ghost"
                  onClick={() => setTargetExamDate("")}
                >
                  清除日期
                </button>
              )}
            </div>
            <input
              id="qb-set-exam-date"
              type="date"
              className="qb-input"
              value={targetExamDate}
              onChange={(e) => setTargetExamDate(e.target.value)}
            />
            {linkedExamCandidates.length > 0 && (
              <div className="qb-inline-actions">
                {linkedExamCandidates.slice(0, 4).map((cand) => (
                  <button
                    key={`${cand.courseName}-${cand.examDate}`}
                    type="button"
                    className={`qb-chip-btn${targetExamDate === cand.examDate ? " is-active" : ""}`}
                    onClick={() => {
                      setTargetExamDate(cand.examDate);
                      if (!courseName.trim()) {
                        setCourseName(cand.courseName);
                      }
                    }}
                  >
                    <Calendar size={12} strokeWidth={1.9} aria-hidden="true" />
                    <span>
                      {cand.courseName} · {cand.examDate}（{cand.daysLeft}天）
                    </span>
                  </button>
                ))}
              </div>
            )}
          </div>

          <label className="qb-switch-row">
            <div className="qb-switch-row__info">
              <span className="qb-switch-row__title">默认选项乱序</span>
              <span className="qb-switch-row__desc">
                刷单选/多选题时随机打乱选项位置，避免背答案字母位置
              </span>
            </div>
            <input
              type="checkbox"
              className="qb-checkbox"
              checked={shuffleDefault}
              onChange={(e) => setShuffleDefault(e.target.checked)}
            />
          </label>

          <div className="qb-field">
            <label className="qb-field__label">错题自动移出错题本条件</label>
            <SelectField
              value={wrongStreak}
              options={STREAK_OPTIONS}
              onChange={setWrongStreak}
              ariaLabel="错题自动移出阈值"
            />
          </div>

          <div className="qb-field">
            <label className="qb-field__label">导出与双端分享</label>
            <div className="qb-inline-actions">
              <button
                type="button"
                className="qb-light-btn"
                disabled={exporting || bank.totalQuestions === 0}
                onClick={() => void handleExport("jsonl")}
                data-testid="qb-export-jsonl-btn"
              >
                <Share2 size={14} strokeWidth={1.9} aria-hidden="true" />
                <span>{exporting ? "导出中..." : "导出 JSONL"}</span>
              </button>
              <button
                type="button"
                className="qb-light-btn"
                disabled={exporting || bank.totalQuestions === 0}
                onClick={() => void handleExport("json")}
                data-testid="qb-export-json-btn"
              >
                <Share2 size={14} strokeWidth={1.9} aria-hidden="true" />
                <span>导出 JSON 包</span>
              </button>
              <button
                type="button"
                className="qb-light-btn"
                disabled={exporting || bank.wrongCount === 0}
                onClick={() => void handleExport("markdown_wrong")}
                data-testid="qb-export-md-wrong-btn"
              >
                <Share2 size={14} strokeWidth={1.9} aria-hidden="true" />
                <span>导出错题卷 (.md)</span>
              </button>
              {lastExportContent && (
                <button
                  type="button"
                  className="qb-light-btn"
                  onClick={() => void handleCopyExport()}
                >
                  <Copy size={14} strokeWidth={1.9} aria-hidden="true" />
                  <span>复制内容</span>
                </button>
              )}
            </div>
          </div>

          <div className="qb-field">
            <label className="qb-field__label">危险操作</label>
            <div className="qb-inline-actions">
              {!confirmReset ? (
                <button
                  type="button"
                  className="qb-light-btn"
                  disabled={saving}
                  onClick={() => {
                    setConfirmReset(true);
                    setConfirmDelete(false);
                  }}
                >
                  <RotateCcw size={14} strokeWidth={1.9} aria-hidden="true" />
                  <span>重置刷题进度</span>
                </button>
              ) : (
                <button
                  type="button"
                  className="qb-light-btn qb-light-btn--danger"
                  disabled={saving}
                  onClick={() => void handleResetProgress()}
                >
                  <span>确认清空全部作答与记忆曲线</span>
                </button>
              )}

              {!confirmDelete ? (
                <button
                  type="button"
                  className="qb-light-btn qb-light-btn--danger"
                  disabled={saving}
                  onClick={() => {
                    setConfirmDelete(true);
                    setConfirmReset(false);
                  }}
                  data-testid="qb-delete-bank-trigger"
                >
                  <Trash2 size={14} strokeWidth={1.9} aria-hidden="true" />
                  <span>删除题库</span>
                </button>
              ) : (
                <button
                  type="button"
                  className="qb-light-btn qb-light-btn--danger"
                  disabled={saving}
                  onClick={() => void handleDelete()}
                  data-testid="qb-delete-bank-confirm"
                >
                  <span>确认永久删除「{bank.name}」</span>
                </button>
              )}
            </div>
          </div>
        </div>
      </div>

      <div className="qb-modal-footer">
        <button
          type="button"
          className="btn-secondary"
          disabled={saving}
          onClick={onClose}
        >
          取消
        </button>
        <button
          type="button"
          className="btn-primary"
          disabled={saving}
          onClick={() => void handleSave()}
          data-testid="qb-settings-save-btn"
        >
          {saving ? "保存中..." : "保存设置"}
        </button>
      </div>
    </ModalSheet>
  );
}
