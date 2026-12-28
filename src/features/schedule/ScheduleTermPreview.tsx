import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
} from "react";
import {
  AlertCircle,
  CalendarDays,
  CalendarOff,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  CloudOff,
  KeyRound,
  LayoutGrid,
  List,
  RefreshCw,
} from "lucide-react";
import { isTauriRuntime } from "../../platform/tauriBridge";
import type { ViewportMode } from "../../platform/viewport";
import { EmptyStateCard } from "../../shared/EmptyStateCard";
import type { FloatingNoticeTone } from "../../shared/FloatingNotice";
import { SelectField } from "../../shared/SelectField";
import { invalidateMemorySnapshot } from "../../shared/snapshotCache";
import { getScheduleSnapshot, scheduleOverview, syncSchedule } from "./api";
import { buildCourseColorMap, resolveCourseColorIndex } from "./courseColor";
import { CourseDetailSheet } from "./CourseDetailSheet";
import {
  WEEKDAY_FULL_LABELS,
  filterCoursesByWeek,
  isCourseActiveInWeek,
  toIsoDate,
  type DecoratedCourse,
} from "./dateUtils";
import {
  ScheduleWeekGrid,
  buildStaticWeekColumns,
  type WeekGridRowItem,
} from "./ScheduleWeekGrid";
import {
  buildPreviewTermCandidates,
  classifyTermRelation,
  computeScheduleTermStats,
  formatPreviewTermOptionLabel,
  formatTermDisplayLabel,
  formatTermRelationBadge,
  formatTermShortLabel,
  inferCurrentTermByDate,
  isSameTerm,
  toTermKeyString,
  type AcademicTermKey,
  type PreviewTermCandidate,
} from "./termUtils";
import type {
  PeriodTimeSlot,
  ScheduleOverview,
  ScheduleSnapshot,
  WeekStartDay,
} from "./types";
import { SCHEDULE_OVERVIEW_CACHE_KEY } from "./useScheduleEntryStatus";
import "./ScheduleTermPreview.css";

const DEFAULT_SECTIONS = 12;
const DEFAULT_TOTAL_WEEKS = 18;
const DESKTOP_MIN_ROW_HEIGHT = 36;
const DESKTOP_MAX_ROW_HEIGHT = 58;
const EMPTY_DETAIL_ITEMS: DecoratedCourse[] = [];

export interface PreviewToolbarSyncState {
  syncing: boolean;
  canSync: boolean;
  triggerSync: () => Promise<void>;
}

interface ScheduleTermPreviewProps {
  viewport: ViewportMode;
  refreshKey?: number;
  /** 外部指定优先预览的学期（例如从课程清单跳转过来） */
  requestedTerm?: AcademicTermKey | null;
  onNotice: (message: string, tone: FloatingNoticeTone) => void;
  onOpenAccountCenter: () => void;
  onToolbarSyncStateChange?: (state: PreviewToolbarSyncState) => void;
}

