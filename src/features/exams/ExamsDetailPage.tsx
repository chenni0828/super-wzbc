import { useEffect, useMemo, useRef, useState } from "react";
import {
  AlertCircle,
  ChevronLeft,
  ClipboardCheck,
  Filter,
  KeyRound,
  RefreshCw,
  X,
} from "lucide-react";
import { useViewportMode } from "../../platform/viewport";
import { EmptyStateCard } from "../../shared/EmptyStateCard";
import {
  FloatingNotice,
  type FloatingNoticeTone,
} from "../../shared/FloatingNotice";
import { ModalSheet } from "../../shared/ModalSheet";
import { SelectField } from "../../shared/SelectField";
import { snapshotGeneration, writeMemorySnapshot } from "../../shared/snapshotCache";
import {
  formatShanghaiDateTimeRange,
  getShanghaiCurrentYear,
} from "../../shared/time";
import { useLiveClock } from "../../shared/useLiveClock";
import { useSnapshotRequests } from "../../shared/useSnapshotRequests";
import { listAccountStates } from "../account/api";
import type { AccountConnectionStatus } from "../account/types";
import { TERM_CODE_OPTIONS, type AcademicTermCode } from "../schedule/types";
import { listExams, refreshExams } from "./api";
import type { ExamItem, ExamsListResponse } from "./types";
import { EXAMS_LIST_CACHE_KEY } from "./useExamsEntryStatus";
import "./exams.css";

interface ExamsDetailPageProps {
  refreshKey?: number;
  showBackButton?: boolean;
  backLabel?: string;
  onBack: () => void;
  onOpenAccountCenter: () => void;
}

const WEEKDAY_CN = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"] as const;

function toShanghaiDate(ms: number): Date {
  return new Date(ms + 8 * 60 * 60 * 1000);
}

function getShanghaiDayKey(ms: number): string {
  return toShanghaiDate(ms).toISOString().slice(0, 10);
}

function extractExamDateParts(
  startsAt: string | null,
  endsAt: string | null
): {
  monthKey: string;
  monthLabel: string;
  monthDay: string;
  weekday: string;
  timeRange: string;
} {
  const startMs = startsAt ? Date.parse(startsAt) : Number.NaN;
  const endMs = endsAt ? Date.parse(endsAt) : Number.NaN;
  if (Number.isNaN(startMs)) {
    return {
      monthKey: "pending",
      monthLabel: "待公布",
      monthDay: "--",
      weekday: "待公布",
      timeRange: "考试时间待公布",
    };
  }
  const s = toShanghaiDate(startMs);
  const pad = (n: number) => String(n).padStart(2, "0");
  const year = s.getUTCFullYear();
  const month = s.getUTCMonth() + 1;
  const day = s.getUTCDate();
  const startClock = `${pad(s.getUTCHours())}:${pad(s.getUTCMinutes())}`;

  let timeRange = startClock;
  if (!Number.isNaN(endMs)) {
    const e = toShanghaiDate(endMs);
    const endClock = `${pad(e.getUTCHours())}:${pad(e.getUTCMinutes())}`;
    timeRange = `${startClock}-${endClock}`;
  }

  return {
    monthKey: `${year}-${pad(month)}`,
    monthLabel: `${month} 月`,
    monthDay: `${pad(month)}-${pad(day)}`,
    weekday: WEEKDAY_CN[s.getUTCDay()] ?? "",
    timeRange,
  };
}

function formatExamStatusBadge(
  startsAt: string | null,
  endsAt: string | null,
  nowMs: number
): {
  label: string;
  ended: boolean;
  notice: boolean;
} {
  const startMs = startsAt ? Date.parse(startsAt) : Number.NaN;
  const endMs = endsAt ? Date.parse(endsAt) : Number.NaN;
  if (Number.isNaN(startMs) || Number.isNaN(endMs)) {
    return { label: "待公布", ended: false, notice: false };
  }
  if (nowMs >= endMs) {
    return { label: "已结束", ended: true, notice: false };
  }
  if (nowMs >= startMs) {
    return { label: "进行中", ended: false, notice: true };
  }
  const isTodayExam = getShanghaiDayKey(startMs) === getShanghaiDayKey(nowMs);
  const diffMin = Math.max(1, Math.floor((startMs - nowMs) / 60_000));
  const days = Math.floor(diffMin / 1440);
  const hours = Math.floor((diffMin % 1440) / 60);
  if (days > 7) {
    return { label: `${days} 天`, ended: false, notice: false };
  }
  if (days >= 1) {
    return {
      label: hours > 0 ? `${days} 天 ${hours} 小时` : `${days} 天`,
      ended: false,
      notice: isTodayExam,
    };
  }
  const mins = diffMin % 60;
  const label =
    hours > 0
      ? mins > 0
        ? `${hours} 小时 ${mins} 分`
        : `${hours} 小时`
      : `${mins} 分`;
  return {
    label,
    ended: false,
    notice: isTodayExam,
  };
}

