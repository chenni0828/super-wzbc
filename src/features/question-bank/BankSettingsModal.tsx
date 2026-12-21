import { useEffect, useState } from "react";
import { Copy, RotateCcw, Share2, Trash2, X } from "lucide-react";
import { useViewportMode } from "../../platform/viewport";
import { useBankModalNotice } from "./useBankNotice";
import { ModalSheet } from "../../shared/ModalSheet";
import { SelectField, type SelectFieldOption } from "../../shared/SelectField";
import { getShanghaiParts } from "../../shared/time";
import { BankExamField, examKey, syncBankExams } from "./BankExamField";
import { copyTextToClipboard } from "../system/api";
import {
  deleteQuestionBank,
  exportQuestionBank,
  resetQuestionBankProgress,
  triggerTextFileDownload,
  updateQuestionBank,
} from "./api";
import type {
  BankDailyStudyPlan,
  BankExamLink,
  ExportFormat,
  LinkedExamCandidate,
  QuestionBankSummary,
} from "./types";

interface BankSettingsModalProps {
  open: boolean;
  bank: QuestionBankSummary;
  linkedExamCandidates: readonly LinkedExamCandidate[];
  examLink: BankExamLink | null;
  plan: BankDailyStudyPlan;
  onSynced: () => void;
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
  examLink,
  plan,
  onSynced,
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
  const [source, setSource] = useState<"manual" | "linked">(examLink ? "linked" : "manual");
  const [picked, setPicked] = useState("");
  const [syncing, setSyncing] = useState(false);
  const [dailyLimit, setDailyLimit] = useState(String(plan.dailyNewLimit));
  const [planMode, setPlanMode] = useState<"auto" | "custom">(
    plan.dailyPlanMode === "custom" ? "custom" : "auto"
  );
  const [bufferDays, setBufferDays] = useState(
    String(plan.examFinishBufferDays || 1)
  );
  const selectedExam = linkedExamCandidates.find((item) => examKey(item.reference) === picked);
  const linked = selectedExam ?? (!picked ? examLink : null);
  const effectiveDate = source === "linked" ? linked?.startsAt.slice(0, 10) : targetExamDate;
  const { year, month, day } = getShanghaiParts(Date.now());
  const daysLeft = effectiveDate
    ? Math.round(
        (Date.parse(effectiveDate) - Date.UTC(year, month - 1, day)) / 86400000
      )
    : null;
  const hasFutureExam = daysLeft != null && daysLeft > 0;
  const parsedBuffer = Math.max(1, Math.min(30, Number(bufferDays) || 1));
  const parsedDailyLimit = Math.max(0, Math.min(500, Number(dailyLimit) || 0));
  const unlearnedBase = plan.unseen + plan.newCompleted;
  const autoStudyDays = hasFutureExam
    ? Math.max(1, daysLeft - (parsedBuffer - 1))
    : null;
  const autoRecommended =
    autoStudyDays != null && unlearnedBase > 0
      ? Math.ceil(unlearnedBase / autoStudyDays)
      : autoStudyDays != null
        ? 0
        : null;
  const suggested =
    daysLeft === 0
      ? 0
      : hasFutureExam && planMode === "auto"
        ? autoRecommended ?? 0
        : Math.min(parsedDailyLimit, unlearnedBase);
  const customFinishDays =
    parsedDailyLimit > 0 && plan.unseen > 0
      ? Math.ceil(plan.unseen / parsedDailyLimit)
      : null;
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
  const { noticeHost, setError, setModalNotice } = useBankModalNotice(open);

  useEffect(() => {
    if (!open) return;
    setName(bank.name);
    setCourseName(bank.courseName ?? "");
    setTargetExamDate(bank.targetExamDate ?? "");
    setShuffleDefault(bank.shuffleOptionsDefault);
    setSource(examLink ? "linked" : "manual");
    setPicked("");
    setDailyLimit(String(plan.dailyNewLimit));
    setPlanMode(plan.dailyPlanMode === "custom" ? "custom" : "auto");
    setBufferDays(String(plan.examFinishBufferDays || 1));
    setWrongStreak(String(bank.wrongAutoResolveStreak));
    setConfirmDelete(false);
    setConfirmReset(false);
    setError(null);
    setModalNotice(null);
    // 同步考试会刷新详情，此时要保留用户正在编辑的设置。
  }, [open, bank.id]);

  const handleSync = async () => {
    if (syncing) return;
    setSyncing(true);
    setError(null);
    try {
      const result = await syncBankExams(linked?.reference);
      if (!result.ok) {
        setError(result.message || "同步失败，请重试");
        return;
      }
      setModalNotice(result.message);
      onSynced();
    } finally {
      setSyncing(false);
    }
  };

