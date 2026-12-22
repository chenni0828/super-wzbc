import {
  memo,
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
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Clock,
  KeyRound,
  Settings,
} from "lucide-react";
import type { ViewportMode } from "../../platform/viewport";
import { EmptyStateCard } from "../../shared/EmptyStateCard";
import { FloatingNotice } from "../../shared/FloatingNotice";
import {
  readMemorySnapshot,
  snapshotGeneration,
  useSnapshotGeneration,
  writeMemorySnapshot,
} from "../../shared/snapshotCache";
import { useLiveClock } from "../../shared/useLiveClock";
import { getScheduleSnapshot } from "./api";
import {
  buildCourseColorMap,
  resolveCourseColorIndex,
  type CourseColorIndex,
} from "./courseColor";
import { CourseDetailSheet } from "./CourseDetailSheet";
import {
  addDays,
  addMonths,
  buildWeekCourseBlocks,
  filterCoursesByWeek,
  findNextCourseDay,
  formatSectionTimeRange,
  formatWeekDateRange,
  formatWeekStatusLabel,
  getMonthGrid,
  getNextScheduleView,
  getScheduleViewLabel,
  getScheduleViewShortLabel,
  getSlidingWeekPages,
  getWeekDays,
  getWeekStartDate,
  getWeekdayMondayFirst,
  getWeekdayShortLabels,
  isCourseActiveInWeek,
  isSameDay,
  normalizeDate,
  resolveDateForWeek,
  resolveWeekForDate,
  toIsoDate,
  type DecoratedCourse,
  type UpcomingCourseDay,
} from "./dateUtils";
import {
  computeScheduleLiveStatus,
  computeWeekCurrentTimePosition,
  formatLiveDuration,
  type CourseLivePhase,
  type ScheduleLiveState,
  type WeekCurrentTimePosition,
} from "./liveStatusUtils";
import type {
  CourseItem,
  PeriodTimeSlot,
  ScheduleSnapshot,
  ScheduleViewMode,
  WeekStartDay,
} from "./types";
import "./ScheduleBoard.css";

interface ScheduleBoardProps {
  viewport: ViewportMode;
  refreshKey?: number;
  onOpenAccountCenter: () => void;
  onOpenScheduleEditor: () => void;
  /** 可选外部传入课表快照，便于核心冒烟测试稳定校验不同排课形态 */
  snapshotOverride?: ScheduleSnapshot | null;
  /** 可选覆盖初始选中日期与今日基准 */
  initialDateOverride?: Date;
  /** 可选覆盖当前时间戳（毫秒），便于确定性验证上课进度条与下课倒计时 */
  nowMsOverride?: number;
}

const DEFAULT_SECTIONS = 12;
const DEFAULT_TOTAL_WEEKS = 20;
const DESKTOP_MIN_ROW_HEIGHT = 36;
const DESKTOP_MAX_ROW_HEIGHT = 60;
const SCHEDULE_VIEWS: readonly ScheduleViewMode[] = ["day", "week", "month"];

function formatCompactLocation(
  course: CourseItem,
  omitCampusPrefix: boolean
): string {
  if (omitCampusPrefix && course.location) {
    return course.location;
  }
  return [course.campus, course.location].filter(Boolean).join(" ");
}

function getCompactUpcomingLead(upcoming: UpcomingCourseDay): string {
  switch (upcoming.heading) {
    case "明日预告":
      return `明日 ${upcoming.dayLabel}`;
    case "后天预告":
      return `后天 ${upcoming.dayLabel}`;
    case "次日预告":
      return `次日 ${upcoming.dayLabel}`;
    default:
      return `下节 ${upcoming.dayLabel}`;
  }
}

const EMPTY_DETAIL_ITEMS: DecoratedCourse[] = [];

