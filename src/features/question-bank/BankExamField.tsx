import { SelectField } from "../../shared/SelectField";
import { formatShanghaiDateTimeRange } from "../../shared/time";
import { invalidateMemorySnapshot } from "../../shared/snapshotCache";
import { refreshExams } from "../exams/api";
import { EXAMS_LIST_CACHE_KEY } from "../exams/useExamsEntryStatus";
import type { BankExamLink, ExamReference, LinkedExamCandidate } from "./types";

export function examKey(ref: ExamReference) {
  return JSON.stringify([ref.academicYear, ref.termCode, ref.examTypeId, ref.examId]);
}

export async function syncBankExams(ref?: ExamReference) {
  const term = ref?.termCode;
  const result = await refreshExams(ref && (term === "3" || term === "12" || term === "16")
    ? { academicYear: ref.academicYear, termCode: term, examTypeId: ref.examTypeId }
    : undefined);
  if (result.ok) invalidateMemorySnapshot(EXAMS_LIST_CACHE_KEY);
  return result;
}

export function BankExamField({
  source, setSource, targetExamDate, setTargetExamDate, picked, setPicked,
  linkedExamCandidates, examLink, syncing, saving, handleSync, onPick, importing,
}: {
  source: "manual" | "linked";
  setSource: (value: "manual" | "linked") => void;
  targetExamDate: string;
  setTargetExamDate: (date: string) => void;
  picked: string;
  setPicked: (key: string) => void;
  linkedExamCandidates: readonly LinkedExamCandidate[];
  examLink?: BankExamLink | null;
  syncing: boolean;
  saving: boolean;
  handleSync: () => void;
  onPick?: (exam: LinkedExamCandidate) => void;
  importing?: boolean;
}) {
  const selectedExam = linkedExamCandidates.find(item => examKey(item.reference) === picked);
  const linked = selectedExam ?? (!picked ? examLink : null);
  return <>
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
            disabled={saving || syncing || !linkedExamCandidates.length}
            value={picked || (examLink ? examKey(examLink.reference) : "")}
            placeholder={examLink?.courseName ?? (linkedExamCandidates.length ? "选择一场考试" : "暂无可关联考试")}
            options={linkedExamCandidates.map((item) => ({
              value: examKey(item.reference),
              label: `${item.startsAt.slice(0, 16).replace("T", " ")} · ${item.courseName} · ${item.examName}`,
            }))}
            onChange={(key) => {
              setPicked(key);
              const exam = linkedExamCandidates.find((item) => examKey(item.reference) === key);
              if (exam) onPick?.(exam);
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
        <input id={importing ? "qb-new-exam-date" : "qb-set-exam-date"}
          data-testid={importing ? "qb-import-exam-date" : undefined} type="date" aria-label="目标考试日"
          className="qb-input tabular" value={targetExamDate}
          onChange={(e) => setTargetExamDate(e.target.value)} />
        {targetExamDate && (
          <button type="button" className="qb-light-btn" onClick={() => setTargetExamDate("")}>清除</button>
        )}
      </div>
    )}
  </>;
}
