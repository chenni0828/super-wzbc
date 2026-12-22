import { useEffect, useState } from "react";
import { useViewportMode } from "../../platform/viewport";
import { InlineSyncProgress } from "../../shared/InlineSyncProgress";
import { ModalSheet } from "../../shared/ModalSheet";
import { SelectField } from "../../shared/SelectField";
import { invalidateMemorySnapshot } from "../../shared/snapshotCache";
import { getScheduleSnapshot, resolveChange, retrySchedule, scheduleOverview } from "./api";
import { toIsoDate } from "./dateUtils";
import type { AcademicTermCode, ScheduleChange, ScheduleOverview, ScheduleRow, ScheduleSnapshot } from "./types";
import { SCHEDULE_SNAPSHOT_CACHE_KEY } from "./useScheduleEntryStatus";

function termLabel(year: string, term: AcademicTermCode) {
  return year + "–" + (Number(year) + 1) + " 学年 · 第" + ({ "3": 1, "12": 2, "16": 3 })[term] + "学期";
}

export function describeRow(row: ScheduleRow) {
  return [row.name, row.teacher, row.weeksText,
    ...("weekday" in row
      ? ["周" + "一二三四五六日"[row.weekday - 1], row.startSection + "–" + row.endSection + " 节",
        row.campus, row.location, row.teachingClass, row.courseCode, row.courseNature,
        row.courseMark, row.courseMarkLabel, row.note]
      : ["实践课", row.campus, row.category, row.description]),
    row.credits && row.credits + " 学分",
  ].filter(Boolean).join(" · ");
}

function Comparison({ change, busy, submit }: {
  change: ScheduleChange;
  busy: boolean;
  submit: (pair: [number, number] | null) => void;
}) {
  const [before, setBefore] = useState(0);
  const [after, setAfter] = useState(0);
  return <section className="schedule-diff">
    <strong>{termLabel(change.year, change.term)}</strong>
    {(["before", "after"] as const).map(side => (
      <fieldset key={side}>
        <legend>{side === "before" ? "原安排" : "教务新安排"}</legend>
        {change[side].map((row, i) => (
          <label key={i}>
            {change[side].length > 1 && <input type="radio" name={change.id + side}
              checked={i === (side === "before" ? before : after)}
              onChange={() => (side === "before" ? setBefore : setAfter)(i)} />}
            {describeRow(row)}
          </label>
        ))}
      </fieldset>
    ))}
    {change.before.length + change.after.length > 2 &&
      <small>请选择一对对应安排。原安排全部匹配后，其余新时段会自动添加。保留将忽略本组剩余差异。</small>}
    <div className="schedule-update-actions">
      <button disabled={busy} className="schedule-sheet__btn schedule-sheet__btn--cancel" onClick={() => submit(null)}>保留原安排</button>
      <button disabled={busy} className="schedule-sheet__btn schedule-sheet__btn--confirm" onClick={() => submit([before, after])}>确认更新</button>
    </div>
  </section>;
}

