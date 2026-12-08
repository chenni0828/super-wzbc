import { useEffect, useState } from "react";
import { ArrowLeft, RefreshCw } from "lucide-react";
import { listAccountStates } from "../account/api";
import type { AccountConnectionStatus } from "../account/types";
import { TERM_CODE_OPTIONS, type AcademicTermCode } from "../schedule/types";
import { listExams, refreshExams } from "./api";
import type { ExamItem } from "./types";
import "./exams.css";

interface ExamsDetailPageProps {
  refreshKey?: number;
  onBack: () => void;
  onOpenAccountCenter: () => void;
}

function formatExamWindow(startsAt: string, endsAt: string): string {
  const start = new Date(startsAt);
  const end = new Date(endsAt);
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) {
    return `${startsAt} - ${endsAt}`;
  }
  const datePart = `${start.getFullYear()}-${String(start.getMonth() + 1).padStart(2, "0")}-${String(start.getDate()).padStart(2, "0")}`;
  const startTime = `${String(start.getHours()).padStart(2, "0")}:${String(start.getMinutes()).padStart(2, "0")}`;
  const endTime = `${String(end.getHours()).padStart(2, "0")}:${String(end.getMinutes()).padStart(2, "0")}`;
  return `${datePart}  ${startTime}-${endTime}`;
}

function formatExamStatusBadge(startsAt: string, endsAt: string, nowMs: number): {
  label: string;
  ended: boolean;
} {
  const startMs = Date.parse(startsAt);
  const endMs = Date.parse(endsAt);
  if (Number.isNaN(startMs) || Number.isNaN(endMs)) {
    return { label: "待核对", ended: false };
  }
  if (nowMs >= endMs) {
    return { label: "已结束", ended: true };
  }
  if (nowMs >= startMs) {
    return { label: "进行中", ended: false };
  }
  const diffMin = Math.max(1, Math.floor((startMs - nowMs) / 60_000));
  const days = Math.floor(diffMin / 1440);
  const hours = Math.floor((diffMin % 1440) / 60);
  if (days > 0) {
    return { label: `${days} 天 ${hours} 小时后开考`, ended: false };
  }
  const mins = diffMin % 60;
  return {
    label: hours > 0 ? `${hours} 小时 ${mins} 分钟后开考` : `${mins} 分钟后开考`,
    ended: false,
  };
}

