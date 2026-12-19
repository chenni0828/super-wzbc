import { useEffect, useState } from "react";
import { ChartNoAxesCombined, ChevronRight, Copy, RotateCcw, Share2, Trash2, X } from "lucide-react";
import { useViewportMode } from "../../platform/viewport";
import { useBankModalNotice } from "./useBankNotice";
import { ModalSheet } from "../../shared/ModalSheet";
import { SelectField, type SelectFieldOption } from "../../shared/SelectField";
import { formatShanghaiDateTimeRange, getShanghaiParts } from "../../shared/time";
import { invalidateMemorySnapshot } from "../../shared/snapshotCache";
import { refreshExams } from "../exams/api";
import { EXAMS_LIST_CACHE_KEY } from "../exams/useExamsEntryStatus";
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
  ExamReference,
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
  onOpenLearningAnalysis?: () => void;
  onClose: () => void;
  onUpdated: (message: string) => void;
  onDeleted: (message: string) => void;
}

function examKey(ref: ExamReference) {
  return JSON.stringify([ref.academicYear, ref.termCode, ref.examTypeId, ref.examId]);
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
  onOpenLearningAnalysis,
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
  const selectedExam = linkedExamCandidates.find((item) => examKey(item.reference) === picked);
  const linked = selectedExam ?? (!picked ? examLink : null);
  const effectiveDate = source === "linked" ? linked?.startsAt.slice(0, 10) : targetExamDate;
  const { year, month, day } = getShanghaiParts(Date.now());
  const daysLeft = effectiveDate
    ? (Date.parse(effectiveDate) - Date.UTC(year, month - 1, day)) / 86400000
    : null;
  const suggested = daysLeft != null && daysLeft >= 0
    ? daysLeft === 0 ? 0 : Math.ceil((plan.unseen + plan.newCompleted) / daysLeft)
    : Math.min(Number(dailyLimit) || 0, plan.unseen + plan.newCompleted);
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
    const ref = linked?.reference;
    const term = ref?.termCode;
    try {
      const result = await refreshExams(ref && (term === "3" || term === "12" || term === "16")
        ? { academicYear: ref.academicYear, termCode: term, examTypeId: ref.examTypeId }
        : undefined);
      if (!result.ok) {
        setError(result.message || "同步失败，请重试");
        return;
      }
      invalidateMemorySnapshot(EXAMS_LIST_CACHE_KEY);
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
          {onOpenLearningAnalysis && (
            <button type="button" className="qb-analysis-link" disabled={saving || syncing || exporting}
              onClick={onOpenLearningAnalysis} data-testid="qb-analysis-link">
              <ChartNoAxesCombined size={18} aria-hidden="true" />
              <span>学习与个性化</span>
              <ChevronRight size={16} aria-hidden="true" />
            </button>
          )}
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
              <span className="qb-field__label">目标考试日</span>
              <div role="group" aria-label="考试日期来源" className="qb-segmented">
                {(["manual", "linked"] as const).map((kind) => (
                  <button key={kind} type="button" aria-pressed={source === kind}
                    className={`qb-segmented__btn${source === kind ? " is-active" : ""}`}
                    onClick={() => setSource(kind)}>
                    {kind === "manual" ? "手动" : "教务联动"}
                  </button>
                ))}
              </div>
            </div>
            {source === "linked" ? (
              <>
                <div className="qb-exam-picker">
                  <SelectField
                    ariaLabel="关联教务考试"
                    testId="qb-linked-exam"
                    disabled={syncing || !linkedExamCandidates.length}
                    value={picked || (examLink ? examKey(examLink.reference) : "")}
                    placeholder={examLink?.courseName ?? (linkedExamCandidates.length ? "选择一场考试" : "暂无可关联考试")}
                    options={linkedExamCandidates.map((item) => ({
                      value: examKey(item.reference),
                      label: `${item.startsAt.slice(5, 16).replace("T", " ")} · ${item.courseName} · ${item.examName}`,
                    }))}
                    onChange={(key) => {
                      setPicked(key);
                      const exam = linkedExamCandidates.find((item) => examKey(item.reference) === key);
                      if (exam && !courseName.trim()) setCourseName(exam.courseName);
                      setError(null);
                    }}
                  />
                  <button type="button" className="qb-light-btn" disabled={syncing || saving}
                    onClick={() => void handleSync()}>{syncing ? "同步中" : "同步考试"}</button>
                </div>
                <div className="qb-daily__hint tabular">
                  {picked && !selectedExam ? "所选场次已变更，请重新选择。" : linked ? (
                    <>
                      <div>{linked.courseName} · {linked.examName}</div>
                      <div>{formatShanghaiDateTimeRange(linked.startsAt, linked.endsAt)}</div>
                      {examLink?.needsReview && !picked
                        ? "请核对场次，当前沿用上次确认的日期。"
                        : "教务同步后自动跟随改期。"}
                    </>
                  ) : "同步教务考试后选择场次，保存后将跟随改期。"}
                </div>
              </>
            ) : (
              <div className="qb-exam-picker">
                <input id="qb-set-exam-date" type="date" aria-label="目标考试日"
                  className="qb-input tabular" value={targetExamDate}
                  onChange={(e) => setTargetExamDate(e.target.value)} />
                {targetExamDate && (
                  <button type="button" className="qb-light-btn" onClick={() => setTargetExamDate("")}>清除</button>
                )}
              </div>
            )}
            {source === "manual" && examLink && <span className="qb-daily__hint">保存后解除教务联动。</span>}
            {(daysLeft === null || daysLeft < 0 || !/^\d+$/.test(dailyLimit) || Number(dailyLimit) > 500) && (
              <label className="qb-limit-row">
                <span>每日新题量</span>
                <input type="number" inputMode="numeric" min={0} max={500} value={dailyLimit}
                  className="qb-input tabular" onChange={(event) => setDailyLimit(event.target.value)} />
              </label>
            )}
            <div className="qb-daily__hint tabular" aria-live="polite">
              {daysLeft != null && daysLeft > 0
                ? `考前还有 ${daysLeft} 天，按考前一天学完安排。`
                : daysLeft === 0 ? "今天考试，只安排复习。" : daysLeft != null ? "考期已过，恢复日常计划。" : ""}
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