interface ExamMonthGroup {
  key: string;
  monthLabel: string;
  items: ExamItem[];
}

export function ExamsDetailPage({
  refreshKey = 0,
  showBackButton = true,
  backLabel = "功能",
  onBack,
  onOpenAccountCenter,
}: ExamsDetailPageProps) {
  const viewport = useViewportMode();
  const [academicYear, setAcademicYear] = useState("");
  const [termCode, setTermCode] = useState<"" | AcademicTermCode>("");
  const [filterOpen, setFilterOpen] = useState(false);
  const [draftYear, setDraftYear] = useState("");
  const [draftTerm, setDraftTerm] = useState<"" | AcademicTermCode>("");
  const [selectedExam, setSelectedExam] = useState<ExamItem | null>(null);

  const [jwxtStatus, setJwxtStatus] =
    useState<AccountConnectionStatus>("unauthenticated");
  const [result, setResult] = useState<ExamsListResponse | null>(null);
  const { items = [], semesterLabel = null, lastSyncedAt = null } = result ?? {};
  const [feedback, setFeedback] = useState<string | null>(null);
  const [feedbackTone, setFeedbackTone] = useState<FloatingNoticeTone>("info");
  const [hasLoadError, setHasLoadError] = useState(false);
  const [isLoading, setIsLoading] = useState(true);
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
  const yearOptions = [
    currentYear + 1,
    currentYear,
    currentYear - 1,
    currentYear - 2,
  ];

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
    const generation = snapshotGeneration(EXAMS_LIST_CACHE_KEY);
    setIsLoading(true);
    void listExams({
      academicYear: academicYear || null,
      termCode: termCode || null,
    }).then((res) => {
      if (!isCurrent() || snapshotGeneration(EXAMS_LIST_CACHE_KEY) !== generation) return;
      setIsLoading(false);
      if (!res.ok) {
        const message = res.message || "读取本地考试安排失败";
        loadErrorRef.current = message;
        setHasLoadError(true);
        setLoadErrorMessage(message);
        setFeedbackTone("error");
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
      if (!academicYear && !termCode && res.data) {
        writeMemorySnapshot(EXAMS_LIST_CACHE_KEY, res.data, refreshKey);
      }
    });
  }, [academicYear, termCode, refreshKey, reloadTick, beginRead]);

  const handleRefresh = () =>
    runAction("refresh", async () => {
      const generation = snapshotGeneration(EXAMS_LIST_CACHE_KEY);
      const res = await refreshExams({
        academicYear: academicYear || null,
        termCode: termCode || null,
      });
      if (!mountedRef.current || generation !== snapshotGeneration(EXAMS_LIST_CACHE_KEY)) return;
      if (res.ok) {
        setJwxtStatus("authenticated");
      } else if (res.code === "SESSION_EXPIRED") {
        setJwxtStatus("expired");
      } else if (res.code === "UNAUTHENTICATED") {
        setJwxtStatus("unauthenticated");
      }
      if (res.data) {
        setResult(res.data);
        if (!academicYear && !termCode) {
          writeMemorySnapshot(EXAMS_LIST_CACHE_KEY, res.data, refreshKey);
        }
      }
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
      setIsLoading(false);
      setFeedbackTone(res.ok ? "info" : "error");
      setFeedback(res.message);
    });

  const handleRetryLoad = () => {
    loadErrorRef.current = null;
    setFeedback(null);
    setIsLoading(true);
    reload();
  };

  const openFilterSheet = () => {
    setDraftYear(academicYear);
    setDraftTerm(termCode);
    setFilterOpen(true);
  };

  const applyFilter = (nextYear: string, nextTerm: "" | AcademicTermCode) => {
    setFilterOpen(false);
    if (nextYear === academicYear && nextTerm === termCode) return;
    loadErrorRef.current = null;
    setResult(null);
    setFeedback(null);
    setHasLoadError(false);
    setLoadErrorMessage(null);
    setIsLoading(true);
    setAcademicYear(nextYear);
    setTermCode(nextTerm);
  };

  const monthGroups = useMemo<ExamMonthGroup[]>(() => {
    const sorted = [...items].sort((a, b) => {
      const aMs = a.startsAt ? Date.parse(a.startsAt) : Number.NaN;
      const bMs = b.startsAt ? Date.parse(b.startsAt) : Number.NaN;
      if (Number.isNaN(aMs) && Number.isNaN(bMs)) return 0;
      if (Number.isNaN(aMs)) return 1;
      if (Number.isNaN(bMs)) return -1;
      return aMs - bMs;
    });

    const groups = new Map<string, ExamMonthGroup>();
    for (const exam of sorted) {
      const parts = extractExamDateParts(exam.startsAt, exam.endsAt);
      let group = groups.get(parts.monthKey);
      if (!group) {
        group = {
          key: parts.monthKey,
          monthLabel: parts.monthLabel,
          items: [],
        };
        groups.set(parts.monthKey, group);
      }
      group.items.push(exam);
    }
    return Array.from(groups.values());
  }, [items]);

  const hasCustomFilter = Boolean(academicYear || termCode);
  const hasSynced = lastSyncedAt !== null;
  const subtitleText = semesterLabel
    ? `${semesterLabel} · 共 ${items.length} 场`
    : items.length > 0
      ? `共 ${items.length} 场考试`
      : "教务期末与分散考试安排";

  const sheetVariant = viewport === "mobile" ? "sheet" : "dialog";

  return (
    <div className="exams-detail">
      <header className="subpage-topbar">
        {showBackButton ? (
          <button
            type="button"
            className="subpage-topbar__back"
            onClick={onBack}
            data-testid="subpage-back-btn"
          >
            <ChevronLeft size={18} strokeWidth={2} aria-hidden="true" />
            <span>{backLabel}</span>
          </button>
        ) : (
          <span className="subpage-topbar__spacer" aria-hidden="true" />
        )}

        <h1 className="subpage-topbar__title">考试安排</h1>

        <div className="subpage-topbar__right exams-topbar-right">
          <button
            type="button"
            className={`exams-icon-btn${hasCustomFilter ? " is-filtered" : ""}`}
            onClick={openFilterSheet}
            disabled={busy}
            aria-label="筛选学年学期"
            data-testid="exams-filter-btn"
          >
            <Filter size={15} strokeWidth={1.9} aria-hidden="true" />
          </button>
          <button
            type="button"
            className="exams-icon-btn"
            onClick={handleRefresh}
            disabled={busy}
            aria-label={busy ? "正在同步考试安排" : "同步考试安排"}
            data-testid="exams-sync-btn"
          >
            <RefreshCw
              size={15}
              strokeWidth={1.9}
              className={busy ? "exams-spin" : undefined}
              aria-hidden="true"
            />
          </button>
        </div>
      </header>

      <p className="subpage-subtitle tabular" data-testid="exams-subtitle">
        {subtitleText}
      </p>

      <FloatingNotice
        message={feedback}
        tone={hasLoadError || feedbackTone === "error" ? "error" : "info"}
        actions={
          hasLoadError
            ? [
                {
                  label: "重试",
                  disabled: busy || isLoading,
                  onClick: handleRetryLoad,
                },
              ]
            : undefined
        }
        onClose={() => setFeedback(null)}
      />

      {items.length === 0 ? (
        isLoading ? (
          <EmptyStateCard
            busy
            ariaLabel="考试日程列表"
            icon={<ClipboardCheck size={17} strokeWidth={1.8} />}
            title="正在读取考试安排"
            description="正在读取本地考试数据，请稍候"
          />
        ) : hasLoadError ? (
          <EmptyStateCard
            tone="error"
            role="alert"
            ariaLabel="考试日程列表"
            icon={<AlertCircle size={17} strokeWidth={1.9} />}
            title="考试安排读取失败"
            description={loadErrorMessage ?? "读取本地考试安排失败"}
            actions={[
              {
                label: "重试",
                disabled: busy || isLoading,
                onClick: handleRetryLoad,
                showChevron: false,
              },
            ]}
          />
        ) : jwxtStatus === "expired" ? (
          <EmptyStateCard
            tone="error"
            ariaLabel="考试日程列表"
            icon={<KeyRound size={17} strokeWidth={1.8} />}
            title="教务会话已失效"
            description="当前教务登录凭证已过期，请前往个人中心重新授权智慧门户。"
            actions={[
              {
                label: "前往个人中心授权",
                onClick: onOpenAccountCenter,
              },
            ]}
          />
        ) : hasSynced ? (
          <EmptyStateCard
            ariaLabel="考试日程列表"
            icon={<ClipboardCheck size={17} strokeWidth={1.8} />}
            title="当前学期暂无已公布的考试安排"
            description="已完成教务考试查询，当前所选学年学期尚未公布考场信息。"
            actions={[
              {
                label: "重新同步",
                disabled: busy,
                onClick: handleRefresh,
                showChevron: false,
              },
            ]}
          />
        ) : jwxtStatus === "authenticated" ? (
          <EmptyStateCard
            ariaLabel="考试日程列表"
            icon={<ClipboardCheck size={17} strokeWidth={1.8} />}
            title="已连接教务会话，尚未同步考试"
            description="点击同步立即拉取本学期考试安排。"
            actions={[
              {
                label: "同步考试",
                disabled: busy,
                onClick: handleRefresh,
                showChevron: false,
              },
            ]}
          />
        ) : (
          <EmptyStateCard
            ariaLabel="考试日程列表"
            icon={<KeyRound size={17} strokeWidth={1.8} />}
            title="暂无考试安排数据"
            description="在个人中心授权登录智慧门户后同步考试安排。"
            actions={[
              {
                label: "前往个人中心授权",
                onClick: onOpenAccountCenter,
              },
            ]}
          />
        )
      ) : (
        <div
          className="exams-groups"
          aria-label="考试日程列表"
          aria-busy={isLoading}
        >
          {monthGroups.map((group) => (
            <section key={group.key} className="exams-group">
              <h2 className="exams-group__head tabular">
                {group.monthLabel} · {group.items.length} 场
              </h2>
              <ul className="exams-list">
                {group.items.map((exam) => {
                  const parts = extractExamDateParts(exam.startsAt, exam.endsAt);
                  const badge = formatExamStatusBadge(
                    exam.startsAt,
                    exam.endsAt,
                    nowMs
                  );
                  const place = exam.location || exam.campus || "";
                  const subLine = place
                    ? `${parts.timeRange} · ${place}`
                    : parts.timeRange;

                  return (
                    <li
                      key={exam.id}
                      className={`exams-row-wrap${badge.ended ? " is-ended" : ""}`}
                    >
                      <button
                        type="button"
                        className="exams-row"
                        onClick={() => setSelectedExam(exam)}
                        data-testid={`exam-row-${exam.id}`}
                      >
                        <div className="exams-row__date tabular">
                          <span className="exams-row__md">{parts.monthDay}</span>
                          <span className="exams-row__week">{parts.weekday}</span>
                        </div>

                        <div className="exams-row__main">
                          <span className="exams-row__course">
                            {exam.courseName}
                          </span>
                          <span className="exams-row__meta tabular">
                            {subLine}
                          </span>
                        </div>

                        <span
                          className={`exams-card__status tabular${badge.notice ? " exams-card__status--notice" : ""}${badge.ended ? " is-ended" : ""}`}
                        >
                          {badge.label}
                        </span>
                      </button>
                    </li>
                  );
                })}
              </ul>
            </section>
          ))}
        </div>
      )}

      <p className="exams-footnote tabular">
        来源：教务系统考试安排
        {lastSyncedAt ? ` · 同步于 ${lastSyncedAt}` : ""}
      </p>

      {/* 学期筛选底部抽屉 / 居中弹窗 */}
      <ModalSheet
        open={filterOpen}
        onClose={() => setFilterOpen(false)}
        labelledBy="exams-filter-modal-title"
        panelTestId="exams-filter-modal"
        variant={sheetVariant}
      >
        <div className="shared-modal__head">
          <div className="shared-modal__head-text">
            <h2 id="exams-filter-modal-title" className="shared-modal__title">
              筛选学年学期
            </h2>
          </div>
          <button
            type="button"
            className="shared-modal__close"
            onClick={() => setFilterOpen(false)}
            aria-label="关闭"
          >
            <X size={18} strokeWidth={2} aria-hidden="true" />
          </button>
        </div>

        <div className="exams-filter-sheet__fields">
          <label className="exams-toolbar__field">
            <span>学年</span>
            <SelectField
              className="tabular"
              ariaLabel="学年"
              value={draftYear}
              options={[
                { value: "", label: "默认当前学年" },
                ...yearOptions.map((y) => ({
                  value: String(y),
                  label: `${y}-${y + 1} 学年`,
                })),
              ]}
              onChange={setDraftYear}
              testId="exams-filter-year"
            />
          </label>

          <label className="exams-toolbar__field">
            <span>学期</span>
            <SelectField
              ariaLabel="学期"
              value={draftTerm}
              options={[
                { value: "", label: "默认当前学期" },
                ...TERM_CODE_OPTIONS.map((term) => ({
                  value: term.code,
                  label: term.label,
                })),
              ]}
              onChange={(nextVal) =>
                setDraftTerm(nextVal as "" | AcademicTermCode)
              }
              testId="exams-filter-term"
            />
          </label>
        </div>

        <div className="exams-filter-sheet__actions">
          <button
            type="button"
            className="btn-secondary"
            onClick={() => applyFilter("", "")}
          >
            重置
          </button>
          <button
            type="button"
            className="btn-primary"
            onClick={() => applyFilter(draftYear, draftTerm)}
            data-testid="exams-filter-apply"
          >
            完成
          </button>
        </div>
      </ModalSheet>

      {/* L3 考试详情抽屉 */}
      <ModalSheet
        open={Boolean(selectedExam)}
        onClose={() => setSelectedExam(null)}
        labelledBy="exam-detail-sheet-title"
        panelTestId="exam-detail-sheet"
        variant={sheetVariant}
      >
        {selectedExam && (
          <>
            <div className="shared-modal__head">
              <div className="shared-modal__head-text">
                <h2 id="exam-detail-sheet-title" className="shared-modal__title">
                  {selectedExam.courseName}
                </h2>
                <p className="shared-modal__subtitle">{selectedExam.examName}</p>
              </div>
              <button
                type="button"
                className="shared-modal__close"
                onClick={() => setSelectedExam(null)}
                aria-label="关闭"
              >
                <X size={18} strokeWidth={2} aria-hidden="true" />
              </button>
            </div>

            <div className="shared-modal__scroll">
              <dl className="exam-detail-list">
                <div className="exam-detail-list__row">
                  <dt>考试时间</dt>
                  <dd className="tabular">
                    {selectedExam.startsAt && selectedExam.endsAt
                      ? formatShanghaiDateTimeRange(
                          selectedExam.startsAt,
                          selectedExam.endsAt
                        )
                      : "考试时间待公布"}
                  </dd>
                </div>
                <div className="exam-detail-list__row">
                  <dt>考场全称</dt>
                  <dd>
                    {[selectedExam.campus, selectedExam.location]
                      .filter(Boolean)
                      .join(" ") || "--"}
                  </dd>
                </div>
                <div className="exam-detail-list__row">
                  <dt>考试方式</dt>
                  <dd>{selectedExam.examMethod ?? "--"}</dd>
                </div>
                <div className="exam-detail-list__row">
                  <dt>课程号</dt>
                  <dd className="tabular">{selectedExam.courseCode ?? "--"}</dd>
                </div>
                <div className="exam-detail-list__row">
                  <dt>重修标记</dt>
                  <dd>{selectedExam.retakeFlag ?? "--"}</dd>
                </div>
                {selectedExam.note && (
                  <div className="exam-detail-list__row">
                    <dt>备注</dt>
                    <dd className="tabular">{selectedExam.note}</dd>
                  </div>
                )}
              </dl>
            </div>
          </>
        )}
      </ModalSheet>
    </div>
  );
}