export function ExamsDetailPage({
  refreshKey = 0,
  onBack,
  onOpenAccountCenter,
}: ExamsDetailPageProps) {
  const [academicYear, setAcademicYear] = useState("");
  const [termCode, setTermCode] = useState<"" | AcademicTermCode>("");
  const [jwxtStatus, setJwxtStatus] =
    useState<AccountConnectionStatus>("unauthenticated");
  const [semesterLabel, setSemesterLabel] = useState<string | null>(null);
  const [items, setItems] = useState<ExamItem[]>([]);
  const [lastSyncedAt, setLastSyncedAt] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const nowMs = Date.now();
  const currentYear = new Date().getFullYear();
  const yearOptions = [currentYear + 1, currentYear, currentYear - 1, currentYear - 2];

  useEffect(() => {
    let active = true;
    void listAccountStates().then((res) => {
      if (!active || !res.data) return;
      const portal = res.data.find((acc) => acc.providerId === "portal");
      const jwxt = portal?.subSessions.find((s) => s.serviceId === "jwxt");
      if (jwxt) {
        setJwxtStatus(jwxt.status);
      } else if (portal) {
        setJwxtStatus(portal.status);
      }
    });
    return () => {
      active = false;
    };
  }, [refreshKey]);

  useEffect(() => {
    let active = true;
    void listExams({
      academicYear: academicYear || null,
      termCode: termCode || null,
    }).then((res) => {
      if (!active) return;
      setItems(res.data?.items ?? []);
      setSemesterLabel(res.data?.semesterLabel ?? null);
      setLastSyncedAt(res.data?.lastSyncedAt ?? null);
    });
    return () => {
      active = false;
    };
  }, [academicYear, termCode, refreshKey]);

  const handleRefresh = async () => {
    setBusy(true);
    const res = await refreshExams({
      academicYear: academicYear || null,
      termCode: termCode || null,
    });
    setBusy(false);
    if (res.ok) {
      setJwxtStatus("authenticated");
    } else if (res.code === "SESSION_EXPIRED") {
      setJwxtStatus("expired");
    } else if (res.code === "UNAUTHENTICATED") {
      setJwxtStatus("unauthenticated");
    }
    if (res.data) {
      setItems(res.data.items);
      setSemesterLabel(res.data.semesterLabel);
      setLastSyncedAt(res.data.lastSyncedAt);
    }
    setFeedback(res.message);
  };

  const hasSynced = lastSyncedAt !== null;

  return (
    <div className="exams-detail">
      <div className="subpage-topbar">
        <button type="button" className="subpage-topbar__back" onClick={onBack}>
          <ArrowLeft size={18} strokeWidth={1.9} aria-hidden="true" />
          <span>返回功能</span>
        </button>

        <button
          type="button"
          className="btn-secondary"
          onClick={handleRefresh}
          disabled={busy}
        >
          <RefreshCw size={15} strokeWidth={1.8} aria-hidden="true" />
          <span>{busy ? "同步中" : "同步考试安排"}</span>
        </button>
      </div>

      <header className="page-header">
        <div>
          <h1 className="page-header__title">考试安排</h1>
          <p className="page-header__subtitle tabular">
            {semesterLabel
              ? `${semesterLabel}${lastSyncedAt ? `  上次同步 ${lastSyncedAt}` : ""}`
              : "查询教务系统期末集中考试与分散考试日期、考场与考试方式"}
          </p>
        </div>
      </header>

      {feedback && (
        <div className="feedback-banner" role="status">
          <span>{feedback}</span>
          <button
            type="button"
            className="feedback-banner__close"
            onClick={() => setFeedback(null)}
          >
            关闭
          </button>
        </div>
      )}

      <section className="exams-toolbar" aria-label="考试学期筛选">
        <label className="exams-toolbar__field">
          <span>学年</span>
          <select
            className="exams-toolbar__select tabular"
            value={academicYear}
            onChange={(e) => setAcademicYear(e.target.value)}
          >
            <option value="">默认当前学年</option>
            {yearOptions.map((y) => (
              <option key={y} value={String(y)}>
                {y}-{y + 1} 学年
              </option>
            ))}
          </select>
        </label>

        <label className="exams-toolbar__field">
          <span>学期</span>
          <select
            className="exams-toolbar__select"
            value={termCode}
            onChange={(e) => setTermCode(e.target.value as "" | AcademicTermCode)}
          >
            <option value="">默认当前学期</option>
            {TERM_CODE_OPTIONS.map((term) => (
              <option key={term.code} value={term.code}>
                {term.label}
              </option>
            ))}
          </select>
        </label>
      </section>

      <section className="exams-panel" aria-label="考试日程列表">
        {items.length === 0 ? (
          <div className="exams-empty">
            {jwxtStatus === "expired" ? (
              <>
                <p className="exams-empty__title">教务会话已失效</p>
                <p className="exams-empty__desc">
                  当前教务登录凭证已过期，请前往个人中心重新授权智慧门户。
                </p>
                <button
                  type="button"
                  className="btn-primary"
                  onClick={onOpenAccountCenter}
                >
                  前往个人中心授权
                </button>
              </>
            ) : hasSynced ? (
              <>
                <p className="exams-empty__title">当前学期暂无已公布的考试安排</p>
                <p className="exams-empty__desc">
                  已完成教务考试查询，当前所选学年学期尚未公布考场信息，可切换学期或稍后重新同步。
                </p>
                <button
                  type="button"
                  className="btn-secondary"
                  disabled={busy}
                  onClick={handleRefresh}
                >
                  重新同步
                </button>
              </>
            ) : jwxtStatus === "authenticated" ? (
              <>
                <p className="exams-empty__title">已连接教务会话，尚未同步考试</p>
                <p className="exams-empty__desc">
                  智慧门户教务会话有效，点击下方按钮立即拉取本学期考试安排。
                </p>
                <button
                  type="button"
                  className="btn-primary"
                  disabled={busy}
                  onClick={handleRefresh}
                >
                  立即同步考试安排
                </button>
              </>
            ) : (
              <>
                <p className="exams-empty__title">暂无考试安排数据</p>
                <p className="exams-empty__desc">
                  考试安排独立于课表与学习通任务。请在个人中心授权登录智慧门户后点击上方同步。
                </p>
                <button
                  type="button"
                  className="btn-primary"
                  onClick={onOpenAccountCenter}
                >
                  前往个人中心授权
                </button>
              </>
            )}
          </div>
        ) : (
          <ul className="exams-list">
            {items.map((exam) => {
              const badge = formatExamStatusBadge(exam.startsAt, exam.endsAt, nowMs);
              const venue = [exam.campus, exam.location].filter(Boolean).join(" ");
              return (
                <li
                  key={exam.id}
                  className={`exams-card ${badge.ended ? "is-ended" : ""}`}
                >
                  <div className="exams-card__top">
                    <div className="exams-card__title-group">
                      <h2 className="exams-card__course">{exam.courseName}</h2>
                      <span className="exams-card__batch">{exam.examName}</span>
                    </div>
                    <span
                      className={`exams-card__status tabular ${badge.ended ? "is-ended" : ""}`}
                    >
                      {badge.label}
                    </span>
                  </div>

                  <div className="exams-card__time tabular">
                    {formatExamWindow(exam.startsAt, exam.endsAt)}
                  </div>

                  <dl className="exams-card__meta">
                    <div>
                      <dt>考场地点</dt>
                      <dd>{venue || "--"}</dd>
                    </div>
                    <div>
                      <dt>考试方式</dt>
                      <dd>{exam.examMethod ?? "--"}</dd>
                    </div>
                    <div>
                      <dt>课程号</dt>
                      <dd className="tabular">{exam.courseCode ?? "--"}</dd>
                    </div>
                    <div>
                      <dt>重修标记</dt>
                      <dd>{exam.retakeFlag ?? "--"}</dd>
                    </div>
                  </dl>

                  {exam.note && <p className="exams-card__note">{exam.note}</p>}
                </li>
              );
            })}
          </ul>
        )}
      </section>
    </div>
  );
}
