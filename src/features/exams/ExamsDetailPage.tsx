import { useEffect, useRef, useState } from "react";
import { useSnapshotRequests } from "../../shared/useSnapshotRequests";
import { ArrowLeft, RefreshCw } from "lucide-react";
import {
  formatShanghaiDateTimeRange,
  getShanghaiCurrentYear,
} from "../../shared/time";
import { useLiveClock } from "../../shared/useLiveClock";
import { listAccountStates } from "../account/api";
import type { AccountConnectionStatus } from "../account/types";
import { TERM_CODE_OPTIONS, type AcademicTermCode } from "../schedule/types";
import { listExams, refreshExams } from "./api";
import type { ExamsListResponse } from "./types";
import "./exams.css";

interface ExamsDetailPageProps {
  refreshKey?: number;
  onBack: () => void;
  onOpenAccountCenter: () => void;
}

function formatExamWindow(startsAt: string, endsAt: string): string {
  return formatShanghaiDateTimeRange(startsAt, endsAt);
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
  const [result, setResult] = useState<ExamsListResponse | null>(null);
  const { items = [], semesterLabel = null, lastSyncedAt = null } = result ?? {};
  const [feedback, setFeedback] = useState<string | null>(null);
  const [hasLoadError, setHasLoadError] = useState(false);
  // 首屏即读取中：避免读取完成前闪现「尚未同步」空态
  const [isLoading, setIsLoading] = useState(true);
  // 读取失败信息独立于提示条保存，关闭提示条后错误态仍可重试
  const [loadErrorMessage, setLoadErrorMessage] = useState<string | null>(null);
  const loadErrorRef = useRef<string | null>(null);
  const { mountedRef, busyMode, beginRead, runAction, reloadTick, reload } =
    useSnapshotRequests();
  const busy = busyMode !== null;

  const nowMs = useLiveClock({
    intervalMs: 60_000,
    enabled: items.length > 0,
  });
  const currentYear = getShanghaiCurrentYear(nowMs);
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
    const isCurrent = beginRead();
    if (!isCurrent) return;
    setIsLoading(true);
    void listExams({
      academicYear: academicYear || null,
      termCode: termCode || null,
    }).then((res) => {
      if (!isCurrent()) return;
      setIsLoading(false);
      if (!res.ok) {
        const message = res.message || "读取本地考试安排失败";
        loadErrorRef.current = message;
        setHasLoadError(true);
        setLoadErrorMessage(message);
        setFeedback(message);
        return;
      }
      if (loadErrorRef.current !== null) {
        loadErrorRef.current = null;
        setFeedback(null);
      }
      setHasLoadError(false);
      setLoadErrorMessage(null);
      setResult(res.data);
    });
  }, [academicYear, termCode, refreshKey, reloadTick, beginRead]);

  const handleRefresh = () =>
    runAction("refresh", async () => {
      const res = await refreshExams({
        academicYear: academicYear || null,
        termCode: termCode || null,
      });
      if (!mountedRef.current) return;
      if (res.ok) {
        setJwxtStatus("authenticated");
      } else if (res.code === "SESSION_EXPIRED") {
        setJwxtStatus("expired");
      } else if (res.code === "UNAUTHENTICATED") {
        setJwxtStatus("unauthenticated");
      }
      if (res.data) setResult(res.data);
      if (
        res.ok ||
        res.data != null ||
        res.code === "SESSION_EXPIRED" ||
        res.code === "UNAUTHENTICATED"
      ) {
        loadErrorRef.current = null;
        setHasLoadError(false);
        setLoadErrorMessage(null);
      }
      // 同步期间若读取被取代（失效的读取不会再回来），由同步结果收尾加载态
      setIsLoading(false);
      setFeedback(res.message);
    });

  const handleRetryLoad = () => {
    loadErrorRef.current = null;
    setFeedback(null);
    setIsLoading(true);
    reload();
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
        <div className="feedback-banner" role={hasLoadError ? "alert" : "status"}>
          <span>{feedback}</span>
          <div style={{ display: "inline-flex", alignItems: "center", gap: "8px" }}>
            {hasLoadError && (
              <button
                type="button"
                className="feedback-banner__close"
                disabled={busy || isLoading}
                onClick={handleRetryLoad}
              >
                重试
              </button>
            )}
            <button
              type="button"
              className="feedback-banner__close"
              onClick={() => setFeedback(null)}
            >
              关闭
            </button>
          </div>
        </div>
      )}

      <section className="exams-toolbar" aria-label="考试学期筛选">
        <label className="exams-toolbar__field">
          <span>学年</span>
          <select
            className="exams-toolbar__select tabular"
            value={academicYear}
            disabled={busy}
            onChange={(e) => {
              loadErrorRef.current = null;
              setResult(null);
              setFeedback(null);
              setHasLoadError(false);
              setLoadErrorMessage(null);
              setIsLoading(true);
              setAcademicYear(e.target.value);
            }}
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
            disabled={busy}
            onChange={(e) => {
              loadErrorRef.current = null;
              setResult(null);
              setFeedback(null);
              setHasLoadError(false);
              setLoadErrorMessage(null);
              setIsLoading(true);
              setTermCode(e.target.value as "" | AcademicTermCode);
            }}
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

      <section
        className="exams-panel"
        aria-label="考试日程列表"
        aria-busy={isLoading}
      >
        {items.length === 0 ? (
          <div className="exams-empty">
            {isLoading ? (
              <>
                <p className="exams-empty__title">正在读取考试安排</p>
                <p className="exams-empty__desc">
                  正在读取本地考试数据，请稍候
                </p>
              </>
            ) : hasLoadError ? (
              <>
                <p className="exams-empty__title">考试安排读取失败</p>
                <p className="exams-empty__desc">
                  {loadErrorMessage ?? "读取本地考试安排失败"}
                </p>
                <button
                  type="button"
                  className="btn-primary"
                  disabled={busy || isLoading}
                  onClick={handleRetryLoad}
                >
                  重试
                </button>
              </>
            ) : jwxtStatus === "expired" ? (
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