export function ScheduleTermPreview({
  viewport,
  refreshKey = 0,
  requestedTerm = null,
  onNotice,
  onOpenAccountCenter,
  onToolbarSyncStateChange,
}: ScheduleTermPreviewProps) {
  const isTauri = isTauriRuntime();
  const [overview, setOverview] = useState<ScheduleOverview | null>(null);
  const [overviewLoaded, setOverviewLoaded] = useState(false);
  const [overviewTick, setOverviewTick] = useState(0);

  const [selectedTerm, setSelectedTerm] = useState<AcademicTermKey | null>(
    requestedTerm
  );
  const [snapshot, setSnapshot] = useState<ScheduleSnapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [syncing, setSyncing] = useState(false);
  const [needsAuth, setNeedsAuth] = useState(false);
  const [snapshotTick, setSnapshotTick] = useState(0);

  /** null 表示「全部周次」总览；正整数表示按单周筛选 */
  const [selectedWeek, setSelectedWeek] = useState<number | null>(null);
  const [previewMode, setPreviewMode] = useState<"grid" | "list">("grid");
  const [weekPickerOpen, setWeekPickerOpen] = useState(false);
  const [showNonCurrentWeek, setShowNonCurrentWeek] = useState(false);
  const [detailItems, setDetailItems] = useState<DecoratedCourse[] | null>(null);
  const [unscheduledOpen, setUnscheduledOpen] = useState(false);

  const viewportRef = useRef<HTMLDivElement | null>(null);
  const [scrollHints, setScrollHints] = useState({ up: false, down: false });
  const [desktopRowMetrics, setDesktopRowMetrics] = useState<{
    rowHeight: number;
  } | null>(null);

  const mountedRef = useRef(true);
  const snapshotReqSeqRef = useRef(0);
  const onNoticeRef = useRef(onNotice);
  onNoticeRef.current = onNotice;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // 同步外部传入的目标学期
  useEffect(() => {
    if (!requestedTerm) return;
    setSelectedTerm((prev) =>
      prev && isSameTerm(prev, requestedTerm) ? prev : requestedTerm
    );
    setSelectedWeek(null);
    setWeekPickerOpen(false);
    setNeedsAuth(false);
  }, [requestedTerm]);

  // 读取多学期总览并监听后台批量同步进展
  useEffect(() => {
    let active = true;
    void scheduleOverview().then((res) => {
      if (!active) return;
      if (res.ok && res.data) {
        setOverview(res.data);
      } else {
        setOverview({ terms: [], termSummaries: [], changes: [] });
      }
      setOverviewLoaded(true);
    });
    return () => {
      active = false;
    };
  }, [refreshKey, overviewTick]);

  useEffect(() => {
    const handleProgress = () => setOverviewTick((n) => n + 1);
    window.addEventListener("schedule-progress", handleProgress);
    return () => window.removeEventListener("schedule-progress", handleProgress);
  }, []);

  const baseCandidates = useMemo(
    () => buildPreviewTermCandidates(overview),
    [overview]
  );

  // 确保外部请求的学期或当前选中学期始终在下拉候选中
  const candidates = useMemo<PreviewTermCandidate[]>(() => {
    if (!selectedTerm) return baseCandidates;
    const key = toTermKeyString(selectedTerm);
    if (baseCandidates.some((item) => item.key === key)) {
      return baseCandidates;
    }
    const activeTerm = overview?.activeTerm
      ? {
          academicYear: overview.activeTerm[0],
          termCode: overview.activeTerm[1],
        }
      : inferCurrentTermByDate();
    const extra: PreviewTermCandidate = {
      key,
      academicYear: selectedTerm.academicYear,
      termCode: selectedTerm.termCode,
      semesterLabel: formatTermDisplayLabel(
        selectedTerm.academicYear,
        selectedTerm.termCode
      ),
      shortLabel: formatTermShortLabel(
        selectedTerm.academicYear,
        selectedTerm.termCode
      ),
      relation: classifyTermRelation(selectedTerm, activeTerm),
      state: null,
      courseCount: 0,
      unscheduledCount: 0,
      lastSyncedAt: null,
      isCached: false,
    };
    return [extra, ...baseCandidates];
  }, [baseCandidates, selectedTerm, overview]);

  // 首次总览加载完成后自动默认定位到「下学期」（candidates[0]）
  useEffect(() => {
    if (!overviewLoaded) return;
    if (selectedTerm !== null) return;
    if (candidates.length > 0) {
      setSelectedTerm({
        academicYear: candidates[0].academicYear,
        termCode: candidates[0].termCode,
      });
    }
  }, [overviewLoaded, selectedTerm, candidates]);

  const activeCandidate = useMemo(() => {
    if (!selectedTerm) return candidates[0] ?? null;
    const key = toTermKeyString(selectedTerm);
    return candidates.find((item) => item.key === key) ?? null;
  }, [candidates, selectedTerm]);

  const selectedTermYear = selectedTerm?.academicYear ?? null;
  const selectedTermCode = selectedTerm?.termCode ?? null;

  // 拉取当前预览学期的课表快照
  useEffect(() => {
    if (!selectedTermYear || !selectedTermCode) return;
    const reqId = ++snapshotReqSeqRef.current;
    setLoading(true);
    setLoadError(null);

    void getScheduleSnapshot({
      academicYear: selectedTermYear,
      termCode: selectedTermCode,
      view: "week",
      anchorDate: toIsoDate(new Date()),
    }).then((res) => {
      if (!mountedRef.current || reqId !== snapshotReqSeqRef.current) return;
      setLoading(false);
      if (!res.ok) {
        setLoadError(res.message || "读取预览学期课表失败");
        setSnapshot(null);
        return;
      }
      setLoadError(null);
      setSnapshot(res.data);
      setNeedsAuth(res.data?.status === "expired");
    });
  }, [selectedTermYear, selectedTermCode, refreshKey, snapshotTick]);

  // 仅有实践课时自动展开实践课列表
  useEffect(() => {
    if (!snapshot) return;
    if (snapshot.courses.length === 0 && snapshot.unscheduledCourses.length > 0) {
      setUnscheduledOpen(true);
    } else {
      setUnscheduledOpen(false);
    }
  }, [snapshot]);

  // ESC 关闭周次快选面板
  useEffect(() => {
    if (!weekPickerOpen) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setWeekPickerOpen(false);
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [weekPickerOpen]);

  const handleSelectTermKey = useCallback(
    (value: string) => {
      const target = candidates.find((item) => item.key === value);
      if (!target) return;
      setSelectedTerm({
        academicYear: target.academicYear,
        termCode: target.termCode,
      });
      setSelectedWeek(null);
      setWeekPickerOpen(false);
      setNeedsAuth(false);
    },
    [candidates]
  );

  const handleRefreshSelectedTerm = useCallback(async () => {
    if (!isTauri || !selectedTermYear || !selectedTermCode || syncing) return;
    setSyncing(true);
    try {
      const res = await syncSchedule({
        academicYear: selectedTermYear,
        termCode: selectedTermCode,
      });
      if (!mountedRef.current) return;
      invalidateMemorySnapshot(SCHEDULE_OVERVIEW_CACHE_KEY);
      if (res.code === "UNAUTHENTICATED" || res.code === "SESSION_EXPIRED") {
        setNeedsAuth(true);
      } else {
        setNeedsAuth(false);
      }
      if (res.data) {
        setSnapshot(res.data);
        setLoadError(null);
      }
      setOverviewTick((n) => n + 1);
      setSnapshotTick((n) => n + 1);
      onNoticeRef.current(res.message, res.ok ? "info" : "error");
    } finally {
      if (mountedRef.current) {
        setSyncing(false);
      }
    }
  }, [isTauri, selectedTermYear, selectedTermCode, syncing]);

  useEffect(() => {
    onToolbarSyncStateChange?.({
      syncing,
      canSync: isTauri && Boolean(selectedTermYear && selectedTermCode),
      triggerSync: handleRefreshSelectedTerm,
    });
  }, [
    onToolbarSyncStateChange,
    syncing,
    isTauri,
    selectedTermYear,
    selectedTermCode,
    handleRefreshSelectedTerm,
  ]);

  const courses = snapshot?.courses ?? [];
  const unscheduledCourses = snapshot?.unscheduledCourses ?? [];

  const stats = useMemo(
    () =>
      computeScheduleTermStats(
        courses,
        unscheduledCourses,
        snapshot?.totalWeeks ?? DEFAULT_TOTAL_WEEKS
      ),
    [courses, unscheduledCourses, snapshot?.totalWeeks]
  );

  const totalPickerWeeks = Math.max(
    1,
    snapshot?.totalWeeks ?? DEFAULT_TOTAL_WEEKS,
    stats.maxCourseWeek
  );

  // 若切换后所选周次超过总周数则安全钳位
  useEffect(() => {
    if (selectedWeek !== null && selectedWeek > totalPickerWeeks) {
      setSelectedWeek(totalPickerWeeks);
    }
  }, [selectedWeek, totalPickerWeeks]);

  const visibleDecoratedCourses = useMemo<DecoratedCourse[]>(() => {
    if (selectedWeek === null) {
      return courses.map((course) => ({ course, isCurrentWeek: true }));
    }
    if (showNonCurrentWeek) {
      return courses.map((course) => ({
        course,
        isCurrentWeek: isCourseActiveInWeek(course, selectedWeek),
      }));
    }
    return filterCoursesByWeek(courses, selectedWeek).map((course) => ({
      course,
      isCurrentWeek: true,
    }));
  }, [courses, selectedWeek, showNonCurrentWeek]);

  const activeWeekCourses = useMemo(
    () =>
      selectedWeek === null
        ? courses
        : filterCoursesByWeek(courses, selectedWeek),
    [courses, selectedWeek]
  );

  const activeWeekSectionsCount = useMemo(
    () =>
      activeWeekCourses.reduce(
        (sum, course) =>
          sum + Math.max(1, course.endSection - course.startSection + 1),
        0
      ),
    [activeWeekCourses]
  );

  const weekStartDay: WeekStartDay = snapshot?.weekStartDay ?? 1;
  const hasWeekendCourse = useMemo(
    () => visibleDecoratedCourses.some((entry) => entry.course.weekday >= 6),
    [visibleDecoratedCourses]
  );
  // 预览视图遵循移动端无周末课自动收起 5 列规则；一旦有周末课则强制展开 7 列避免漏课
  const effectiveShowWeekend =
    hasWeekendCourse || ((snapshot?.showWeekend ?? true) && viewport !== "mobile");

  const weekColumns = useMemo(
    () => buildStaticWeekColumns(weekStartDay, effectiveShowWeekend),
    [weekStartDay, effectiveShowWeekend]
  );

  const dataMaxSection = useMemo(
    () => courses.reduce((max, item) => Math.max(max, item.endSection), 0),
    [courses]
  );
  const maxSections = Math.max(
    snapshot?.maxSections ?? DEFAULT_SECTIONS,
    dataMaxSection
  );

  const sections = useMemo(
    () => Array.from({ length: maxSections }, (_, index) => index + 1),
    [maxSections]
  );

  const weekRowsData = useMemo(() => {
    const rows: WeekGridRowItem[] = [];
    const map = new Map<number, number>();
    let currentRow = 1;
    for (const section of sections) {
      rows.push({ kind: "section", section, gridRow: currentRow });
      map.set(section, currentRow);
      currentRow += 1;
    }
    const template = rows.map(() => "var(--section-row-height)").join(" ");
    return { weekRows: rows, sectionRowMap: map, gridTemplateRows: template };
  }, [sections]);

  const periodTimeMap = useMemo(() => {
    const map = new Map<number, PeriodTimeSlot>();
    for (const slot of snapshot?.periodTimes ?? []) {
      map.set(slot.section, slot);
    }
    return map;
  }, [snapshot?.periodTimes]);

  const courseColorMap = useMemo(() => buildCourseColorMap(courses), [courses]);

  const omitCampusPrefix = useMemo(() => {
    const campuses = new Set<string>();
    for (const c of courses) {
      const trimmed = c.campus?.trim();
      if (trimmed) campuses.add(trimmed);
    }
    return campuses.size <= 1;
  }, [courses]);

  const syncScrollHints = useCallback(() => {
    const el = viewportRef.current;
    if (!el) return;
    const canUp = el.scrollTop > 4;
    const canDown = el.scrollTop + el.clientHeight < el.scrollHeight - 4;
    setScrollHints((prev) =>
      prev.up === canUp && prev.down === canDown
        ? prev
        : { up: canUp, down: canDown }
    );
  }, []);

  const syncDesktopRowMetrics = useCallback(() => {
    if (viewport !== "desktop") {
      setDesktopRowMetrics(null);
      return;
    }
    if (weekPickerOpen) return;
    const el = viewportRef.current;
    if (!el) return;
    const viewportHeight = el.clientHeight;
    if (viewportHeight <= 0 || sections.length === 0) return;

    const headerEl = el.querySelector<HTMLElement>(".week-grid__header");
    const headerHeight = headerEl?.offsetHeight || 42;
    const available = viewportHeight - headerHeight - 8;
    const rowHeight = Math.max(
      DESKTOP_MIN_ROW_HEIGHT,
      Math.min(DESKTOP_MAX_ROW_HEIGHT, Math.floor(available / sections.length))
    );
    setDesktopRowMetrics((prev) =>
      prev && prev.rowHeight === rowHeight ? prev : { rowHeight }
    );
  }, [viewport, weekPickerOpen, sections.length]);

  useLayoutEffect(() => {
    syncDesktopRowMetrics();
    syncScrollHints();
  }, [syncDesktopRowMetrics, syncScrollHints, loading, courses.length]);

  useEffect(() => {
    const el = viewportRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      syncDesktopRowMetrics();
      syncScrollHints();
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [syncDesktopRowMetrics, syncScrollHints]);

  const handleOpenDetail = useCallback((items: DecoratedCourse[]) => {
    setDetailItems(items);
  }, []);

  const handleCloseDetail = useCallback(() => {
    setDetailItems(null);
  }, []);

  const handleStepWeek = (delta: -1 | 1) => {
    setSelectedWeek((prev) => {
      if (prev === null) return delta > 0 ? 1 : totalPickerWeeks;
      return Math.max(1, Math.min(totalPickerWeeks, prev + delta));
    });
  };

  // L1 统计摘要（≤3 个数据点，严格遵守 design.md §2.5）
  const summaryMetrics = useMemo(() => {
    if (selectedWeek !== null) {
      const weekUnique = new Set(
        activeWeekCourses.map(
          (c) => c.courseCode?.trim() || c.name.trim().toLowerCase()
        )
      ).size;
      return [
        `第 ${selectedWeek} 周`,
        `${weekUnique} 门课`,
        `${activeWeekSectionsCount} 节`,
      ];
    }
    const items: string[] = [];
    if (stats.uniqueCourseCount > 0) {
      items.push(`${stats.uniqueCourseCount} 门课`);
    }
    if (stats.totalCreditsLabel) {
      items.push(`${stats.totalCreditsLabel} 学分`);
    }
    if (stats.unscheduledCount > 0) {
      items.push(`${stats.unscheduledCount} 门实践课`);
    }
    return items;
  }, [selectedWeek, activeWeekCourses, activeWeekSectionsCount, stats]);

  const statusBadge = useMemo(() => {
    if (syncing) return { text: "查询中", tone: "muted" as const };
    const st = snapshot?.status ?? activeCandidate?.state ?? null;
    if (needsAuth || st === "expired") {
      return { text: "需重新授权", tone: "critical" as const };
    }
    if (st === "unavailable") {
      return { text: "教务暂未开放", tone: "muted" as const };
    }
    if (st === "failed") {
      return { text: "查询失败", tone: "critical" as const };
    }
    if (st === "cloud_replica") {
      return { text: "云端副本", tone: "muted" as const };
    }
    if (st === "kept") {
      return { text: "已保留原课表", tone: "muted" as const };
    }
    if (snapshot?.lastSyncedAt || activeCandidate?.isCached) {
      const relationText = activeCandidate
        ? formatTermRelationBadge(activeCandidate.relation)
        : null;
      return {
        text: relationText ? `${relationText} · 只读` : "只读预览",
        tone: "muted" as const,
      };
    }
    return { text: isTauri ? "待查询" : "云端暂无", tone: "muted" as const };
  }, [syncing, snapshot, activeCandidate, needsAuth, isTauri]);

  const termOptions = useMemo(
    () =>
      candidates.map((item) => ({
        value: item.key,
        label: formatPreviewTermOptionLabel(item),
      })),
    [candidates]
  );

  // 周视图径向柔雾无框空态（完全符合 design.md §2.7）
  const renderEmptyMist = () => {
    if (selectedWeek !== null && courses.length > 0) {
      return (
        <div
          className="schedule-empty-mist"
          data-testid="schedule-preview-empty-week"
        >
          <div className="schedule-empty-mist__content">
            <span className="schedule-empty-mist__icon" aria-hidden="true">
              <CalendarDays size={18} strokeWidth={1.8} />
            </span>
            <p className="schedule-empty-mist__title">
              第 {selectedWeek} 周暂无排课
            </p>
            <p className="schedule-empty-mist__desc">
              可切换其他有课周次，或切回全部周次总览整学期排课
            </p>
            <div className="schedule-empty-mist__actions">
              <button
                type="button"
                className="empty-state__btn empty-state__btn--primary has-chevron"
                onClick={() => setSelectedWeek(null)}
                data-testid="schedule-preview-back-all-weeks"
              >
                <span>全部周次</span>
                <ChevronRight
                  size={14}
                  strokeWidth={2}
                  className="empty-state__btn-chevron"
                  aria-hidden="true"
                />
              </button>
            </div>
          </div>
        </div>
      );
    }

    if (courses.length === 0 && unscheduledCourses.length > 0) {
      return (
        <div
          className="schedule-empty-mist"
          data-testid="schedule-preview-only-unscheduled"
        >
          <div className="schedule-empty-mist__content">
            <span className="schedule-empty-mist__icon" aria-hidden="true">
              <CalendarDays size={18} strokeWidth={1.8} />
            </span>
            <p className="schedule-empty-mist__title">该学期仅有实践课程</p>
            <p className="schedule-empty-mist__desc">
              无固定星期节次，下方已展示全部 {unscheduledCourses.length} 门实践课
            </p>
          </div>
        </div>
      );
    }

    const status = snapshot?.status ?? activeCandidate?.state ?? null;

    if (needsAuth || status === "expired") {
      return (
        <div
          className="schedule-empty-mist"
          data-testid="schedule-preview-empty-auth"
        >
          <div className="schedule-empty-mist__content">
            <span className="schedule-empty-mist__icon" aria-hidden="true">
              <KeyRound size={18} strokeWidth={1.8} />
            </span>
            <p className="schedule-empty-mist__title">
              {status === "expired" ? "教务会话已过期" : "尚未授权智慧门户"}
            </p>
            <p className="schedule-empty-mist__desc">
              授权登录后即可查询并预览下学期排课，不影响本学期课表
            </p>
            <div className="schedule-empty-mist__actions">
              <button
                type="button"
                className="empty-state__btn empty-state__btn--primary has-chevron"
                onClick={onOpenAccountCenter}
                data-testid="schedule-preview-auth-btn"
              >
                <span>去授权</span>
                <ChevronRight
                  size={14}
                  strokeWidth={2}
                  className="empty-state__btn-chevron"
                  aria-hidden="true"
                />
              </button>
            </div>
          </div>
        </div>
      );
    }

    if (status === "unavailable") {
      return (
        <div
          className="schedule-empty-mist"
          data-testid="schedule-preview-empty-unavailable"
        >
          <div className="schedule-empty-mist__content">
            <span className="schedule-empty-mist__icon" aria-hidden="true">
              <CalendarOff size={18} strokeWidth={1.8} />
            </span>
            <p className="schedule-empty-mist__title">教务暂未开放该学期查询</p>
            <p className="schedule-empty-mist__desc">
              学校教务系统目前尚未开放此学年学期课表，开放后可点击重新检查
            </p>
            {isTauri && (
              <div className="schedule-empty-mist__actions">
                <button
                  type="button"
                  className="empty-state__btn empty-state__btn--primary has-chevron"
                  disabled={syncing}
                  onClick={() => void handleRefreshSelectedTerm()}
                  data-testid="schedule-preview-sync-btn"
                >
                  <span>{syncing ? "检查中" : "重新检查"}</span>
                  <ChevronRight
                    size={14}
                    strokeWidth={2}
                    className="empty-state__btn-chevron"
                    aria-hidden="true"
                  />
                </button>
              </div>
            )}
          </div>
        </div>
      );
    }

    if (!isTauri) {
      return (
        <div
          className="schedule-empty-mist"
          data-testid="schedule-preview-empty-web"
        >
          <div className="schedule-empty-mist__content">
            <span className="schedule-empty-mist__icon" aria-hidden="true">
              <CloudOff size={18} strokeWidth={1.8} />
            </span>
            <p className="schedule-empty-mist__title">云端暂无该学期课表副本</p>
            <p className="schedule-empty-mist__desc">
              网页版仅展示云端已同步只读副本，请在桌面或手机端同步后备份
            </p>
          </div>
        </div>
      );
    }

    if (status === "failed") {
      return (
        <div
          className="schedule-empty-mist"
          data-testid="schedule-preview-empty-failed"
        >
          <div className="schedule-empty-mist__content">
            <span className="schedule-empty-mist__icon" aria-hidden="true">
              <AlertCircle size={18} strokeWidth={1.8} />
            </span>
            <p className="schedule-empty-mist__title">上次查询该学期失败</p>
            <p className="schedule-empty-mist__desc">
              可能是教务接口临时波动，可重试单学期拉取
            </p>
            <div className="schedule-empty-mist__actions">
              <button
                type="button"
                className="empty-state__btn empty-state__btn--primary has-chevron"
                disabled={syncing}
                onClick={() => void handleRefreshSelectedTerm()}
                data-testid="schedule-preview-sync-btn"
              >
                <span>{syncing ? "查询中" : "重新查询"}</span>
                <ChevronRight
                  size={14}
                  strokeWidth={2}
                  className="empty-state__btn-chevron"
                  aria-hidden="true"
                />
              </button>
            </div>
          </div>
        </div>
      );
    }

    const alreadySyncedEmpty =
      status === "empty" ||
      Boolean(snapshot?.lastSyncedAt || activeCandidate?.isCached);

    return (
      <div
        className="schedule-empty-mist"
        data-testid={
          alreadySyncedEmpty
            ? "schedule-preview-empty-synced"
            : "schedule-preview-empty-pending"
        }
      >
        <div className="schedule-empty-mist__content">
          <span className="schedule-empty-mist__icon" aria-hidden="true">
            <CalendarDays size={18} strokeWidth={1.8} />
          </span>
          <p className="schedule-empty-mist__title">
            {alreadySyncedEmpty ? "该学期暂无固定排课" : "尚未查询该学期课表"}
          </p>
          <p className="schedule-empty-mist__desc">
            {alreadySyncedEmpty
              ? "教务系统暂未返回该学期的固定排课记录，可稍后刷新查看"
              : "立即向教务系统查询该学期排课，不会改动当前本学期课表"}
          </p>
          <div className="schedule-empty-mist__actions">
            <button
              type="button"
              className="empty-state__btn empty-state__btn--primary has-chevron"
              disabled={syncing}
              onClick={() => void handleRefreshSelectedTerm()}
              data-testid="schedule-preview-sync-btn"
            >
              <RefreshCw size={13} strokeWidth={2} aria-hidden="true" />
              <span>
                {syncing
                  ? "查询中"
                  : alreadySyncedEmpty
                    ? "刷新检查"
                    : "查询课表"}
              </span>
            </button>
          </div>
        </div>
      </div>
    );
  };

  const showLoadFailure = loadError !== null && courses.length === 0;
  const weekTriggerLabel =
    selectedWeek === null ? "全部周次" : `第 ${selectedWeek} 周`;

  const sortedListCourses = useMemo(
    () =>
      [...visibleDecoratedCourses].sort((a, b) => {
        if (a.course.weekday !== b.course.weekday) {
          return a.course.weekday - b.course.weekday;
        }
        if (a.course.startSection !== b.course.startSection) {
          return a.course.startSection - b.course.startSection;
        }
        if (a.isCurrentWeek !== b.isCurrentWeek) {
          return a.isCurrentWeek ? -1 : 1;
        }
        return a.course.name.localeCompare(b.course.name, "zh-CN");
      }),
    [visibleDecoratedCourses]
  );

  const renderListViewContent = () => {
    if (loading && courses.length === 0 && unscheduledCourses.length === 0) {
      return (
        <div className="schedule-preview__list-empty">
          <EmptyStateCard
            busy
            tone="inset"
            icon={<CalendarDays size={17} strokeWidth={1.8} />}
            title="正在读取学期课表"
            description="正在加载该学期的完整排课明细，请稍候"
          />
        </div>
      );
    }

    const hasListRows =
      sortedListCourses.length > 0 || unscheduledCourses.length > 0;
    if (!hasListRows) {
      return (
        <div className="schedule-preview__list-empty">
          {selectedWeek !== null && courses.length > 0 ? (
            <EmptyStateCard
              tone="inset"
              icon={<CalendarDays size={17} strokeWidth={1.8} />}
              title={`第 ${selectedWeek} 周暂无排课`}
              description="可切换其他有课周次，或切回全部周次查看完整清单"
              actions={[
                {
                  label: "全部周次",
                  onClick: () => setSelectedWeek(null),
                  testId: "schedule-preview-back-all-weeks",
                },
              ]}
            />
          ) : (
            <div className="schedule-preview__list-mist-wrap">
              {renderEmptyMist()}
            </div>
          )}
        </div>
      );
    }

    return (
      <div
        className="schedule-preview__list-view"
        data-testid="schedule-preview-detail-list"
      >
        {sortedListCourses.length > 0 ? (
          <ul
            className="schedule-preview__detail-list"
            aria-label="预览学期固定排课详情清单"
          >
            {sortedListCourses.map((entry) => {
              const { course, isCurrentWeek } = entry;
              const weekdayText =
                WEEKDAY_FULL_LABELS[course.weekday - 1] ??
                `周${course.weekday}`;
              const place = [course.campus, course.location]
                .filter(Boolean)
                .join(" · ");
              const scheduleSummary = [
                course.weeksText ||
                  (course.weeks.length > 0
                    ? `${course.weeks.join(",")}周`
                    : null),
                weekdayText,
                `${course.startSection}–${course.endSection} 节`,
              ]
                .filter(Boolean)
                .join(" · ");
              const primaryMeta = [
                course.teacher,
                place || null,
                course.courseNature,
                course.courseMarkLabel,
                course.credits ? `${course.credits} 学分` : null,
              ]
                .filter(Boolean)
                .join(" · ");
              const extraMeta = [
                course.teachingClass,
                course.courseCode,
                course.note,
              ]
                .filter(Boolean)
                .join(" · ");
              const colorIndex = resolveCourseColorIndex(
                course.name,
                courseColorMap
              );

              return (
                <li
                  key={course.id}
                  className={`schedule-preview__detail-item${!isCurrentWeek ? " is-non-current" : ""}`}
                  data-course-color={colorIndex}
                  data-testid="preview-list-course-row"
                >
                  <button
                    type="button"
                    className="schedule-preview__detail-btn"
                    onClick={() => handleOpenDetail([entry])}
                  >
                    <div className="schedule-preview__detail-head">
                      <span className="schedule-preview__detail-name">
                        {course.courseMark ? `${course.courseMark} ` : ""}
                        {course.name}
                      </span>
                      <span className="schedule-preview__detail-badges">
                        {selectedWeek !== null && !isCurrentWeek && (
                          <span className="schedule-preview__detail-chip">
                            非本周
                          </span>
                        )}
                        <span className="schedule-preview__detail-time tabular">
                          {scheduleSummary}
                        </span>
                      </span>
                    </div>
                    {primaryMeta && (
                      <div className="schedule-preview__detail-meta tabular">
                        {primaryMeta}
                      </div>
                    )}
                    {extraMeta && (
                      <div className="schedule-preview__detail-extra tabular">
                        {extraMeta}
                      </div>
                    )}
                  </button>
                </li>
              );
            })}
          </ul>
        ) : (
          <div className="schedule-preview__list-note">
            {selectedWeek !== null
              ? `第 ${selectedWeek} 周暂无固定排课，下方为本学期实践 / 未排课课程`
              : "该学期暂无固定排课，以下为实践 / 未排课课程"}
          </div>
        )}

        {unscheduledCourses.length > 0 && (
          <div
            className="schedule-preview__list-unscheduled"
            data-testid="schedule-preview-list-unscheduled"
          >
            <div className="schedule-preview__list-section-head">
              <span>未排课 / 实践课程</span>
              <span className="tabular">{unscheduledCourses.length} 门</span>
            </div>
            <ul className="schedule-preview__detail-list">
              {unscheduledCourses.map((item) => {
                const meta = [
                  item.teacher,
                  item.weeksText,
                  item.campus,
                  item.category ?? "实践课",
                  item.credits ? `${item.credits} 学分` : null,
                ]
                  .filter(Boolean)
                  .join(" · ");
                return (
                  <li
                    key={item.id}
                    className="schedule-preview__detail-item schedule-preview__detail-item--unscheduled"
                    data-testid="preview-list-unscheduled-row"
                  >
                    <div className="schedule-preview__detail-static">
                      <div className="schedule-preview__detail-head">
                        <span className="schedule-preview__detail-name">
                          {item.name}
                        </span>
                        <span className="schedule-preview__detail-chip">
                          实践课
                        </span>
                      </div>
                      {meta && (
                        <div className="schedule-preview__detail-meta tabular">
                          {meta}
                        </div>
                      )}
                      {item.description && (
                        <div className="schedule-preview__detail-extra">
                          {item.description}
                        </div>
                      )}
                    </div>
                  </li>
                );
              })}
            </ul>
          </div>
        )}
      </div>
    );
  };

  return (
    <div
      className="schedule-preview"
      data-testid="schedule-term-preview"
      style={
        {
          "--schedule-sections": maxSections,
          "--week-columns": weekColumns.length,
        } as CSSProperties
      }
    >
      {/* 顶部紧凑控制栏：学期选择 + 视图切换（周视图 / 清单） + 周次切换 */}
      <div className="schedule-preview__toolbar">
        <div className="schedule-preview__term-select">
          <SelectField
            className="tabular"
            ariaLabel="选择预览学期"
            value={selectedTerm ? toTermKeyString(selectedTerm) : ""}
            options={termOptions}
            onChange={handleSelectTermKey}
            disabled={termOptions.length === 0}
          />
        </div>

        <div className="schedule-preview__controls">
          <div
            className="schedule-preview__mode-switch"
            role="tablist"
            aria-label="切换预览展现方式"
            data-testid="schedule-preview-mode-switch"
          >
            <button
              type="button"
              role="tab"
              aria-selected={previewMode === "grid"}
              className={`schedule-preview__mode-btn${previewMode === "grid" ? " is-active" : ""}`}
              onClick={() => setPreviewMode("grid")}
              data-testid="schedule-preview-mode-grid"
            >
              <LayoutGrid size={13} strokeWidth={2} aria-hidden="true" />
              <span>周视图</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={previewMode === "list"}
              className={`schedule-preview__mode-btn${previewMode === "list" ? " is-active" : ""}`}
              onClick={() => setPreviewMode("list")}
              data-testid="schedule-preview-mode-list"
            >
              <List size={13} strokeWidth={2} aria-hidden="true" />
              <span>清单</span>
            </button>
          </div>

          <div className="schedule-preview__week-controls">
            {selectedWeek !== null && (
              <button
                type="button"
                className="schedule-preview__step-btn"
                onClick={() => handleStepWeek(-1)}
                disabled={selectedWeek <= 1}
                aria-label="上一周"
                data-testid="schedule-preview-prev-week"
              >
                <ChevronLeft size={15} strokeWidth={2} aria-hidden="true" />
              </button>
            )}

            <button
              type="button"
              className={`schedule-preview__week-trigger tabular${weekPickerOpen ? " is-open" : ""}`}
              onClick={() => setWeekPickerOpen((open) => !open)}
              aria-expanded={weekPickerOpen}
              aria-label={`当前${weekTriggerLabel}，点击切换全部周次或指定周`}
              data-testid="schedule-preview-week-trigger"
            >
              <span>{weekTriggerLabel}</span>
              <ChevronDown
                size={14}
                strokeWidth={2}
                className="schedule-preview__week-chevron"
                aria-hidden="true"
              />
            </button>

            {selectedWeek !== null && (
              <button
                type="button"
                className="schedule-preview__step-btn"
                onClick={() => handleStepWeek(1)}
                disabled={selectedWeek >= totalPickerWeeks}
                aria-label="下一周"
                data-testid="schedule-preview-next-week"
              >
                <ChevronRight size={15} strokeWidth={2} aria-hidden="true" />
              </button>
            )}
          </div>
        </div>
      </div>

      {/* 主体预览容器（周视图网格 / 完整详情清单） */}
      <section
        className={`schedule-preview__board${previewMode === "list" ? " schedule-preview__board--list" : ""}`}
        aria-label={`${activeCandidate?.semesterLabel ?? "学期"}${previewMode === "grid" ? "周视图" : "详情清单"}预览`}
      >
        <div className="schedule-preview__summary-bar">
          <div
            className="schedule-preview__summary-metrics tabular"
            data-testid="schedule-preview-summary"
          >
            {summaryMetrics.length > 0
              ? summaryMetrics.join(" · ")
              : activeCandidate?.semesterLabel ?? "学期周视图"}
          </div>
          <span
            className={`schedule-preview__status-tag${statusBadge.tone === "critical" ? " is-critical" : ""}`}
            data-testid="schedule-preview-status"
          >
            {statusBadge.text}
          </span>
        </div>

        {weekPickerOpen && (
          <div
            className="schedule-week-picker schedule-preview__week-picker"
            role="region"
            aria-label="选择预览周次"
            data-testid="schedule-preview-week-picker"
          >
            <div className="schedule-week-picker__head">
              <div className="schedule-preview__picker-head-left">
                <button
                  type="button"
                  className={`schedule-preview__all-weeks-btn${selectedWeek === null ? " is-active" : ""}`}
                  onClick={() => {
                    setSelectedWeek(null);
                    setWeekPickerOpen(false);
                  }}
                  aria-pressed={selectedWeek === null}
                  data-testid="schedule-preview-all-weeks-btn"
                >
                  全部周次总览
                </button>
                {selectedWeek !== null && (
                  <button
                    type="button"
                    className={`schedule-preview__non-current-btn${showNonCurrentWeek ? " is-active" : ""}`}
                    onClick={() => setShowNonCurrentWeek((prev) => !prev)}
                    aria-pressed={showNonCurrentWeek}
                    data-testid="schedule-preview-non-current-toggle"
                  >
                    显示非本周
                  </button>
                )}
              </div>
              <span className="schedule-week-picker__label tabular">
                共 {totalPickerWeeks} 周
              </span>
            </div>

            <div className="schedule-week-picker__grid">
              {Array.from({ length: totalPickerWeeks }, (_, idx) => {
                const weekNum = idx + 1;
                const isSelected = selectedWeek === weekNum;
                const hasCoursesInWeek = stats.activeWeeks.has(weekNum);
                return (
                  <button
                    key={weekNum}
                    type="button"
                    className={[
                      "schedule-week-picker__item tabular",
                      isSelected ? "is-selected" : "",
                      hasCoursesInWeek ? "has-courses" : "is-empty-week",
                    ]
                      .filter(Boolean)
                      .join(" ")}
                    onClick={() => {
                      setSelectedWeek(weekNum);
                      setWeekPickerOpen(false);
                    }}
                    aria-pressed={isSelected}
                    aria-label={`第 ${weekNum} 周${hasCoursesInWeek ? "，有排课" : "，无排课"}`}
                    data-testid={`schedule-preview-week-${weekNum}`}
                  >
                    <span>{weekNum}</span>
                    {hasCoursesInWeek && (
                      <span
                        className="schedule-week-picker__dot"
                        aria-hidden="true"
                      />
                    )}
                  </button>
                );
              })}
            </div>
          </div>
        )}

        {showLoadFailure ? (
          <div className="schedule-load-failure">
            <EmptyStateCard
              tone="error"
              role="alert"
              icon={<AlertCircle size={17} strokeWidth={1.9} />}
              title="预览课表读取失败"
              description={loadError ?? undefined}
              actions={[
                {
                  label: "重试",
                  onClick: () => setSnapshotTick((n) => n + 1),
                  showChevron: false,
                },
              ]}
            />
          </div>
        ) : previewMode === "list" ? (
          renderListViewContent()
        ) : (
          <div
            className="schedule-board__viewport-wrap"
            data-can-scroll-up={scrollHints.up ? "true" : "false"}
            data-can-scroll-down={scrollHints.down ? "true" : "false"}
          >
            <div
              ref={viewportRef}
              className="schedule-board__viewport"
              data-view-mode="week"
              data-can-scroll-up={scrollHints.up ? "true" : "false"}
              data-can-scroll-down={scrollHints.down ? "true" : "false"}
              data-testid="schedule-preview-viewport"
              onScroll={syncScrollHints}
            >
              <ScheduleWeekGrid
                headerMode="weekday-only"
                showWeekRangeLabel={selectedWeek === null}
                weekDays={weekColumns}
                sections={sections}
                weekRows={weekRowsData.weekRows}
                sectionRowMap={weekRowsData.sectionRowMap}
                gridTemplateRows={weekRowsData.gridTemplateRows}
                periodTimeMap={periodTimeMap}
                courses={visibleDecoratedCourses}
                courseColorMap={courseColorMap}
                hasAnyCourses={courses.length > 0}
                omitCampusPrefix={omitCampusPrefix}
                loading={loading}
                desktopRowMetrics={desktopRowMetrics}
                onOpenDetail={handleOpenDetail}
                emptyOverlay={renderEmptyMist()}
              />
            </div>
          </div>
        )}
      </section>

      {/* 周视图模式下的实践 / 未排课课程折叠区（清单模式已直接合并展示） */}
      {previewMode === "grid" && unscheduledCourses.length > 0 && (
        <section
          className="schedule-editor__panel"
          aria-label="预览学期实践与未排课课程"
          data-testid="schedule-preview-unscheduled"
        >
          <button
            type="button"
            className="schedule-collapse-head"
            aria-expanded={unscheduledOpen}
            onClick={() => setUnscheduledOpen((prev) => !prev)}
          >
            <div className="schedule-collapse-head__text">
              <h2 className="schedule-editor__panel-title">
                未排课 / 实践课程
              </h2>
              <span className="schedule-editor__count tabular">
                {unscheduledCourses.length} 门
              </span>
            </div>
            {unscheduledOpen ? (
              <ChevronUp size={18} strokeWidth={1.8} aria-hidden="true" />
            ) : (
              <ChevronDown size={18} strokeWidth={1.8} aria-hidden="true" />
            )}
          </button>

          {unscheduledOpen && (
            <ul className="schedule-editor__list">
              {unscheduledCourses.map((item) => (
                <li key={item.id} className="schedule-editor__item">
                  <div className="course-row__main">
                    <div className="course-row__name">{item.name}</div>
                    <div className="course-row__meta tabular">
                      {[
                        item.teacher,
                        item.weeksText,
                        item.credits ? `${item.credits} 学分` : null,
                        item.campus,
                        item.category,
                      ]
                        .filter(Boolean)
                        .join(" · ") || "无排课时间说明"}
                    </div>
                    {item.description && (
                      <p className="schedule-editor__item-desc">
                        {item.description}
                      </p>
                    )}
                  </div>
                </li>
              ))}
            </ul>
          )}
        </section>
      )}

      <CourseDetailSheet
        open={detailItems !== null}
        items={detailItems ?? EMPTY_DETAIL_ITEMS}
        periodTimeMap={periodTimeMap}
        courseColorMap={courseColorMap}
        showWeekBadge={selectedWeek !== null}
        onClose={handleCloseDetail}
      />
    </div>
  );
}