export function ScheduleUpdates({ summary, notice }: {
  summary: string;
  notice: (message: string, tone: "info" | "error") => void;
}) {
  const viewport = useViewportMode();
  const [data, setData] = useState<ScheduleOverview>({ terms: [], changes: [] });
  const [preview, setPreview] = useState<ScheduleSnapshot | null>(null);
  const [review, setReview] = useState(false);
  const [busy, setBusy] = useState(false);
  const [revision, refresh] = useState(0);
  useEffect(() => {
    let active = true;
    let timer: number;
    async function load() {
      const res = await scheduleOverview();
      if (!active) return;
      if (res.data) setData(res.data);
      else notice(res.message, "error");
      if (res.data?.progress?.running) timer = window.setTimeout(load, 1200);
    }
    void load();
    return () => { active = false; window.clearTimeout(timer); };
  }, [revision, notice]);
  useEffect(() => {
    const reload = () => refresh(n => n + 1);
    window.addEventListener("schedule-progress", reload);
    return () => window.removeEventListener("schedule-progress", reload);
  }, []);
  const progress = data.progress;
  const close = () => { setPreview(null); setReview(false); };
  async function decide(change: ScheduleChange, pair: [number, number] | null) {
    setBusy(true);
    const res = await resolveChange(change, pair);
    setBusy(false);
    notice(res.message, res.ok ? "info" : "error");
    if (res.data) invalidateMemorySnapshot(SCHEDULE_SNAPSHOT_CACHE_KEY);
    else refresh(n => n + 1);
  }
  async function retry() {
    setBusy(true);
    const res = await retrySchedule();
    setBusy(false);
    notice(res.message, res.ok ? "info" : "error");
    invalidateMemorySnapshot(SCHEDULE_SNAPSHOT_CACHE_KEY);
  }
  return <section className="schedule-editor__panel schedule-updates">
    <strong>{summary || "正在读取课表"}</strong>
    {progress && progress.total > 0 && <>
      {progress.running
        ? <InlineSyncProgress message={"查询学期 · 新增 " + progress.added + " 条"} counterLabel={progress.done + "/" + progress.total} />
        : <span>已查 {progress.done}/{progress.total} 个学期 · 新增 {progress.added} 条</span>}
      {progress.discovery && <span>未来学年范围待补查</span>}
      {progress.failures.length > 0 && <details>
        <summary>{progress.failures.length} 个学期查询失败</summary>
        {progress.failures.map(([y,t,error]) => <p key={y+t}>{termLabel(y,t)} · {error}</p>)}
      </details>}
      {!progress.running && (progress.discovery || progress.failures.length > 0 || progress.total > progress.done) &&
        <button disabled={busy} className="schedule-sheet__btn schedule-sheet__btn--cancel" onClick={retry}>重试失败和未完成学期</button>}
    </>}
    {data.terms.length > 0 && <SelectField ariaLabel="只读预览" value=""
      options={[{ value: "", label: "预览已缓存学期" }, ...data.terms.map(([y,t], i) => ({ value: String(i), label: termLabel(y,t) }))]}
      onChange={async value => {
        if (!value) return;
        const [academicYear,termCode] = data.terms[Number(value)];
        const res = await getScheduleSnapshot({ academicYear, termCode, view: "week", anchorDate: toIsoDate(new Date()) });
        if (res.data) setPreview(res.data);
        else notice(res.message, "error");
      }} />}
    {!!data.changes.length && <button className="schedule-sheet__btn schedule-sheet__btn--confirm" onClick={() => setReview(true)}>
      查看 {data.changes.length} 组待确认变更
    </button>}
    <ModalSheet open={review || !!preview} onClose={close} disableDismiss={busy}
      ariaLabel={review ? "课表变更" : "课表预览"} variant={viewport === "mobile" ? "sheet" : "dialog"}>
      <div className="schedule-review">
        {preview && <>
          <strong>{preview.semesterLabel} · 只读预览</strong>
          {preview.status === "failed" && <p>上次查询失败</p>}
          {preview.status === "kept" && <p>本次未查到部分课程，已保留上次记录</p>}
          {!preview.courses.length && !preview.unscheduledCourses.length && <p>暂无排课</p>}
          {[...preview.courses,...preview.unscheduledCourses].map((row,i) => <p key={i}>{describeRow(row)}</p>)}
        </>}
        {review && <>
          <strong>待确认 {data.changes.length} 组 · 本地编辑和隐藏设置继续生效</strong>
          {data.changes.map(change => <Comparison key={change.id} change={change} busy={busy}
            submit={pair => void decide(change,pair)} />)}
        </>}
        <button disabled={busy} className="schedule-sheet__btn schedule-sheet__btn--cancel" onClick={close}>
          {review && data.changes.length ? "稍后处理" : "关闭"}
        </button>
      </div>
    </ModalSheet>
  </section>;
}
