import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
} from "react";
import {
  AlertCircle,
  CalendarDays,
  ChevronLeft,
  ChevronRight,
  Clock,
  KeyRound,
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
import { getCourseColorIndex } from "./courseColor";
import { CourseDetailSheet } from "./CourseDetailSheet";
import {
  WEEKDAY_SHORT_LABELS,
  addDays,
  addMonths,
  buildWeekCourseBlocks,
  filterCoursesByWeek,
  findNextCourseDay,
  formatSectionTimeRange,
  formatWeekStatusLabel,
  getMonthGrid,
  getNextScheduleView,
  getScheduleViewLabel,
  getSlidingDateRange,
  getWeekDays,
  getWeekdayMondayFirst,
  getWeekdayShortLabels,
  isCourseActiveInWeek,
  isSameDay,
  normalizeDate,
  resolveWeekForDate,
  toIsoDate,
  type DecoratedCourse,
  type UpcomingCourseDay,
} from "./dateUtils";
import {
  computeScheduleLiveStatus,
  formatLiveDuration,
  type CourseLivePhase,
  type ScheduleLiveState,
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

function formatCompactLocation(
  course: CourseItem,
  omitCampusPrefix: boolean
): string {
  if (omitCampusPrefix && course.location) {
    return course.location;
  }
  return [course.campus, course.location].filter(Boolean).join(" ");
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
  const previousToday = useRef(today);
  useEffect(() => {
    const prev = previousToday.current;
    previousToday.current = today;
    setSelectedDate((selected) => isSameDay(selected, prev) ? today : selected);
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
  const hasSnapshotRef = useRef(fetchedSnapshot !== null);

  useEffect(() => {
    setViewMode(viewport === "desktop" ? "week" : "day");
  }, [viewport]);

  const cacheVersion = useSnapshotGeneration("schedule.snapshot");
  const anchorIso = toIsoDate(selectedDate);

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
    return () => { active = false; };
  }, [viewMode, anchorIso, refreshKey, snapshotOverride, reloadTick, cacheVersion]);

  const snapshot =
    snapshotOverride !== undefined ? snapshotOverride : fetchedSnapshot;

  useEffect(() => {
    if (viewMode !== "day" || !dateStripRef.current) return;
    const activeButton = dateStripRef.current.querySelector<HTMLButtonElement>(
      `[data-date="${anchorIso}"]`
    );
    if (activeButton && typeof activeButton.scrollIntoView === "function") {
      activeButton.scrollIntoView({
        behavior: "smooth",
        block: "nearest",
        inline: "center",
      });
    }
  }, [viewMode, anchorIso]);

  const courses = snapshot?.courses ?? [];
  // 读取失败时是否仍有可展示的课表数据（缓存快照中有课程）
  const hasScheduleData = courses.length > 0;
  // 失败且没有任何可展示课表数据：显示独立错误态，替代「暂无课表数据」空态与视图内容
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

  // 全部课程处于同一校区时，课表卡片内省去重复的“北校区”前缀，详情抽屉仍保留完整校区
  const omitCampusPrefix = useMemo(() => {
    const campuses = new Set<string>();
    for (const c of courses) {
      const trimmed = c.campus?.trim();
      if (trimmed) campuses.add(trimmed);
    }
    return campuses.size <= 1;
  }, [courses]);

  const weekDays = useMemo(
    () => getWeekDays(selectedDate, today, weekStartDay, showWeekend),
    [selectedDate, today, weekStartDay, showWeekend]
  );
  const slidingDays = useMemo(
    () => getSlidingDateRange(selectedDate, 14, today),
    [selectedDate, today]
  );
  const monthGrid = useMemo(
    () => getMonthGrid(selectedDate, today, weekStartDay),
    [selectedDate, today, weekStartDay]
  );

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

  const nextInterval = liveResult.needsSecondTick
    ? 1_000
    : liveResult.state.kind === "between_classes" ? 30_000 : "midnight";
  useEffect(() => {
    setClockInterval(nextInterval);
  }, [nextInterval]);

  const liveCourseId =
    liveResult.state.kind === "in_class" ? liveResult.state.course.id : null;

  const handleSelectDayAndOpenDayView = useCallback((date: Date) => {
    setSelectedDate(date);
    setViewMode("day");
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
  const isViewingTodayInClassDay =
    viewMode === "day" &&
    isViewingToday &&
    liveResult.state.kind === "in_class";
  const showNoCourseSetupBanner =
    !showLoadFailure &&
    !loading &&
    !hasScheduleData &&
    viewMode !== "week";
  const showTopLiveBanner =
    !showNoCourseSetupBanner &&
    !loading &&
    (liveResult.state.kind === "missing_period_times" ||
      liveResult.state.kind === "between_classes" ||
      (liveResult.state.kind === "in_class" && !isViewingTodayInClassDay));

  const upcomingDay = useMemo(() => {
    if (
      viewMode !== "day" ||
      loading ||
      courses.length === 0 ||
      dayCourses.length > 1
    ) {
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
    viewMode,
    loading,
    courses,
    dayCourses.length,
    selectedDate,
    snapshot?.semesterStartDate,
    snapshot?.currentWeek,
    snapshot?.totalWeeks,
    today,
    weekStartDay,
  ]);

  const nextView = getNextScheduleView(viewMode);
  const weekStatusText = formatWeekStatusLabel(
    displayWeek,
    snapshot?.totalWeeks ?? null
  );

  const handleCycleView = () => {
    setViewMode(nextView);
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
    setSelectedDate(today);
  };

  const headerTitle =
    viewMode === "day"
      ? `${selectedDate.getMonth() + 1}月${selectedDate.getDate()}日`
      : `${selectedDate.getFullYear()}年${selectedDate.getMonth() + 1}月`;

  const headerMeta =
    viewMode === "day"
      ? `周${WEEKDAY_SHORT_LABELS[selectedWeekday - 1]} ${weekStatusText}`
      : weekStatusText;

  const showTodayButton = !isSameDay(selectedDate, today);

  return (
    <section
      className="schedule-board"
      aria-label="课程表"
      style={
        {
          "--schedule-sections": maxSections,
          "--week-columns": weekDays.length,
        } as CSSProperties
      }
    >
      <header className="schedule-board__header">
        <div className="schedule-board__title-group">
          <h1 className="schedule-board__title tabular">{headerTitle}</h1>
          <span className="schedule-board__meta tabular">{headerMeta}</span>
        </div>

        <div className="schedule-board__actions">
          <div className="schedule-board__pager" aria-label="切换日期范围">
            <button
              type="button"
              className="schedule-board__icon-btn"
              onClick={() => handleShiftPeriod(-1)}
              aria-label="上一周期"
            >
              <ChevronLeft size={16} strokeWidth={1.8} />
            </button>
            {showTodayButton && (
              <button
                type="button"
                className="schedule-board__today-btn"
                onClick={handleResetToday}
              >
                今天
              </button>
            )}
            <button
              type="button"
              className="schedule-board__icon-btn"
              onClick={() => handleShiftPeriod(1)}
              aria-label="下一周期"
            >
              <ChevronRight size={16} strokeWidth={1.8} />
            </button>
          </div>

          <button
            type="button"
            className="schedule-board__view-switch"
            onClick={handleCycleView}
            data-testid="schedule-view-switch"
            aria-label={`当前为${getScheduleViewLabel(viewMode)}，点击切换至${getScheduleViewLabel(nextView)}`}
          >
            {getScheduleViewLabel(viewMode)}
          </button>
        </div>
      </header>

      {/* 日视图顶部滑动日期条：严格保持原结构与滚动行为不变 */}
      {viewMode === "day" && (
        <div
          ref={dateStripRef}
          className="schedule-date-strip"
          role="listbox"
          aria-label="滑动选择日期"
          data-testid="schedule-date-strip"
        >
          {slidingDays.map((cell) => {
            const selected = cell.iso === anchorIso;
            return (
              <button
                key={cell.iso}
                type="button"
                role="option"
                aria-selected={selected}
                data-date={cell.iso}
                className={`schedule-date-pill ${selected ? "is-selected" : ""} ${cell.isToday ? "is-today" : ""}`}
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
                授权智慧门户同步教务课表
              </span>
            </span>
          </div>
          <button
            type="button"
            className="schedule-live-banner__setup-btn"
            onClick={onOpenAccountCenter}
            data-testid="schedule-empty-login-btn"
          >
            <span>去授权</span>
            <ChevronRight size={14} strokeWidth={1.9} aria-hidden="true" />
          </button>
        </div>
      ) : (
        showTopLiveBanner && (
          <ScheduleLiveBanner
            state={liveResult.state}
            omitCampusPrefix={omitCampusPrefix}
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
          className="schedule-board__viewport"
          data-view-mode={viewMode}
          data-testid="schedule-viewport"
        >
          {viewMode === "week" && (
            <WeekGridView
              weekDays={weekDays}
              sections={sections}
              morningSections={morningSections}
              afternoonSections={afternoonSections}
              periodTimeMap={periodTimeMap}
              courses={visibleDecoratedCourses}
              hasAnyCourses={courses.length > 0}
              omitCampusPrefix={omitCampusPrefix}
              loading={loading}
              liveCourseId={liveCourseId}
              todayWeekday={todayWeekday}
              onSelectDay={handleSelectDayAndOpenDayView}
              onOpenDetail={handleOpenDetailItems}
              onOpenAccountCenter={onOpenAccountCenter}
              onOpenScheduleEditor={onOpenScheduleEditor}
            />
          )}

          {viewMode === "day" && (
            <DayListView
              periodTimeMap={periodTimeMap}
              courses={dayCourses}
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
      )}

      <footer className="schedule-board__footer">
        <button
          type="button"
          className="schedule-board__footer-link"
          onClick={onOpenScheduleEditor}
        >
          课表与学期设置
        </button>
      </footer>

      <CourseDetailSheet
        open={detailItems !== null}
        items={detailItems ?? EMPTY_DETAIL_ITEMS}
        periodTimeMap={periodTimeMap}
        showWeekBadge={displayWeek !== null}
        onClose={handleCloseDetail}
      />
    </section>
  );
}

interface ScheduleLiveBannerProps {
  state: ScheduleLiveState;
  omitCampusPrefix: boolean;
  onOpenCourse: (item: DecoratedCourse) => void;
  onOpenScheduleEditor: () => void;
}

function ScheduleLiveBanner({
  state,
  omitCampusPrefix,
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
          <span>设置作息时间后，可显示上课进度与下节课倒计时</span>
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
    const metaParts = [
      locationText || null,
      state.fullSectionLabel,
      state.timeRangeLabel,
      state.concurrentCount > 1 ? `等 ${state.concurrentCount} 门` : null,
    ].filter(Boolean);

    return (
      <button
        type="button"
        className="schedule-live-banner schedule-live-banner--in-class"
        onClick={() => onOpenCourse(state.decorated)}
        data-testid="schedule-live-banner"
        data-live-kind="in_class"
      >
        <div className="schedule-live-banner__top">
          <div className="schedule-live-banner__lead">
            <span className="schedule-live-dot" aria-hidden="true" />
            <span className="schedule-live-pill">上课中</span>
            <span className="schedule-live-banner__title">
              {state.course.name}
            </span>
          </div>
          <span
            className="schedule-live-banner__countdown tabular"
            data-testid="schedule-live-countdown"
          >
            距下课 {formatLiveDuration(state.remainingMs)}
          </span>
        </div>

        <div className="schedule-live-banner__sub">
          <span className="schedule-live-banner__meta tabular">
            {metaParts.join(" · ")}
          </span>
          <span className="schedule-live-banner__percent tabular">
            {state.progressPercent}%
          </span>
        </div>

        <div
          className="schedule-live-progress"
          role="progressbar"
          aria-label={`${state.course.name} 上课进度`}
          aria-valuenow={state.progressPercent}
          aria-valuemin={0}
          aria-valuemax={100}
        >
          <div
            className="schedule-live-progress__fill"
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
    const leadLabel = state.isSameCourseBreak
      ? "课间休息"
      : state.isIntermission
        ? "下课中"
        : "即将上课";
    const subPrefix = state.isSameCourseBreak ? "下节继续：" : "下一节：";

    return (
      <button
        type="button"
        className="schedule-live-banner schedule-live-banner--between"
        onClick={() => onOpenCourse(state.decorated)}
        data-testid="schedule-live-banner"
        data-live-kind="between_classes"
      >
        <div className="schedule-live-banner__top">
          <div className="schedule-live-banner__lead">
            <Clock
              size={13}
              strokeWidth={2}
              className="schedule-live-banner__icon"
              aria-hidden="true"
            />
            <span className="schedule-live-pill schedule-live-pill--subtle">
              {leadLabel}
            </span>
            <span
              className="schedule-live-banner__countdown tabular"
              data-testid="schedule-live-countdown"
            >
              距下节课 {formatLiveDuration(state.remainingMs)}
            </span>
          </div>
          <span className="schedule-live-banner__time tabular">
            {state.startTimeLabel} · {state.compactSectionLabel}
          </span>
        </div>

        <div className="schedule-live-banner__sub">
          <span className="schedule-live-banner__meta">
            {subPrefix}
            <strong className="schedule-live-banner__course-inline">
              {state.nextCourse.name}
            </strong>
            {locationText ? ` · ${locationText}` : ""}
          </span>
        </div>
      </button>
    );
  }

  return null;
}

interface WeekGridViewProps {
  weekDays: ReturnType<typeof getWeekDays>;
  sections: number[];
  morningSections: number;
  afternoonSections: number;
  periodTimeMap: Map<number, PeriodTimeSlot>;
  courses: DecoratedCourse[];
  hasAnyCourses: boolean;
  omitCampusPrefix: boolean;
  loading: boolean;
  liveCourseId: string | null;
  todayWeekday: number;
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
  morningSections,
  afternoonSections,
  periodTimeMap,
  courses,
  hasAnyCourses,
  omitCampusPrefix,
  loading,
  liveCourseId,
  todayWeekday,
  onSelectDay,
  onOpenDetail,
  onOpenAccountCenter,
  onOpenScheduleEditor,
}: WeekGridViewProps) {
  const hasTodayInWeek = useMemo(
    () => weekDays.some((day) => day.isToday),
    [weekDays]
  );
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

  const dividerAfterMorning = morningSections > 0 ? morningSections : -1;
  const dividerAfterAfternoon =
    afternoonSections > 0 ? morningSections + afternoonSections : -1;

  return (
    <div
      className={`week-grid ${weekDays.length <= 5 ? "week-grid--5col" : "week-grid--7col"}`}
    >
      <div className="week-grid__header">
        <div className="week-grid__corner">节</div>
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
          {sections.map((section) => {
            const slot = periodTimeMap.get(section);
            const isPeriodBoundary =
              section === dividerAfterMorning ||
              section === dividerAfterAfternoon;
            return (
              <div
                key={section}
                className={`week-grid__section-label tabular ${isPeriodBoundary ? "is-period-boundary" : ""}`}
              >
                <span>{section}</span>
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
          {/* 独立背景网格层：与左侧节次行严格 1:1 对齐，不受课程卡片影响 */}
          <div
            className="week-grid__backdrop"
            aria-hidden="true"
            data-testid="week-grid-backdrop"
          >
            {sections.map((section) => {
              const isPeriodBoundary =
                section === dividerAfterMorning ||
                section === dividerAfterAfternoon;
              return weekDays.map((day) => (
                <div
                  key={`${day.iso}-${section}`}
                  className={`week-grid__cell ${isPeriodBoundary ? "is-period-boundary" : ""}`}
                />
              ));
            })}
          </div>

          {/* 独立课程覆盖层：按列映射与冲突并排子列定位，彻底避免部分重叠互相压盖 */}
          <div className="week-grid__courses" data-testid="week-grid-courses">
            {blocks.map((block) => {
              const colIndex = weekdayColumnMap.get(block.weekday);
              if (!colIndex) return null;

              const span = Math.max(
                1,
                block.endSection - block.startSection + 1
              );
              const { course: primary, isCurrentWeek } = block.primary;
              const extraCount = block.items.length - 1;
              const locationText = formatCompactLocation(
                primary,
                omitCampusPrefix
              );
              const tooltip = block.items
                .map((entry) => formatCourseTooltip(entry.course))
                .join("\n");
              const colorIndex = getCourseColorIndex(primary.name);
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
                    gridRow: `${block.startSection} / span ${span}`,
                    ...splitStyle,
                  }}
                >
                  {isLiveBlock && (
                    <span
                      className="week-grid__live-dot"
                      aria-label="正在上课"
                    />
                  )}
                  <div className="week-grid__course-name">{primary.name}</div>
                  {span >= 2 && locationText && (
                    <div className="week-grid__course-meta">
                      @{locationText}
                    </div>
                  )}
                  {(extraCount > 0 || !isCurrentWeek) && (
                    <div className="week-grid__course-foot">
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
                </button>
              );
            })}
          </div>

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
                    : "授权智慧门户自动导入本学期排课"}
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
                      onClick={onOpenAccountCenter}
                      data-testid="schedule-empty-login-btn"
                    >
                      <span>去授权</span>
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

const UPCOMING_PREVIEW_LIMIT = 2;

const DayListView = memo(function DayListView({
  periodTimeMap,
  courses,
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
  const showUpcomingSection = !loading && hasAnyCourses && courses.length <= 1;

  return (
    <div className="day-list">
      {isEmpty ? (
        <div className="day-list__empty-quiet">
          <p className="day-list__empty-title">
            {hasAnyCourses ? "当日无排课" : "当日暂无课程占位"}
          </p>
          <p className="day-list__empty-desc">
            {hasAnyCourses
              ? "左右滑动上方日期切换查看其它日期。"
              : "可在上方授权同步，或手动配置本地课表。"}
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
            const colorIndex = getCourseColorIndex(course.name);
            const phase =
              isViewingToday && isCurrentWeek
                ? coursePhaseMap.get(course.id)
                : undefined;
            const isActivePrimary =
              phase === "in_class" &&
              liveState.kind === "in_class" &&
              liveState.course.id === course.id;
            const isPast = phase === "past";
            const isNext = phase === "next";

            return (
              <button
                key={course.id}
                type="button"
                className={[
                  "day-card",
                  !isCurrentWeek ? "is-non-current" : "",
                  phase === "in_class" ? "is-live" : "",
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
                    {phase === "in_class" && (
                      <span className="day-card__live-badge">
                        <span
                          className="schedule-live-dot schedule-live-dot--inverted"
                          aria-hidden="true"
                        />
                        <span>上课中</span>
                      </span>
                    )}
                    <span className="day-card__time tabular">
                      {isActivePrimary ? liveState.timeRangeLabel : timeDisplay}
                    </span>
                  </div>

                  {isActivePrimary ? (
                    <span
                      className="day-card__live-countdown tabular"
                      data-testid="day-course-live-countdown"
                    >
                      距下课 {formatLiveDuration(liveState.remainingMs)}
                    </span>
                  ) : !isCurrentWeek ? (
                    <span className="day-card__tag">非本周</span>
                  ) : isNext ? (
                    <span className="day-card__tag day-card__tag--next">
                      下一节
                    </span>
                  ) : isPast ? (
                    <span className="day-card__tag">已结束</span>
                  ) : null}
                </div>

                <div className="day-card__name">{course.name}</div>

                <div className="day-card__meta">
                  <span>{locationText || "地点未填写"}</span>
                  {isActivePrimary &&
                    course.endSection > course.startSection && (
                      <>
                        <span className="day-card__dot" aria-hidden="true">
                          ·
                        </span>
                        <span className="tabular">
                          {liveState.fullSectionLabel}
                        </span>
                      </>
                    )}
                  {course.teacher && (
                    <>
                      <span className="day-card__dot" aria-hidden="true">
                        ·
                      </span>
                      <span>{course.teacher}</span>
                    </>
                  )}
                </div>

                {isActivePrimary && (
                  <div
                    className="day-card__live-progress"
                    data-testid="day-course-live-progress"
                  >
                    <div
                      className="schedule-live-progress"
                      role="progressbar"
                      aria-label={`${course.name} 上课进度`}
                      aria-valuenow={liveState.progressPercent}
                      aria-valuemin={0}
                      aria-valuemax={100}
                    >
                      <div
                        className="schedule-live-progress__fill"
                        style={{ width: `${liveState.progressWidthPercent}%` }}
                      />
                    </div>
                    <span className="day-card__live-percent tabular">
                      {liveState.progressPercent}%
                    </span>
                  </div>
                )}
              </button>
            );
          })}
        </div>
      )}

      {showUpcomingSection &&
        (upcomingDay ? (
          <div className="day-upcoming" data-testid="day-upcoming-preview">
            <div className="day-upcoming__header">
              <div className="day-upcoming__heading">
                <span className="day-upcoming__title">
                  {upcomingDay.heading} · {upcomingDay.dayLabel}
                </span>
                <span className="day-upcoming__count tabular">
                  {upcomingDay.courses.length} 门
                </span>
              </div>
              <button
                type="button"
                className="day-upcoming__jump"
                onClick={() => onSelectDate(upcomingDay.date)}
                data-testid="day-upcoming-jump"
              >
                <span>查看该日</span>
                <ChevronRight size={14} strokeWidth={1.8} aria-hidden="true" />
              </button>
            </div>

            <div className="day-upcoming__list">
              {upcomingDay.courses
                .slice(0, UPCOMING_PREVIEW_LIMIT)
                .map(({ course }) => {
                  const timeRange = formatSectionTimeRange(
                    course.startSection,
                    course.endSection,
                    periodTimeMap
                  );
                  const timeDisplay =
                    timeRange ??
                    `第 ${course.startSection}-${course.endSection} 节`;
                  const locationText = formatCompactLocation(
                    course,
                    omitCampusPrefix
                  );

                  return (
                    <button
                      key={`${upcomingDay.iso}-${course.id}`}
                      type="button"
                      className="day-upcoming__row"
                      onClick={() => onSelectDate(upcomingDay.date)}
                      data-testid="day-upcoming-row"
                    >
                      <span className="day-upcoming__time tabular">
                        {timeDisplay}
                      </span>
                      <span className="day-upcoming__name">{course.name}</span>
                      {locationText && (
                        <span className="day-upcoming__loc">
                          {locationText}
                        </span>
                      )}
                    </button>
                  );
                })}
            </div>

            {upcomingDay.courses.length > UPCOMING_PREVIEW_LIMIT && (
              <button
                type="button"
                className="day-upcoming__more"
                onClick={() => onSelectDate(upcomingDay.date)}
              >
                还有 {upcomingDay.courses.length - UPCOMING_PREVIEW_LIMIT} 门课程，点击查看全天
              </button>
            )}
          </div>
        ) : courses.length === 1 ? (
          <p className="day-list__summary-note">
            本日共 1 门课 · 近两周暂无后续排课
          </p>
        ) : null)}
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
              className={`month-matrix__cell ${!cell.isCurrentMonth ? "is-outside" : ""} ${cell.isToday ? "is-today" : ""} ${isSelected ? "is-selected" : ""}`}
              onClick={() => onSelectDate(cell.date)}
            >
              <span className="month-matrix__day tabular">{cell.day}</span>
              <span className="month-matrix__indicator tabular">
                {count > 0 ? `${count} 门` : "--"}
              </span>
            </button>
          );
        })}
      </div>
    </div>
  );
});