  const handleSave = async () => {
    if (saving || syncing) return;
    if (source === "linked" && !linked) {
      setError("请选择教务考试，或改为手动设置");
      return;
    }
    if (!/^\d+$/.test(dailyLimit) || Number(dailyLimit) > 500) {
      setError("每日新题量请填写 0 到 500 的整数");
      return;
    }
    if (
      hasFutureExam &&
      planMode === "auto" &&
      (!/^\d+$/.test(bufferDays) || Number(bufferDays) < 1 || Number(bufferDays) > 30)
    ) {
      setError("考前预留天数请填写 1 到 30 的整数");
      return;
    }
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
        targetExamDate: source === "manual" ? targetExamDate.trim() : undefined,
        linkedExam: source === "linked" ? selectedExam?.reference : undefined,
        dailyNewLimit: Number(dailyLimit),
        dailyPlanMode: planMode,
        examFinishBufferDays: Math.max(1, Math.min(30, Number(bufferDays) || 1)),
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
        if (!saving && !exporting && !syncing) onClose();
      }}
      disableDismiss={saving || exporting || syncing}
      labelledBy="qb-settings-modal-title"
      panelTestId="qb-settings-modal"
      variant={viewport === "mobile" ? "sheet" : "dialog"}
    >
      <div className="shared-modal__head" ref={noticeHost}>
        <div className="shared-modal__head-text">
          <h2 id="qb-settings-modal-title" className="shared-modal__title">
            题库设置与分享
          </h2>
          <p className="shared-modal__subtitle">
            管理备考计划、刷题偏好和题库导出
          </p>
        </div>
        <button
          type="button"
          className="shared-modal__close"
          disabled={saving || exporting || syncing}
          onClick={onClose}
          aria-label="关闭设置弹窗"
        >
          <X size={18} strokeWidth={1.9} aria-hidden="true" />
        </button>
      </div>

      <div className="shared-modal__scroll">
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
            <BankExamField
              source={source} setSource={setSource}
              targetExamDate={targetExamDate} setTargetExamDate={setTargetExamDate}
              picked={picked} setPicked={setPicked}
              linkedExamCandidates={linkedExamCandidates} examLink={examLink}
              syncing={syncing} saving={saving} handleSync={handleSync}
              onPick={(exam) => {
                if (!courseName.trim()) setCourseName(exam.courseName);
                setError(null);
              }}
            />
            {source === "manual" && examLink && (
              <span className="qb-daily__hint">保存后解除教务联动。</span>
            )}
            {hasFutureExam && (
              <div className="qb-plan-mode-row">
                <span className="qb-field__label">每日新题排期</span>
                <div
                  role="group"
                  aria-label="每日新题排期方式"
                  className="qb-segmented"
                >
                  <button
                    type="button"
                    aria-pressed={planMode === "auto"}
                    className={`qb-segmented__btn${planMode === "auto" ? " is-active" : ""}`}
                    onClick={() => setPlanMode("auto")}
                    data-testid="qb-plan-mode-auto"
                  >
                    按考期自动
                  </button>
                  <button
                    type="button"
                    aria-pressed={planMode === "custom"}
                    className={`qb-segmented__btn${planMode === "custom" ? " is-active" : ""}`}
                    onClick={() => setPlanMode("custom")}
                    data-testid="qb-plan-mode-custom"
                  >
                    自定义每日量
                  </button>
                </div>
              </div>
            )}
            {hasFutureExam && planMode === "auto" ? (
              <label className="qb-limit-row">
                <span>考前预留冲刺天数</span>
                <input
                  type="number"
                  inputMode="numeric"
                  min={1}
                  max={30}
                  value={bufferDays}
                  className="qb-input tabular"
                  data-testid="qb-buffer-days-input"
                  onChange={(event) => setBufferDays(event.target.value)}
                />
              </label>
            ) : (
              <div className="qb-limit-row">
                <span>每日新题量</span>
                <div className="qb-inline-actions">
                  {hasFutureExam &&
                    autoRecommended != null &&
                    autoRecommended > 0 &&
                    parsedDailyLimit !== autoRecommended && (
                      <button
                        type="button"
                        className="qb-light-btn tabular"
                        onClick={() => setDailyLimit(String(autoRecommended))}
                        data-testid="qb-fill-recommended-limit"
                      >
                        填入推荐 {autoRecommended}
                      </button>
                    )}
                  <input
                    type="number"
                    inputMode="numeric"
                    min={0}
                    max={500}
                    value={dailyLimit}
                    aria-label="每日新题量"
                    className="qb-input tabular"
                    data-testid="qb-daily-limit-input"
                    onChange={(event) => setDailyLimit(event.target.value)}
                  />
                </div>
              </div>
            )}
            <div className="qb-daily__hint tabular" aria-live="polite">
              {hasFutureExam && planMode === "auto"
                ? `考前还有 ${daysLeft} 天，按提前 ${parsedBuffer} 天学完自动安排。`
                : hasFutureExam && planMode === "custom"
                  ? customFinishDays != null
                    ? customFinishDays <= daysLeft
                      ? `按每日 ${parsedDailyLimit} 题约 ${customFinishDays} 天学完未学题，考前可留 ${daysLeft - customFinishDays} 天复盘。`
                      : `按每日 ${parsedDailyLimit} 题需 ${customFinishDays} 天，距考仅 ${daysLeft} 天（建议至少 ${autoRecommended ?? parsedDailyLimit} 题/天）。`
                    : `距考 ${daysLeft} 天，按自定义每日 ${parsedDailyLimit} 题执行。`
                  : daysLeft === 0
                    ? "今天考试，默认只安排复习。"
                    : daysLeft != null
                      ? "考期已过，恢复日常计划。"
                      : ""}
              {`今日复习 ${plan.reviewDue} 题，还需新学 ${Math.max(0, suggested - plan.newCompleted)} 题。`}
            </div>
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
                  disabled={saving || syncing}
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
                  disabled={saving || syncing}
                  onClick={() => void handleResetProgress()}
                >
                  <span>确认清空全部作答与记忆曲线</span>
                </button>
              )}

              {!confirmDelete ? (
                <button
                  type="button"
                  className="qb-light-btn qb-light-btn--danger"
                  disabled={saving || syncing}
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
                  disabled={saving || syncing}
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
          disabled={saving || syncing}
          onClick={onClose}
        >
          取消
        </button>
        <button
          type="button"
          className="btn-primary"
          disabled={saving || syncing}
          onClick={() => void handleSave()}
          data-testid="qb-settings-save-btn"
        >
          {saving ? "保存中..." : "保存设置"}
        </button>
      </div>
    </ModalSheet>
  );
}