export function ScheduleBoard({
  viewport,
  refreshKey = 0,
  onOpenAccountCenter,
  onOpenScheduleEditor,
  snapshotOverride,
  initialDateOverride,
  nowMsOverride,
}: ScheduleBoardProps) {
  const [viewMode, setViewMode] = useState<ScheduleViewMode>(() =>
    viewport === "desktop" ? "week" : "day"
  );
  const [weekPickerOpen, setWeekPickerOpen] = useState(false);
  const [clockInterval, setClockInterval] = useState<number | "midnight">("midnight");
  const effectiveNowMs = useLiveClock({
    intervalMs: clockInterval,
    overrideMs: nowMsOverride,
  });
  const todayDayKey = toIsoDate(
    initialDateOverride ?? new Date(effectiveNowMs)
  );
  const today = useMemo(() => {
    if (initialDateOverride) {
      return normalizeDate(initialDateOverride);
    }
    const [y, m, d] = todayDayKey.split("-").map(Number);
    return new Date(y, m - 1, d);
  }, [initialDateOverride, todayDayKey]);

  const [selectedDate, setSelectedDate] = useState<Date>(() =>
    normalizeDate(initialDateOverride ?? new Date(effectiveNowMs))
  );
  // 日期条按自然周对齐并缓存前后 3 周分页，同周切换零位移，跨周滑动流畅翻页
  const [stripAnchorDate, setStripAnchorDate] = useState<Date>(() =>
    normalizeDate(initialDateOverride ?? new Date(effectiveNowMs))
  );
  const previousToday = useRef(today);
  useEffect(() => {
    const prev = previousToday.current;
    previousToday.current = today;
    setSelectedDate((selected) => (isSameDay(selected, prev) ? today : selected));
  }, [today]);

  const [fetchedSnapshot, setFetchedSnapshot] = useState<ScheduleSnapshot | null>(
    () =>
      snapshotOverride !== undefined
        ? null
        : readMemorySnapshot<ScheduleSnapshot>("schedule.snapshot", refreshKey)
  );
  const [loading, setLoading] = useState(
    () =>
      snapshotOverride === undefined &&
      readMemorySnapshot<ScheduleSnapshot>("schedule.snapshot", refreshKey) === null
  );
  const [loadError, setLoadError] = useState<string | null>(null);
  // 读取失败信息独立于提示条保存：关闭提示条不会把失败态退回「暂无课表数据」空态
  const [loadFailure, setLoadFailure] = useState<string | null>(null);
  const [reloadTick, setReloadTick] = useState(0);
  const [detailItems, setDetailItems] = useState<DecoratedCourse[] | null>(null);

  const dateStripRef = useRef<HTMLDivElement | null>(null);
  const dateStripReadyRef = useRef(false);
  const lastStripAnchorKeyRef = useRef<string | null>(null);
  const dateStripProgrammaticUntilRef = useRef(0);
  const dateStripScrollTimerRef = useRef<number | null>(null);
  const hasSnapshotRef = useRef(fetchedSnapshot !== null);
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const weekAutoScrolledRef = useRef(false);
  const [scrollHints, setScrollHints] = useState({ up: false, down: false });
  const [desktopRowMetrics, setDesktopRowMetrics] = useState<{
    rowHeight: number;
    breakHeight: number;
  } | null>(null);

  useEffect(() => {
    setViewMode(viewport === "desktop" ? "week" : "day");
  }, [viewport]);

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

  const cacheVersion = useSnapshotGeneration("schedule.snapshot");
  const anchorIso = toIsoDate(selectedDate);
  const stripAnchorIso = toIsoDate(stripAnchorDate);

  useEffect(() => {
    if (snapshotOverride !== undefined) {
      setLoading(false);
      setLoadError(null);
      setLoadFailure(null);
      return;
    }
    let active = true;
    // 已有课表快照时不置 loading=true，避免切换日期导致顶部实时状态栏与列表闪灭
    if (!hasSnapshotRef.current) {
      setLoading(true);
    }
    const generation = cacheVersion;
    void getScheduleSnapshot({ view: viewMode, anchorDate: anchorIso }).then(
      (res) => {
        if (!active || generation !== snapshotGeneration("schedule.snapshot")) return;
        if (!res.ok) {
          const message = res.message || "读取本地课表快照失败";
          setLoadError(message);
          setLoadFailure(message);
          setLoading(false);
          return;
        }
        setLoadError(null);
        setLoadFailure(null);
        setFetchedSnapshot(res.data);
        if (res.data) {
          writeMemorySnapshot("schedule.snapshot", res.data, refreshKey);
        }
        hasSnapshotRef.current = res.data !== null;
        setLoading(false);
      }
    );
    return () => {
      active = false;
    };
  }, [viewMode, anchorIso, refreshKey, snapshotOverride, reloadTick, cacheVersion]);

  const snapshot =
    snapshotOverride !== undefined ? snapshotOverride : fetchedSnapshot;

  const courses = snapshot?.courses ?? [];
  const expired = snapshot?.status === "expired";
  const emptyHint = expired ? null : snapshot?.status === "pending" ? "本学期尚未同步"
    : snapshot?.status === "failed" ? "同步失败，请在课程管理中重试"
    : snapshot?.unscheduledCourses.length ? "本学期仅有实践课，可在课程清单查看"
    : snapshot?.lastSyncedAt || snapshot?.status ? "本学期暂无固定排课" : null;
  const hasScheduleData = courses.length > 0;
  const showLoadFailure = loadFailure !== null && !hasScheduleData;

  const handleRetryLoad = useCallback(() => {
    hasSnapshotRef.current = false;
    setLoading(true);
    setLoadError(null);
    setReloadTick((n) => n + 1);
  }, []);

  const showWeekend = snapshot?.showWeekend ?? true;
  const showNonCurrentWeek = snapshot?.showNonCurrentWeek ?? false;
  const weekStartDay: WeekStartDay = snapshot?.weekStartDay ?? 1;
  const morningSections = snapshot?.morningSections ?? 4;
  const afternoonSections = snapshot?.afternoonSections ?? 4;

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

  const periodTimeMap = useMemo(() => {
    const map = new Map<number, PeriodTimeSlot>();
    for (const slot of snapshot?.periodTimes ?? []) {
      map.set(slot.section, slot);
    }
    return map;
  }, [snapshot?.periodTimes]);

  const courseColorMap = useMemo(
    () => buildCourseColorMap(courses),
    [courses]
  );

  // 全部课程处于同一校区时，课表卡片内省去重复的“北校区”前缀，详情抽屉仍保留完整校区
  const omitCampusPrefix = useMemo(() => {
    const campuses = new Set<string>();
    for (const c of courses) {
      const trimmed = c.campus?.trim();
      if (trimmed) campuses.add(trimmed);
    }
    return campuses.size <= 1;
  }, [courses]);

  const displayWeek = useMemo(
    () =>
      resolveWeekForDate(
        selectedDate,
        snapshot?.semesterStartDate ?? null,
        snapshot?.currentWeek ?? null,
        today,
        weekStartDay
      ),
    [
      selectedDate,
      snapshot?.semesterStartDate,
      snapshot?.currentWeek,
      today,
      weekStartDay,
    ]
  );

  const visibleDecoratedCourses = useMemo<DecoratedCourse[]>(() => {
    if (displayWeek === null) {
      return courses.map((course) => ({ course, isCurrentWeek: true }));
    }
    if (showNonCurrentWeek) {
      return courses.map((course) => ({
        course,
        isCurrentWeek: isCourseActiveInWeek(course, displayWeek),
      }));
    }
    return filterCoursesByWeek(courses, displayWeek).map((course) => ({
      course,
      isCurrentWeek: true,
    }));
  }, [courses, displayWeek, showNonCurrentWeek]);

  // 移动端周视图当周无周末课时自动收起周六/周日两列，使单列宽度足够清晰显示上课地点
  const hasWeekendCourseInWeek = useMemo(
    () => visibleDecoratedCourses.some((entry) => entry.course.weekday >= 6),
    [visibleDecoratedCourses]
  );
  const effectiveShowWeekend =
    showWeekend && (viewport !== "mobile" || hasWeekendCourseInWeek);

  const weekDays = useMemo(
    () => getWeekDays(selectedDate, today, weekStartDay, effectiveShowWeekend),
    [selectedDate, today, weekStartDay, effectiveShowWeekend]
  );
  const hasTodayInWeek = useMemo(
    () => weekDays.some((day) => day.isToday),
    [weekDays]
  );
  const weekPages = useMemo(
    () => getSlidingWeekPages(stripAnchorDate, 3, today, weekStartDay),
    [stripAnchorDate, today, weekStartDay]
  );
  const activeWeekPageIndex = useMemo(
    () =>
      weekPages.findIndex((week) =>
        week.some((cell) => cell.iso === anchorIso)
      ),
    [weekPages, anchorIso]
  );

  useEffect(() => {
    const selectedWeekStart = getWeekStartDate(selectedDate, weekStartDay);
    const anchorWeekStart = getWeekStartDate(stripAnchorDate, weekStartDay);
    const weekDiff = Math.abs(
      Math.round(
        (selectedWeekStart.getTime() - anchorWeekStart.getTime()) /
          (7 * 86_400_000)
      )
    );
    if (weekDiff >= 3) {
      setStripAnchorDate(selectedWeekStart);
    }
  }, [selectedDate, stripAnchorDate, weekStartDay]);

  const syncDateStripToActiveWeek = useCallback(
    (smooth: boolean) => {
      const strip = dateStripRef.current;
      if (!strip || activeWeekPageIndex < 0) return;
      const pageWidth = strip.clientWidth;
      if (pageWidth <= 0) return;
      const targetLeft = activeWeekPageIndex * pageWidth;
      if (Math.abs(strip.scrollLeft - targetLeft) < 2) return;
      dateStripProgrammaticUntilRef.current = Date.now() + (smooth ? 380 : 80);
      if (smooth && typeof strip.scrollTo === "function") {
        strip.scrollTo({ left: targetLeft, behavior: "smooth" });
      } else {
        strip.scrollLeft = targetLeft;
      }
    },
    [activeWeekPageIndex]
  );

  // 首帧与重锚定同步定位到当前周；同周内点选不同星期零位移；仅跨周跳转时平滑翻页
  const stripLayoutKey = `${stripAnchorIso}|${weekStartDay}`;
  useLayoutEffect(() => {
    if (viewMode !== "day" || !dateStripRef.current) {
      dateStripReadyRef.current = false;
      lastStripAnchorKeyRef.current = null;
      return;
    }
    const anchorReindexed =
      lastStripAnchorKeyRef.current !== null &&
      lastStripAnchorKeyRef.current !== stripLayoutKey;
    const shouldAnimate = dateStripReadyRef.current && !anchorReindexed;
    syncDateStripToActiveWeek(shouldAnimate);
    dateStripReadyRef.current = true;
    lastStripAnchorKeyRef.current = stripLayoutKey;
  }, [viewMode, activeWeekPageIndex, stripLayoutKey, syncDateStripToActiveWeek]);

  useEffect(() => {
    if (viewMode !== "day" || !dateStripRef.current) return;
    if (typeof ResizeObserver === "undefined") return;
    const strip = dateStripRef.current;
    const observer = new ResizeObserver(() => {
      syncDateStripToActiveWeek(false);
    });
    observer.observe(strip);
    return () => observer.disconnect();
  }, [viewMode, syncDateStripToActiveWeek]);

  useEffect(() => {
    return () => {
      if (
        dateStripScrollTimerRef.current !== null &&
        typeof window !== "undefined"
      ) {
        window.clearTimeout(dateStripScrollTimerRef.current);
      }
    };
  }, []);

  const handleDateStripScroll = useCallback(() => {
    if (Date.now() < dateStripProgrammaticUntilRef.current) return;
    if (typeof window === "undefined") return;
    if (dateStripScrollTimerRef.current !== null) {
      window.clearTimeout(dateStripScrollTimerRef.current);
    }
    dateStripScrollTimerRef.current = window.setTimeout(() => {
      dateStripScrollTimerRef.current = null;
      const strip = dateStripRef.current;
      if (!strip) return;
      const pageWidth = strip.clientWidth;
      if (pageWidth <= 0) return;
      const landedIndex = Math.max(
        0,
        Math.min(weekPages.length - 1, Math.round(strip.scrollLeft / pageWidth))
      );
      if (landedIndex === activeWeekPageIndex) return;
      const targetWeek = weekPages[landedIndex];
      if (!targetWeek || targetWeek.length === 0) return;
      const todayCell = targetWeek.find((cell) => cell.isToday);
      if (todayCell) {
        setSelectedDate(todayCell.date);
        return;
      }
      const currentOffset =
        activeWeekPageIndex >= 0
          ? Math.max(
              0,
              weekPages[activeWeekPageIndex].findIndex(
                (cell) => cell.iso === anchorIso
              )
            )
          : 0;
      const targetCell = targetWeek[currentOffset] ?? targetWeek[0];
      if (targetCell) {
        setSelectedDate(targetCell.date);
      }
    }, 120);
  }, [weekPages, activeWeekPageIndex, anchorIso]);

  const slidingDayHasCourseSet = useMemo(() => {
    const set = new Set<string>();
    if (courses.length === 0) return set;
    const totalWeeks = snapshot?.totalWeeks ?? null;
    for (const week of weekPages) {
      for (const cell of week) {
        const cellWeek = resolveWeekForDate(
          cell.date,
          snapshot?.semesterStartDate ?? null,
          snapshot?.currentWeek ?? null,
          today,
          weekStartDay
        );
        if (totalWeeks != null && cellWeek != null && cellWeek > totalWeeks) {
          continue;
        }
        const activeInWeek = filterCoursesByWeek(courses, cellWeek);
        if (activeInWeek.some((c) => c.weekday === cell.weekday)) {
          set.add(cell.iso);
        }
      }
    }
    return set;
  }, [
    weekPages,
    courses,
    snapshot?.semesterStartDate,
    snapshot?.currentWeek,
    snapshot?.totalWeeks,
    today,
    weekStartDay,
  ]);
  const monthGrid = useMemo(
    () => getMonthGrid(selectedDate, today, weekStartDay),
    [selectedDate, today, weekStartDay]
  );

  const weekRowsData = useMemo(() => {
    const rows: WeekGridRowItem[] = [];
    const map = new Map<number, number>();
    const total = sections.length;
    const hasLunch = morningSections > 0 && morningSections < total;
    const hasDinner =
      afternoonSections > 0 && morningSections + afternoonSections < total;

    let currentRow = 1;
    let breakCount = 0;
    for (const section of sections) {
      rows.push({ kind: "section", section, gridRow: currentRow });
      map.set(section, currentRow);
      currentRow += 1;

      if (hasLunch && section === morningSections) {
        rows.push({
          kind: "break",
          id: "lunch",
          label: "午休",
          gridRow: currentRow,
        });
        currentRow += 1;
        breakCount += 1;
      } else if (
        hasDinner &&
        section === morningSections + afternoonSections
      ) {
        rows.push({
          kind: "break",
          id: "dinner",
          label: "晚休",
          gridRow: currentRow,
        });
        currentRow += 1;
        breakCount += 1;
      }
    }

    const template = rows
      .map((row) =>
        row.kind === "break"
          ? "var(--week-break-height)"
          : "var(--section-row-height)"
      )
      .join(" ");

    return {
      weekRows: rows,
      sectionRowMap: map,
      gridTemplateRows: template,
      breakCount,
    };
  }, [sections, morningSections, afternoonSections]);

  const selectedWeekday = getWeekdayMondayFirst(selectedDate);
  const dayCourses = useMemo(
    () =>
      visibleDecoratedCourses
        .filter((entry) => entry.course.weekday === selectedWeekday)
        .sort((a, b) => {
          if (a.course.startSection !== b.course.startSection) {
            return a.course.startSection - b.course.startSection;
          }
          if (a.isCurrentWeek !== b.isCurrentWeek) {
            return a.isCurrentWeek ? -1 : 1;
          }
          return a.course.endSection - b.course.endSection;
        }),
    [visibleDecoratedCourses, selectedWeekday]
  );

  // 真实今日生效课程列表（不受用户浏览的 selectedDate 影响，用于实时进度条与距下节课倒计时）
  const todayWeekday = getWeekdayMondayFirst(today);
  const todayWeek = useMemo(
    () =>
      resolveWeekForDate(
        today,
        snapshot?.semesterStartDate ?? null,
        snapshot?.currentWeek ?? null,
        today,
        weekStartDay
      ),
    [today, snapshot?.semesterStartDate, snapshot?.currentWeek, weekStartDay]
  );

  const todayActiveCourses = useMemo<DecoratedCourse[]>(() => {
    const active = filterCoursesByWeek(courses, todayWeek);
    return active
      .filter((course) => course.weekday === todayWeekday)
      .sort((a, b) => {
        if (a.startSection !== b.startSection) {
          return a.startSection - b.startSection;
        }
        return a.endSection - b.endSection;
      })
      .map((course) => ({ course, isCurrentWeek: true }));
  }, [courses, todayWeek, todayWeekday]);

  const liveResult = useMemo(
    () =>
      computeScheduleLiveStatus({
        todayCourses: todayActiveCourses,
        periodTimeMap,
        todayDate: today,
        nowMs: effectiveNowMs,
      }),
    [todayActiveCourses, periodTimeMap, today, effectiveNowMs]
  );

  const weekCurrentTime = useMemo(() => {
    if (viewMode !== "week" || !hasTodayInWeek) return null;
    return computeWeekCurrentTimePosition({
      rows: weekRowsData.weekRows,
      periodTimeMap,
      nowMs: effectiveNowMs,
    });
  }, [
    viewMode,
    hasTodayInWeek,
    weekRowsData.weekRows,
    periodTimeMap,
    effectiveNowMs,
  ]);

  const needsWeekClock =
    viewMode === "week" && hasTodayInWeek && periodTimeMap.size > 0;
  const nextInterval = liveResult.needsSecondTick
    ? 1_000
    : liveResult.state.kind === "in_class" ||
        liveResult.state.kind === "between_classes"
      ? 10_000
      : needsWeekClock
        ? 60_000
        : "midnight";
  useEffect(() => {
    setClockInterval(nextInterval);
  }, [nextInterval]);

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

  const syncDesktopWeekRowMetrics = useCallback(() => {
    if (viewport !== "desktop" || viewMode !== "week") {
      setDesktopRowMetrics(null);
      return;
    }
    // 展开周次快选面板时冻结行高，避免点击切换周次时网格被压缩抖动
    if (weekPickerOpen) return;
    const el = viewportRef.current;
    if (!el) return;
    const viewportHeight = el.clientHeight;
    if (viewportHeight <= 0 || sections.length === 0) return;

    const headerEl = el.querySelector<HTMLElement>(".week-grid__header");
    const headerHeight = headerEl?.offsetHeight || 52;
    const bodyBottomPadding = 8;
    const breakCount = weekRowsData.breakCount;

    const estAvailable =
      viewportHeight - headerHeight - bodyBottomPadding - breakCount * 20;
    const estRow = Math.floor(estAvailable / sections.length);
    const breakHeight = estRow < 44 ? 18 : estRow < 52 ? 20 : 24;
    const available =
      viewportHeight -
      headerHeight -
      bodyBottomPadding -
      breakCount * breakHeight;
    const rowHeight = Math.max(
      DESKTOP_MIN_ROW_HEIGHT,
      Math.min(DESKTOP_MAX_ROW_HEIGHT, Math.floor(available / sections.length))
    );

    setDesktopRowMetrics((prev) =>
      prev && prev.rowHeight === rowHeight && prev.breakHeight === breakHeight
        ? prev
        : { rowHeight, breakHeight }
    );
  }, [
    viewport,
    viewMode,
    weekPickerOpen,
    sections.length,
    weekRowsData.breakCount,
  ]);

  useLayoutEffect(() => {
    syncDesktopWeekRowMetrics();
  }, [syncDesktopWeekRowMetrics, loading]);

  useLayoutEffect(() => {
    if (viewMode !== "week" && viewportRef.current) {
      viewportRef.current.scrollTop = 0;
    }
    syncScrollHints();
  }, [
    syncScrollHints,
    viewMode,
    anchorIso,
    courses.length,
    loading,
    desktopRowMetrics,
  ]);

  useEffect(() => {
    const el = viewportRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      syncDesktopWeekRowMetrics();
      syncScrollHints();
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [syncDesktopWeekRowMetrics, syncScrollHints, showLoadFailure]);

  // 进入周视图（或回到本周）时若存在纵向溢出，首帧同步定位到当前/下一节课程附近
  useLayoutEffect(() => {
    if (viewMode !== "week") {
      weekAutoScrolledRef.current = false;
      return;
    }
    if (loading || weekAutoScrolledRef.current) return;
    const el = viewportRef.current;
    if (!el) return;

    weekAutoScrolledRef.current = true;

    const maxScroll = el.scrollHeight - el.clientHeight;
    if (!hasTodayInWeek || maxScroll <= 4) {
      syncScrollHints();
      return;
    }

    let targetSection: number | null = null;
    if (liveResult.state.kind === "in_class") {
      targetSection =
        liveResult.state.activeSection ?? liveResult.state.course.startSection;
    } else if (liveResult.state.kind === "between_classes") {
      targetSection =
        liveResult.state.nextSection ??
        liveResult.state.nextCourse.startSection;
    } else if (weekCurrentTime) {
      const focus = weekCurrentTime.focusSection;
      const hasCourseAtOrAfter = visibleDecoratedCourses.some(
        (entry) => entry.course.endSection >= focus
      );
      if (hasCourseAtOrAfter) {
        targetSection = focus;
      }
    }

    if (targetSection !== null && targetSection > 1) {
      const rowEl = el.querySelector<HTMLElement>(
        `[data-section="${targetSection}"]`
      );
      if (rowEl) {
        const viewportRect = el.getBoundingClientRect();
        const headerEl = el.querySelector<HTMLElement>(".week-grid__header");
        const headerHeight = headerEl?.getBoundingClientRect().height ?? 0;
        const rowRect = rowEl.getBoundingClientRect();
        const rowTopInContent =
          el.scrollTop + (rowRect.top - viewportRect.top);
        const contextPadding = rowRect.height > 0 ? rowRect.height * 0.6 : 26;
        const desiredTop = Math.max(
          0,
          Math.min(maxScroll, rowTopInContent - headerHeight - contextPadding)
        );
        el.scrollTop = desiredTop;
      }
    }

    syncScrollHints();
  }, [
    viewMode,
    loading,
    hasTodayInWeek,
    liveResult.state,
    weekCurrentTime,
    visibleDecoratedCourses,
    syncScrollHints,
  ]);

  const liveCourseId =
    liveResult.state.kind === "in_class" ? liveResult.state.course.id : null;

  const handleSelectDayAndOpenDayView = useCallback((date: Date) => {
    setSelectedDate(date);
    setViewMode("day");
    setWeekPickerOpen(false);
  }, []);

  const handleSelectDateOnly = useCallback((date: Date) => {
    setSelectedDate(date);
  }, []);

  const handleOpenDetailItems = useCallback((items: DecoratedCourse[]) => {
    setDetailItems(items);
  }, []);

  const handleOpenSingleCourseDetail = useCallback((item: DecoratedCourse) => {
    setDetailItems([item]);
  }, []);

  const handleCloseDetail = useCallback(() => {
    setDetailItems(null);
  }, []);

  const isViewingToday = isSameDay(selectedDate, today);
  // 今日日视图下，正在上课与即将上课状态均直接融合进对应课程卡片，不再顶部重复堆叠横幅
  const isLiveEmbeddedInDayCard =
    viewMode === "day" &&
    isViewingToday &&
    (liveResult.state.kind === "in_class" ||
      liveResult.state.kind === "between_classes");

  const showNoCourseSetupBanner =
    !showLoadFailure &&
    !loading &&
    !hasScheduleData &&
    viewMode !== "week";

  const showTopLiveBanner =
    !showNoCourseSetupBanner &&
    !loading &&
    (liveResult.state.kind === "missing_period_times" ||
      (!isLiveEmbeddedInDayCard &&
        (liveResult.state.kind === "in_class" ||
          liveResult.state.kind === "between_classes")));

  const shouldShowUpcomingDay =
    viewMode === "day" &&
    !loading &&
    courses.length > 0 &&
    (dayCourses.length === 0 ||
      (isViewingToday && liveResult.state.kind === "finished_today"));

  const upcomingDay = useMemo(() => {
    if (!shouldShowUpcomingDay) {
      return null;
    }
    return findNextCourseDay({
      selectedDate,
      courses,
      semesterStartDate: snapshot?.semesterStartDate ?? null,
      currentWeek: snapshot?.currentWeek ?? null,
      totalWeeks: snapshot?.totalWeeks ?? null,
      today,
      weekStartDay,
    });
  }, [
    shouldShowUpcomingDay,
    selectedDate,
    courses,
    snapshot?.semesterStartDate,
    snapshot?.currentWeek,
    snapshot?.totalWeeks,
    today,
    weekStartDay,
  ]);

  const weekStatusText = formatWeekStatusLabel(
    displayWeek,
    snapshot?.totalWeeks ?? null
  );
  const weekRangeText = useMemo(() => formatWeekDateRange(weekDays), [weekDays]);

  const canPickWeek =
    snapshot?.semesterStartDate != null || snapshot?.currentWeek != null;
  const totalPickerWeeks = Math.max(
    1,
    snapshot?.totalWeeks ?? DEFAULT_TOTAL_WEEKS,
    displayWeek ?? 0,
    todayWeek ?? 0
  );

  const nextView = getNextScheduleView(viewMode);
  const activeViewIndex = Math.max(0, SCHEDULE_VIEWS.indexOf(viewMode));
  const showPagerArrows = viewMode !== "day" || viewport === "desktop";

  const handleSelectViewMode = (mode: ScheduleViewMode) => {
    setViewMode(mode);
    setWeekPickerOpen(false);
  };

  const handleCycleViewMode = () => {
    setViewMode(nextView);
    setWeekPickerOpen(false);
  };

  const handleShiftPeriod = (direction: -1 | 1) => {
    if (viewMode === "day") {
      setSelectedDate((prev) => addDays(prev, direction));
    } else if (viewMode === "week") {
      setSelectedDate((prev) => addDays(prev, direction * 7));
    } else {
      setSelectedDate((prev) => addMonths(prev, direction));
    }
  };

  const handleResetToday = () => {
    if (viewMode === "week") {
      weekAutoScrolledRef.current = false;
    }
    setSelectedDate(today);
    setWeekPickerOpen(false);
  };

  const handlePickWeek = (targetWeek: number) => {
    const targetDate = resolveDateForWeek({
      targetWeek,
      selectedDate,
      semesterStartDate: snapshot?.semesterStartDate ?? null,
      currentWeek: snapshot?.currentWeek ?? null,
      today,
      weekStartDay,
    });
    if (targetDate) {
      setSelectedDate(targetDate);
    }
    setWeekPickerOpen(false);
  };

  const showTodayButton = !isSameDay(selectedDate, today);

  const renderWeekTrigger = (prominent: boolean) => {
    if (!canPickWeek) {
      return prominent ? (
        <h1 className="schedule-board__title tabular">{weekStatusText}</h1>
      ) : (
        <span className="schedule-board__meta tabular">{weekStatusText}</span>
      );
    }

    return (
      <button
        type="button"
        className={`schedule-board__week-trigger tabular ${prominent ? "is-prominent" : ""} ${weekPickerOpen ? "is-open" : ""}`}
        onClick={() => setWeekPickerOpen((open) => !open)}
        aria-expanded={weekPickerOpen}
        aria-label={`当前${weekStatusText}，点击快速切换周次`}
        data-testid="schedule-week-trigger"
      >
        <span>{weekStatusText}</span>
        <ChevronDown
          size={prominent ? 16 : 13}
          strokeWidth={2}
          className="schedule-board__week-chevron"
          aria-hidden="true"
        />
      </button>
    );
  };

  return (
    <section
      className="schedule-board"
      data-view-mode={viewMode}
      data-testid="schedule-board"
      aria-label="课程表"
      style={
        {
          "--schedule-sections": maxSections,
          "--week-columns": weekDays.length,
        } as CSSProperties
      }
    >
      <header className="schedule-board__header">
        <div className="schedule-board__heading">
          <div className="schedule-board__primary">
            {viewMode === "day" ? (
              <h1 className="schedule-board__title tabular">
                {selectedDate.getMonth() + 1}月{selectedDate.getDate()}日
              </h1>
            ) : viewMode === "week" ? (
              renderWeekTrigger(true)
            ) : (
              <h1 className="schedule-board__title tabular">
                {selectedDate.getFullYear()}年{selectedDate.getMonth() + 1}月
              </h1>
            )}
          </div>

          <div className="schedule-board__secondary">
            {viewMode === "week" ? (
              <span className="schedule-board__meta tabular">
                {weekRangeText}
              </span>
            ) : (
              renderWeekTrigger(false)
            )}
          </div>
        </div>

        {(showPagerArrows || showTodayButton) && (
          <div className="schedule-board__pager" aria-label="切换日期范围">
            {showPagerArrows && (
              <button
                type="button"
                className="schedule-board__icon-btn"
                onClick={() => handleShiftPeriod(-1)}
                aria-label="上一周期"
              >
                <ChevronLeft size={16} strokeWidth={1.85} />
              </button>
            )}
            {showTodayButton && (
              <button
                type="button"
                className="schedule-board__today-btn"
                onClick={handleResetToday}
                aria-label="回到今天"
                title="回到今天"
              >
                今
              </button>
            )}
            {showPagerArrows && (
              <button
                type="button"
                className="schedule-board__icon-btn"
                onClick={() => handleShiftPeriod(1)}
                aria-label="下一周期"
              >
                <ChevronRight size={16} strokeWidth={1.85} />
              </button>
            )}
          </div>
        )}

        <div className="schedule-board__tools">
          {viewport === "desktop" ? (
            <div
              className="schedule-view-segment"
              role="tablist"
              aria-label="切换课表视图"
              data-testid="schedule-view-switch"
              style={{ "--active-index": activeViewIndex } as CSSProperties}
            >
              <span className="schedule-view-segment__thumb" aria-hidden="true" />
              {SCHEDULE_VIEWS.map((mode) => {
                const active = viewMode === mode;
                return (
                  <button
                    key={mode}
                    type="button"
                    role="tab"
                    aria-selected={active}
                    aria-label={getScheduleViewLabel(mode)}
                    data-testid={`schedule-view-${mode}`}
                    className={`schedule-view-segment__btn ${active ? "is-active" : ""}`}
                    onClick={() => handleSelectViewMode(mode)}
                  >
                    {getScheduleViewShortLabel(mode)}
                  </button>
                );
              })}
            </div>
          ) : (
            <button
              type="button"
              className="schedule-board__view-btn"
              onClick={handleCycleViewMode}
              data-testid="schedule-view-switch"
              aria-label={`当前为${getScheduleViewLabel(viewMode)}，点击切换至${getScheduleViewLabel(nextView)}`}
            >
              <span>{getScheduleViewLabel(viewMode)}</span>
            </button>
          )}

          <button
            type="button"
            className="schedule-board__settings-btn"
            onClick={onOpenScheduleEditor}
            aria-label="课表与学期设置"
            title="课表与学期设置"
            data-testid="schedule-settings-btn"
          >
            <Settings size={16} strokeWidth={1.85} aria-hidden="true" />
          </button>
        </div>
      </header>

      {weekPickerOpen && canPickWeek && (
        <div
          className="schedule-week-picker"
          role="region"
          aria-label="选择周次"
          data-testid="schedule-week-picker"
        >
          <div className="schedule-week-picker__head">
            <span className="schedule-week-picker__label">快速切换周次</span>
            {todayWeek !== null &&
              todayWeek >= 1 &&
              displayWeek !== todayWeek && (
                <button
                  type="button"
                  className="schedule-week-picker__today"
                  onClick={handleResetToday}
                >
                  回到本周（第 {todayWeek} 周）
                </button>
              )}
          </div>
          <div className="schedule-week-picker__grid">
            {Array.from({ length: totalPickerWeeks }, (_, idx) => {
              const weekNum = idx + 1;
              const isSelected = displayWeek === weekNum;
              const isCurrent = todayWeek === weekNum;
              return (
                <button
                  key={weekNum}
                  type="button"
                  className={`schedule-week-picker__item tabular ${isSelected ? "is-selected" : ""} ${isCurrent ? "is-current" : ""}`}
                  onClick={() => handlePickWeek(weekNum)}
                  aria-pressed={isSelected}
                  aria-label={
                    isCurrent ? `第 ${weekNum} 周（本周）` : `第 ${weekNum} 周`
                  }
                >
                  <span>{weekNum}</span>
                  {isCurrent && (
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

      {/* 日视图顶部自然周对齐分页日期条（当周 7 天固定不跳动，左右滑动切周） */}
      {viewMode === "day" && (
        <div
          ref={dateStripRef}
          className="schedule-date-strip"
          role="listbox"
          aria-label="选择日期，左右滑动切换周次"
          data-testid="schedule-date-strip"
          data-active-week-index={activeWeekPageIndex}
          onScroll={handleDateStripScroll}
        >
          {weekPages.map((week, pageIndex) => (
            <div
              key={week[0]?.iso ?? pageIndex}
              className="schedule-date-week"
              data-week-index={pageIndex}
              data-active-week={pageIndex === activeWeekPageIndex ? "true" : undefined}
            >
              {week.map((cell) => {
                const selected = cell.iso === anchorIso;
                const hasCourses = slidingDayHasCourseSet.has(cell.iso);
                return (
                  <button
                    key={cell.iso}
                    type="button"
                    role="option"
                    aria-selected={selected}
                    aria-label={`${cell.month}月${cell.day}日 ${cell.weekdayFull}${cell.isToday ? " 今天" : ""}${hasCourses ? " 有课" : ""}`}
                    data-date={cell.iso}
                    className={`schedule-date-pill ${selected ? "is-selected" : ""} ${cell.isToday ? "is-today" : ""} ${hasCourses ? "has-courses" : ""}`}
                    onClick={() => setSelectedDate(cell.date)}
                  >
                    <span className="schedule-date-pill__week">
                      {cell.weekdayShort}
                    </span>
                    <span className="schedule-date-pill__day tabular">
                      {cell.day}
                    </span>
                    <span className="schedule-date-pill__dot" aria-hidden="true" />
                  </button>
                );
              })}
            </div>
          ))}
        </div>
      )}

      <FloatingNotice
        message={hasScheduleData ? loadError : null}
        tone="error"
        actions={[{ label: "重试", onClick: handleRetryLoad }]}
        onClose={() => setLoadError(null)}
      />

      {showNoCourseSetupBanner ? (
        <div
          className="schedule-live-banner schedule-live-banner--setup schedule-setup-banner"
          data-testid="schedule-empty-banner"
        >
          <div className="schedule-setup-banner__lead">
            <KeyRound
              size={14}
              strokeWidth={1.9}
              className="schedule-setup-banner__icon"
              aria-hidden="true"
            />
            <span className="schedule-setup-banner__copy">
              <strong className="schedule-setup-banner__title">
                暂无课表数据
              </strong>
              <span className="schedule-setup-banner__desc">
                {expired ? "教务会话已过期，请重新登录" : emptyHint ?? "授权智慧门户同步教务课表"}
              </span>
            </span>
          </div>
          <button
            type="button"
            className="schedule-live-banner__setup-btn"
            onClick={emptyHint ? onOpenScheduleEditor : onOpenAccountCenter}
            data-testid="schedule-empty-login-btn"
          >
            <span>{emptyHint ? "课程管理" : "去授权"}</span>
            <ChevronRight size={14} strokeWidth={1.9} aria-hidden="true" />
          </button>
        </div>
      ) : (
        showTopLiveBanner && (
          <ScheduleLiveBanner
            state={liveResult.state}
            omitCampusPrefix={omitCampusPrefix}
            courseColorMap={courseColorMap}
            onOpenCourse={handleOpenSingleCourseDetail}
            onOpenScheduleEditor={onOpenScheduleEditor}
          />
        )
      )}

      {showLoadFailure ? (
        <div className="schedule-load-failure">
          <EmptyStateCard
            tone="error"
            role="alert"
            icon={<AlertCircle size={17} strokeWidth={1.9} />}
            title="课表读取失败"
            description={loadFailure ?? undefined}
            actions={[
              {
                label: "重试",
                onClick: handleRetryLoad,
                disabled: loading,
                showChevron: false,
              },
            ]}
          />
        </div>
      ) : (
        <div
          className="schedule-board__viewport-wrap"
          data-can-scroll-up={scrollHints.up ? "true" : "false"}
          data-can-scroll-down={scrollHints.down ? "true" : "false"}
        >
          <div
            ref={viewportRef}
            className="schedule-board__viewport"
            data-view-mode={viewMode}
            data-can-scroll-up={scrollHints.up ? "true" : "false"}
            data-can-scroll-down={scrollHints.down ? "true" : "false"}
            data-testid="schedule-viewport"
            onScroll={syncScrollHints}
          >
            {viewMode === "week" && (
              <WeekGridView
                weekDays={weekDays}
                sections={sections}
                weekRows={weekRowsData.weekRows}
                sectionRowMap={weekRowsData.sectionRowMap}
                gridTemplateRows={weekRowsData.gridTemplateRows}
                morningSections={morningSections}
                afternoonSections={afternoonSections}
                periodTimeMap={periodTimeMap}
                courses={visibleDecoratedCourses}
                courseColorMap={courseColorMap}
                hasAnyCourses={courses.length > 0}
                omitCampusPrefix={omitCampusPrefix}
                loading={loading}
                liveCourseId={liveCourseId}
                todayWeekday={todayWeekday}
                currentTimePosition={weekCurrentTime}
                desktopRowMetrics={desktopRowMetrics}
                onSelectDay={handleSelectDayAndOpenDayView}
                onOpenDetail={handleOpenDetailItems}
                emptyHint={emptyHint}
                onOpenAccountCenter={onOpenAccountCenter}
                onOpenScheduleEditor={onOpenScheduleEditor}
              />
            )}

            {viewMode === "day" && (
              <DayListView
                periodTimeMap={periodTimeMap}
                courses={dayCourses}
                courseColorMap={courseColorMap}
                upcomingDay={upcomingDay}
                hasAnyCourses={courses.length > 0}
                omitCampusPrefix={omitCampusPrefix}
                loading={loading}
                isViewingToday={isViewingToday}
                liveState={liveResult.state}
                coursePhaseMap={liveResult.coursePhaseMap}
                onOpenDetail={handleOpenSingleCourseDetail}
                onSelectDate={handleSelectDateOnly}
                onOpenScheduleEditor={onOpenScheduleEditor}
              />
            )}

            {viewMode === "month" && (
              <MonthMatrixView
                monthGrid={monthGrid}
                weekStartDay={weekStartDay}
                selectedIso={anchorIso}
                courses={courses}
                semesterStartDate={snapshot?.semesterStartDate ?? null}
                currentWeek={snapshot?.currentWeek ?? null}
                today={today}
                onSelectDate={handleSelectDayAndOpenDayView}
              />
            )}
          </div>
        </div>
      )}

      <CourseDetailSheet
        open={detailItems !== null}
        items={detailItems ?? EMPTY_DETAIL_ITEMS}
        periodTimeMap={periodTimeMap}
        courseColorMap={courseColorMap}
        showWeekBadge={displayWeek !== null}
        onClose={handleCloseDetail}
      />
    </section>
  );
}

interface ScheduleLiveBannerProps {
  state: ScheduleLiveState;
  omitCampusPrefix: boolean;
  courseColorMap: ReadonlyMap<string, CourseColorIndex>;
  onOpenCourse: (item: DecoratedCourse) => void;
  onOpenScheduleEditor: () => void;
}

/**
 * 跨视图 / 非今日浏览时的超精简单行实时提醒条（今日日视图已直接融合进对应课程卡片）。
 */
function ScheduleLiveBanner({
  state,
  omitCampusPrefix,
  courseColorMap,
  onOpenCourse,
  onOpenScheduleEditor,
}: ScheduleLiveBannerProps) {
  if (state.kind === "missing_period_times") {
    return (
      <div
        className="schedule-live-banner schedule-live-banner--setup"
        data-testid="schedule-live-missing-times"
      >
        <div className="schedule-live-banner__setup-text">
          <Clock size={14} strokeWidth={1.9} aria-hidden="true" />
          <span>设置作息时间后可显示实时进度</span>
        </div>
        <button
          type="button"
          className="schedule-live-banner__setup-btn"
          onClick={onOpenScheduleEditor}
        >
          <span>去设置</span>
          <ChevronRight size={14} strokeWidth={1.9} aria-hidden="true" />
        </button>
      </div>
    );
  }

  if (state.kind === "in_class") {
    const locationText = formatCompactLocation(state.course, omitCampusPrefix);
    const colorIndex = resolveCourseColorIndex(
      state.course.name,
      courseColorMap
    );
    const durationText = formatLiveDuration(state.remainingMs);

    return (
      <button
        type="button"
        className="schedule-live-banner schedule-live-banner--compact schedule-live-banner--in-class"
        onClick={() => onOpenCourse(state.decorated)}
        data-testid="schedule-live-banner"
        data-live-kind="in_class"
        data-course-color={colorIndex}
      >
        <div className="schedule-live-banner__row">
          <div className="schedule-live-banner__lead">
            <span className="schedule-live-dot schedule-live-dot--course" aria-hidden="true" />
            <span className="schedule-live-banner__state">上课中</span>
            <span className="schedule-live-banner__title">
              {state.course.name}
            </span>
            {locationText && (
              <span className="schedule-live-banner__loc">{locationText}</span>
            )}
          </div>
          <span
            className="schedule-live-banner__countdown tabular"
            data-testid="schedule-live-countdown"
          >
            剩 {durationText}
          </span>
        </div>

        <div
          className="schedule-live-banner__hairline"
          role="progressbar"
          aria-label={`${state.course.name} 上课进度`}
          aria-valuenow={state.progressPercent}
          aria-valuemin={0}
          aria-valuemax={100}
        >
          <div
            className="schedule-live-banner__hairline-fill"
            style={{ width: `${state.progressWidthPercent}%` }}
          />
        </div>
      </button>
    );
  }

  if (state.kind === "between_classes") {
    const locationText = formatCompactLocation(
      state.nextCourse,
      omitCampusPrefix
    );
    const colorIndex = resolveCourseColorIndex(
      state.nextCourse.name,
      courseColorMap
    );
    const leadLabel = state.isSameCourseBreak ? "课间" : "下节";
    const durationText = formatLiveDuration(state.remainingMs);

    return (
      <button
        type="button"
        className="schedule-live-banner schedule-live-banner--compact schedule-live-banner--between"
        onClick={() => onOpenCourse(state.decorated)}
        data-testid="schedule-live-banner"
        data-live-kind="between_classes"
        data-course-color={colorIndex}
      >
        <div className="schedule-live-banner__row">
          <div className="schedule-live-banner__lead">
            <Clock
              size={13}
              strokeWidth={2}
              className="schedule-live-banner__icon"
              aria-hidden="true"
            />
            <span className="schedule-live-banner__state">{leadLabel}</span>
            <span className="schedule-live-banner__title">
              {state.nextCourse.name}
            </span>
            {locationText && (
              <span className="schedule-live-banner__loc">{locationText}</span>
            )}
          </div>
          <span
            className="schedule-live-banner__countdown tabular"
            data-testid="schedule-live-countdown"
          >
            {durationText}后
          </span>
        </div>
      </button>
    );
  }

  return null;
}

type WeekGridRowItem =
  | { kind: "section"; section: number; gridRow: number }
  | {
      kind: "break";
      id: "lunch" | "dinner";
      label: "午休" | "晚休";
      gridRow: number;
    };

interface WeekGridViewProps {
  weekDays: ReturnType<typeof getWeekDays>;
  sections: number[];
  weekRows: WeekGridRowItem[];
  sectionRowMap: Map<number, number>;
  gridTemplateRows: string;
  morningSections: number;
  afternoonSections: number;
  periodTimeMap: Map<number, PeriodTimeSlot>;
  courses: DecoratedCourse[];
  courseColorMap: ReadonlyMap<string, CourseColorIndex>;
  emptyHint: string | null;
  hasAnyCourses: boolean;
  omitCampusPrefix: boolean;
  loading: boolean;
  liveCourseId: string | null;
  todayWeekday: number;
  currentTimePosition: WeekCurrentTimePosition | null;
  desktopRowMetrics: { rowHeight: number; breakHeight: number } | null;
  onSelectDay: (date: Date) => void;
  onOpenDetail: (items: DecoratedCourse[]) => void;
  onOpenAccountCenter: () => void;
  onOpenScheduleEditor: () => void;
}

function formatCourseTooltip(course: CourseItem): string {
  return [
    course.name,
    `第 ${course.startSection}-${course.endSection} 节`,
    course.weeksText,
    [course.campus, course.location].filter(Boolean).join(" "),
    course.teacher,
  ]
    .filter(Boolean)
    .join(" / ");
}

const WeekGridView = memo(function WeekGridView({
  weekDays,
  sections,
  weekRows,
  sectionRowMap,
  gridTemplateRows,
  morningSections,
  afternoonSections,
  periodTimeMap,
  courses,
  courseColorMap,
  emptyHint,
  hasAnyCourses,
  omitCampusPrefix,
  loading,
  liveCourseId,
  todayWeekday,
  currentTimePosition,
  desktopRowMetrics,
  onSelectDay,
  onOpenDetail,
  onOpenAccountCenter,
  onOpenScheduleEditor,
}: WeekGridViewProps) {
  const todayColIndex = useMemo(() => {
    const idx = weekDays.findIndex((day) => day.isToday);
    return idx >= 0 ? idx + 1 : null;
  }, [weekDays]);
  const hasTodayInWeek = todayColIndex !== null;
  const weekdayColumnMap = useMemo(() => {
    const map = new Map<number, number>();
    weekDays.forEach((day, idx) => {
      map.set(day.weekday, idx + 1);
    });
    return map;
  }, [weekDays]);

  const visibleCourses = useMemo(
    () => courses.filter((entry) => weekdayColumnMap.has(entry.course.weekday)),
    [courses, weekdayColumnMap]
  );

  const isEmpty = !loading && visibleCourses.length === 0;
  const blocks = useMemo(
    () => buildWeekCourseBlocks(visibleCourses),
    [visibleCourses]
  );

  const isCompactRows =
    desktopRowMetrics !== null && desktopRowMetrics.rowHeight < 46;
  const weekGridStyle = useMemo(
    () =>
      ({
        "--week-grid-rows": gridTemplateRows,
        ...(desktopRowMetrics
          ? {
              "--section-row-height": `${desktopRowMetrics.rowHeight}px`,
              "--week-break-height": `${desktopRowMetrics.breakHeight}px`,
            }
          : {}),
      }) as CSSProperties,
    [gridTemplateRows, desktopRowMetrics]
  );

  return (
    <div
      className={`week-grid ${weekDays.length <= 5 ? "week-grid--5col" : "week-grid--7col"} ${isCompactRows ? "week-grid--compact-rows" : ""}`}
      style={weekGridStyle}
    >
      <div className="week-grid__header">
        <div className="week-grid__corner tabular">
          {weekDays[0] ? `${weekDays[0].month}月` : "节"}
        </div>
        {weekDays.map((day) => (
          <button
            key={day.iso}
            type="button"
            className={`week-grid__day-head ${day.isToday ? "is-today" : ""}`}
            onClick={() => onSelectDay(day.date)}
            aria-label={`查看 ${day.month}月${day.day}日 ${day.weekdayFull} 日视图`}
          >
            <span className="week-grid__day-name">{day.weekdayShort}</span>
            <span className="week-grid__day-num tabular">{day.day}</span>
          </button>
        ))}
      </div>

      <div className="week-grid__body">
        <div className="week-grid__sections">
          {weekRows.map((row) => {
            if (row.kind === "break") {
              return (
                <div
                  key={row.id}
                  className="week-grid__axis-break"
                  aria-hidden="true"
                />
              );
            }
            const slot = periodTimeMap.get(row.section);
            return (
              <div
                key={row.section}
                className="week-grid__section-label tabular"
                data-section={row.section}
              >
                <span className="week-grid__section-num">{row.section}</span>
                {slot?.startTime && (
                  <span className="week-grid__section-time">
                    {slot.startTime}
                  </span>
                )}
              </div>
            );
          })}
        </div>

        <div className="week-grid__canvas">
          {/* 轻量化背景层：弱化网格线、突出今日列与午休/晚休呼吸分隔带 */}
          <div
            className="week-grid__backdrop"
            aria-hidden="true"
            data-testid="week-grid-backdrop"
          >
            {todayColIndex !== null && (
              <div
                className="week-grid__today-col"
                data-testid="week-today-column"
                style={{ gridColumn: todayColIndex, gridRow: "1 / -1" }}
              />
            )}
            {weekRows.map((row) => {
              if (row.kind === "break") {
                return (
                  <div
                    key={row.id}
                    className="week-grid__break-row"
                    style={{ gridRow: row.gridRow }}
                  >
                    {!isEmpty && <span>{row.label}</span>}
                  </div>
                );
              }
              const isLastSection =
                row.section === sections[sections.length - 1];
              const isBeforeBreak =
                (morningSections > 0 && row.section === morningSections) ||
                (afternoonSections > 0 &&
                  row.section === morningSections + afternoonSections);
              const showRowRule =
                row.section % 2 === 0 && !isBeforeBreak && !isLastSection;

              return weekDays.map((day, colIdx) => (
                <div
                  key={`${day.iso}-${row.section}`}
                  className={`week-grid__cell ${showRowRule ? "is-pair-end" : ""}`}
                  style={{ gridColumn: colIdx + 1, gridRow: row.gridRow }}
                />
              ));
            })}
          </div>

          {/* 跨周极淡水平辅助线（置于课程卡片下方，不遮挡非今日课程文字） */}
          {todayColIndex !== null && currentTimePosition && (
            <div
              className="week-grid__now-guide"
              aria-hidden="true"
              style={{ top: currentTimePosition.topCss }}
            />
          )}

          {/* 独立课程覆盖层：按节次映射到真实网格行，兼容跨午休/晚休与冲突并排 */}
          <div className="week-grid__courses" data-testid="week-grid-courses">
            {blocks.map((block) => {
              const colIndex = weekdayColumnMap.get(block.weekday);
              if (!colIndex) return null;

              const span = Math.max(
                1,
                block.endSection - block.startSection + 1
              );
              const rowStart =
                sectionRowMap.get(block.startSection) ?? block.startSection;
              const rowEnd =
                (sectionRowMap.get(block.endSection) ?? block.endSection) + 1;
              const { course: primary, isCurrentWeek } = block.primary;
              const extraCount = block.items.length - 1;
              const locationText = formatCompactLocation(
                primary,
                omitCampusPrefix
              );
              const tooltip = block.items
                .map((entry) => formatCourseTooltip(entry.course))
                .join("\n");
              const colorIndex = resolveCourseColorIndex(
                primary.name,
                courseColorMap
              );
              const isSplit = block.laneCount > 1;
              const isLiveBlock =
                hasTodayInWeek &&
                liveCourseId !== null &&
                block.weekday === todayWeekday &&
                block.items.some((entry) => entry.course.id === liveCourseId);

              const splitStyle: CSSProperties = isSplit
                ? {
                    width: `calc((100% - 6px) / ${block.laneCount})`,
                    marginLeft:
                      block.laneIndex === 0
                        ? "2px"
                        : `calc(4px + (100% - 6px) * ${block.laneIndex} / ${block.laneCount})`,
                    marginRight: "0px",
                  }
                : {};

              const showBottom =
                (span >= 2 && Boolean(locationText)) ||
                extraCount > 0 ||
                !isCurrentWeek;

              return (
                <button
                  key={block.key}
                  type="button"
                  className={[
                    "week-grid__course",
                    span === 1 ? "is-compact" : "",
                    isSplit ? "is-split" : "",
                    !isCurrentWeek ? "is-non-current" : "",
                    isLiveBlock ? "is-live" : "",
                  ]
                    .filter(Boolean)
                    .join(" ")}
                  title={tooltip}
                  onClick={() => onOpenDetail(block.clusterCourses)}
                  data-testid="week-course-card"
                  data-course-color={colorIndex}
                  data-live={isLiveBlock ? "true" : undefined}
                  style={{
                    gridColumn: `${colIndex} / span 1`,
                    gridRow: `${rowStart} / ${rowEnd}`,
                    ...splitStyle,
                  }}
                >
                  <span className="week-grid__course-bar" aria-hidden="true" />
                  {isLiveBlock && (
                    <span
                      className="week-grid__live-dot"
                      aria-label="正在上课"
                    />
                  )}
                  <div className="week-grid__course-name">{primary.name}</div>
                  {showBottom && (
                    <div className="week-grid__course-foot">
                      {span >= 2 && locationText && (
                        <div className="week-grid__course-meta">
                          {locationText}
                        </div>
                      )}
                      {(extraCount > 0 || !isCurrentWeek) && (
                        <div className="week-grid__course-badges">
                          {!isCurrentWeek && (
                            <span className="week-grid__course-tag">非本周</span>
                          )}
                          {extraCount > 0 && (
                            <span className="week-grid__course-stack tabular">
                              +{extraCount}
                            </span>
                          )}
                        </div>
                      )}
                    </div>
                  )}
                </button>
              );
            })}
          </div>

          {/* 今日列当前时间指示条（置于今日列课程之上，精确映射当前节次/午晚休进度） */}
          {todayColIndex !== null && currentTimePosition && (
            <div
              className="week-grid__now-line"
              aria-hidden="true"
              data-testid="week-current-time-line"
              style={{
                top: currentTimePosition.topCss,
                left: `calc(${todayColIndex - 1} * 100% / var(--week-columns))`,
                width: `calc(100% / var(--week-columns))`,
              }}
            >
              <span className="week-grid__now-dot" />
            </div>
          )}

          {isEmpty && (
            <div
              className="schedule-empty-mist"
              data-testid={
                hasAnyCourses
                  ? "schedule-empty-week-banner"
                  : "schedule-empty-banner"
              }
            >
              <div className="schedule-empty-mist__content">
                <span className="schedule-empty-mist__icon" aria-hidden="true">
                  {hasAnyCourses ? (
                    <CalendarDays size={18} strokeWidth={1.8} />
                  ) : (
                    <KeyRound size={18} strokeWidth={1.8} />
                  )}
                </span>
                <p className="schedule-empty-mist__title">
                  {hasAnyCourses ? "本周暂无排课" : "暂无课表数据"}
                </p>
                <p className="schedule-empty-mist__desc">
                  {hasAnyCourses
                    ? "可切换周次查看，或调整非本周课程显示"
                    : emptyHint ?? "授权智慧门户自动导入本学期排课"}
                </p>
                <div className="schedule-empty-mist__actions">
                  {hasAnyCourses ? (
                    <button
                      type="button"
                      className="empty-state__btn empty-state__btn--primary has-chevron"
                      onClick={onOpenScheduleEditor}
                    >
                      <span>课表设置</span>
                      <ChevronRight
                        size={14}
                        strokeWidth={2}
                        className="empty-state__btn-chevron"
                        aria-hidden="true"
                      />
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="empty-state__btn empty-state__btn--primary has-chevron"
                      onClick={emptyHint ? onOpenScheduleEditor : onOpenAccountCenter}
                      data-testid="schedule-empty-login-btn"
                    >
                      <span>{emptyHint ? "课程管理" : "去授权"}</span>
                      <ChevronRight
                        size={14}
                        strokeWidth={2}
                        className="empty-state__btn-chevron"
                        aria-hidden="true"
                      />
                    </button>
                  )}
                </div>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
});

interface DayListViewProps {
  periodTimeMap: Map<number, PeriodTimeSlot>;
  courses: DecoratedCourse[];
  courseColorMap: ReadonlyMap<string, CourseColorIndex>;
  upcomingDay: UpcomingCourseDay | null;
  hasAnyCourses: boolean;
  omitCampusPrefix: boolean;
  loading: boolean;
  isViewingToday: boolean;
  liveState: ScheduleLiveState;
  coursePhaseMap: Map<string, CourseLivePhase>;
  onOpenDetail: (item: DecoratedCourse) => void;
  onSelectDate: (date: Date) => void;
  onOpenScheduleEditor: () => void;
}

const DayListView = memo(function DayListView({
  periodTimeMap,
  courses,
  courseColorMap,
  upcomingDay,
  hasAnyCourses,
  omitCampusPrefix,
  loading,
  isViewingToday,
  liveState,
  coursePhaseMap,
  onOpenDetail,
  onSelectDate,
  onOpenScheduleEditor,
}: DayListViewProps) {
  const isEmpty = !loading && courses.length === 0;
  const firstUpcomingCourse = upcomingDay?.courses[0]?.course ?? null;
  const firstUpcomingStart = firstUpcomingCourse
    ? (periodTimeMap.get(firstUpcomingCourse.startSection)?.startTime ??
      `第${firstUpcomingCourse.startSection}节`)
    : null;
  const firstUpcomingLocation = firstUpcomingCourse
    ? formatCompactLocation(firstUpcomingCourse, omitCampusPrefix)
    : "";

  return (
    <div className="day-list">
      {isEmpty ? (
        <div className="day-list__empty-quiet">
          <p className="day-list__empty-title">
            {hasAnyCourses ? "当日无排课" : "当日暂无课程占位"}
          </p>
          <p className="day-list__empty-desc">
            {hasAnyCourses
              ? "左右滑动上方日期查看其它日程"
              : "可在课程管理中同步或手动添加课程"}
          </p>
          {!hasAnyCourses && (
            <button
              type="button"
              className="day-list__empty-link"
              onClick={onOpenScheduleEditor}
            >
              <span>管理课表</span>
              <ChevronRight size={13} strokeWidth={1.9} aria-hidden="true" />
            </button>
          )}
        </div>
      ) : (
        <div className="day-list__cards">
          {courses.map((entry) => {
            const { course, isCurrentWeek } = entry;
            const timeRange = formatSectionTimeRange(
              course.startSection,
              course.endSection,
              periodTimeMap
            );
            const timeDisplay =
              timeRange ?? `第 ${course.startSection}-${course.endSection} 节`;
            const locationText = formatCompactLocation(course, omitCampusPrefix);
            const colorIndex = resolveCourseColorIndex(
              course.name,
              courseColorMap
            );
            const phase =
              isViewingToday && isCurrentWeek
                ? coursePhaseMap.get(course.id)
                : undefined;

            const isActivePrimary =
              phase === "in_class" &&
              liveState.kind === "in_class" &&
              liveState.course.id === course.id;
            const isNextPrimary =
              isViewingToday &&
              isCurrentWeek &&
              liveState.kind === "between_classes" &&
              liveState.nextCourse.id === course.id;
            const isSameCourseBreak =
              isNextPrimary && liveState.isSameCourseBreak;
            const isPast = phase === "past";

            const totalSections = Math.max(
              1,
              course.endSection - course.startSection + 1
            );
            const showProgressBar = isActivePrimary || isSameCourseBreak;

            let progressSegments: number[] = [];
            let progressValueNow = 0;
            if (isActivePrimary) {
              progressValueNow = liveState.progressPercent;
              if (totalSections > 1 && liveState.activeSection !== null) {
                progressSegments = Array.from(
                  { length: totalSections },
                  (_, idx) => {
                    const sec = course.startSection + idx;
                    if (sec < liveState.activeSection!) return 100;
                    if (sec === liveState.activeSection!) {
                      return liveState.progressWidthPercent;
                    }
                    return 0;
                  }
                );
              } else {
                progressSegments = [liveState.progressWidthPercent];
              }
            } else if (isSameCourseBreak) {
              const nextSec = liveState.nextSection;
              if (totalSections > 1 && nextSec !== null) {
                const doneCount = Math.max(
                  0,
                  Math.min(totalSections, nextSec - course.startSection)
                );
                progressValueNow = Math.round((doneCount / totalSections) * 100);
                progressSegments = Array.from(
                  { length: totalSections },
                  (_, idx) => (course.startSection + idx < nextSec ? 100 : 0)
                );
              }
            }

            let rightStatusText: string | null = null;
            if (isActivePrimary) {
              const duration = formatLiveDuration(liveState.remainingMs);
              rightStatusText =
                totalSections > 1 && liveState.activeSection !== null
                  ? `本节剩 ${duration}`
                  : `剩 ${duration}`;
            } else if (isNextPrimary) {
              const duration = formatLiveDuration(liveState.remainingMs);
              rightStatusText = isSameCourseBreak
                ? `${duration}后继续`
                : `${duration}后上课`;
            }

            return (
              <button
                key={course.id}
                type="button"
                className={[
                  "day-card",
                  !isCurrentWeek ? "is-non-current" : "",
                  isActivePrimary || isSameCourseBreak ? "is-live" : "",
                  isNextPrimary && !isSameCourseBreak ? "is-next" : "",
                  isPast ? "is-past" : "",
                ]
                  .filter(Boolean)
                  .join(" ")}
                onClick={() => onOpenDetail(entry)}
                data-testid="day-course-card"
                data-course-color={colorIndex}
                data-phase={phase}
              >
                <div className="day-card__top">
                  <div className="day-card__top-left">
                    {isActivePrimary && (
                      <span className="day-card__live-state">
                        <span
                          className="schedule-live-dot schedule-live-dot--course"
                          aria-hidden="true"
                        />
                        <span>上课中</span>
                      </span>
                    )}
                    {isSameCourseBreak && (
                      <span className="day-card__live-state">课间</span>
                    )}
                    <span className="day-card__time tabular">{timeDisplay}</span>
                  </div>

                  {rightStatusText ? (
                    <span
                      className={`day-card__countdown tabular ${isActivePrimary ? "is-active" : ""}`}
                      data-testid="day-course-live-countdown"
                    >
                      {rightStatusText}
                    </span>
                  ) : !isCurrentWeek ? (
                    <span className="day-card__muted-state">非本周</span>
                  ) : isPast ? (
                    <span className="day-card__muted-state">已结束</span>
                  ) : null}
                </div>

                <div className="day-card__name">{course.name}</div>

                <div className="day-card__meta">
                  <span>{locationText || "地点未填写"}</span>
                  {course.teacher && (
                    <>
                      <span className="day-card__dot" aria-hidden="true">
                        ·
                      </span>
                      <span>{course.teacher}</span>
                    </>
                  )}
                </div>

                {showProgressBar && progressSegments.length > 0 && (
                  <div
                    className="day-card__progress"
                    role="progressbar"
                    aria-label={`${course.name} 上课进度`}
                    aria-valuenow={progressValueNow}
                    aria-valuemin={0}
                    aria-valuemax={100}
                    data-testid="day-course-live-progress"
                  >
                    {progressSegments.map((widthPercent, idx) => (
                      <span key={idx} className="day-card__progress-seg">
                        <span
                          className="day-card__progress-fill"
                          style={{ width: `${widthPercent}%` }}
                        />
                      </span>
                    ))}
                  </div>
                )}
              </button>
            );
          })}
        </div>
      )}

      {upcomingDay && firstUpcomingCourse && (
        <button
          type="button"
          className="day-upcoming-bar"
          onClick={() => onSelectDate(upcomingDay.date)}
          data-testid="day-upcoming-preview"
        >
          <span className="day-upcoming-bar__lead">
            {getCompactUpcomingLead(upcomingDay)}
          </span>
          <span className="day-upcoming-bar__summary">
            <span className="day-upcoming-bar__time tabular">
              {firstUpcomingStart}
            </span>
            <span className="day-upcoming-bar__name">
              {firstUpcomingCourse.name}
            </span>
            {firstUpcomingLocation && (
              <span className="day-upcoming-bar__loc">
                · {firstUpcomingLocation}
              </span>
            )}
          </span>
          <span className="day-upcoming-bar__tail">
            {upcomingDay.courses.length > 1 && (
              <span className="day-upcoming-bar__count tabular">
                共 {upcomingDay.courses.length} 门
              </span>
            )}
            <ChevronRight size={14} strokeWidth={1.9} aria-hidden="true" />
          </span>
        </button>
      )}
    </div>
  );
});

interface MonthMatrixViewProps {
  monthGrid: ReturnType<typeof getMonthGrid>;
  weekStartDay: WeekStartDay;
  selectedIso: string;
  courses: CourseItem[];
  semesterStartDate: string | null;
  currentWeek: number | null;
  today: Date;
  onSelectDate: (date: Date) => void;
}

const MonthMatrixView = memo(function MonthMatrixView({
  monthGrid,
  weekStartDay,
  selectedIso,
  courses,
  semesterStartDate,
  currentWeek,
  today,
  onSelectDate,
}: MonthMatrixViewProps) {
  const weekdayHeaders = getWeekdayShortLabels(weekStartDay);

  return (
    <div className="month-matrix">
      <div className="month-matrix__weekdays">
        {weekdayHeaders.map((label) => (
          <div key={label} className="month-matrix__weekday">
            {label}
          </div>
        ))}
      </div>

      <div className="month-matrix__grid">
        {monthGrid.map((cell) => {
          const cellWeek = resolveWeekForDate(
            cell.date,
            semesterStartDate,
            currentWeek,
            today,
            weekStartDay
          );
          const weekCourses = filterCoursesByWeek(courses, cellWeek);
          const count = weekCourses.filter(
            (c) => c.weekday === cell.weekday
          ).length;
          const isSelected = cell.iso === selectedIso;
          return (
            <button
              key={cell.iso}
              type="button"
              className={`month-matrix__cell ${!cell.isCurrentMonth ? "is-outside" : ""} ${cell.isToday ? "is-today" : ""} ${isSelected ? "is-selected" : ""} ${count > 0 ? "has-courses" : ""}`}
              onClick={() => onSelectDate(cell.date)}
            >
              <span className="month-matrix__day tabular">{cell.day}</span>
              <span className="month-matrix__indicator tabular">
                {count > 0 ? `${count} 门` : ""}
              </span>
            </button>
          );
        })}
      </div>
    </div>
  );
});
