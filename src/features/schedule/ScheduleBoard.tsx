import { useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { ChevronLeft, ChevronRight } from "lucide-react";
import type { ViewportMode } from "../../platform/viewport";
import { getScheduleSnapshot } from "./api";
import {
  WEEKDAY_SHORT_LABELS,
  addDays,
  addMonths,
  filterCoursesByWeek,
  formatWeekStatusLabel,
  getMonthGrid,
  getNextScheduleView,
  getScheduleViewLabel,
  getSlidingDateRange,
  getWeekDays,
  getWeekdayMondayFirst,
  isSameDay,
  normalizeDate,
  resolveWeekForDate,
  toIsoDate,
} from "./dateUtils";
import type {
  CourseItem,
  PeriodTimeSlot,
  ScheduleSnapshot,
  ScheduleViewMode,
} from "./types";
import "./ScheduleBoard.css";

interface ScheduleBoardProps {
  viewport: ViewportMode;
  onOpenAccountCenter: () => void;
  onOpenScheduleEditor: () => void;
}

const DEFAULT_SECTIONS = 12;

export function ScheduleBoard({
  viewport,
  onOpenAccountCenter,
  onOpenScheduleEditor,
}: ScheduleBoardProps) {
  const [viewMode, setViewMode] = useState<ScheduleViewMode>(() =>
    viewport === "desktop" ? "week" : "day"
  );
  const [selectedDate, setSelectedDate] = useState<Date>(() => normalizeDate(new Date()));
  const [snapshot, setSnapshot] = useState<ScheduleSnapshot | null>(null);
  const [loading, setLoading] = useState(true);

  const dateStripRef = useRef<HTMLDivElement | null>(null);
  const today = useMemo(() => normalizeDate(new Date()), []);

  useEffect(() => {
    setViewMode(viewport === "desktop" ? "week" : "day");
  }, [viewport]);

  const anchorIso = toIsoDate(selectedDate);

  useEffect(() => {
    let active = true;
    setLoading(true);
    void getScheduleSnapshot({ view: viewMode, anchorDate: anchorIso }).then((res) => {
      if (!active) return;
      setSnapshot(res.data);
      setLoading(false);
    });
    return () => {
      active = false;
    };
  }, [viewMode, anchorIso]);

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

  const weekDays = useMemo(() => getWeekDays(selectedDate, today), [selectedDate, today]);
  const slidingDays = useMemo(
    () => getSlidingDateRange(selectedDate, 14, today),
    [selectedDate, today]
  );
  const monthGrid = useMemo(() => getMonthGrid(selectedDate, today), [selectedDate, today]);

  const displayWeek = useMemo(
    () =>
      resolveWeekForDate(
        selectedDate,
        snapshot?.semesterStartDate ?? null,
        snapshot?.currentWeek ?? null,
        today
      ),
    [selectedDate, snapshot?.semesterStartDate, snapshot?.currentWeek, today]
  );

  // 严格按当前周次过滤课程，防止非本周课程混入（教务接口参考 §6.5）
  const activeWeekCourses = useMemo(
    () => filterCoursesByWeek(courses, displayWeek),
    [courses, displayWeek]
  );

  const selectedWeekday = getWeekdayMondayFirst(selectedDate);
  const dayCourses = useMemo(
    () => activeWeekCourses.filter((item) => item.weekday === selectedWeekday),
    [activeWeekCourses, selectedWeekday]
  );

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
      style={{ "--schedule-sections": maxSections } as CSSProperties}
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
                <span className="schedule-date-pill__week">{cell.weekdayShort}</span>
                <span className="schedule-date-pill__day tabular">{cell.day}</span>
                <span className="schedule-date-pill__dot" aria-hidden="true" />
              </button>
            );
          })}
        </div>
      )}

      <div
        className="schedule-board__viewport"
        data-view-mode={viewMode}
        data-testid="schedule-viewport"
      >
        {viewMode === "week" && (
          <WeekGridView
            weekDays={weekDays}
            sections={sections}
            periodTimeMap={periodTimeMap}
            courses={activeWeekCourses}
            hasAnyCourses={courses.length > 0}
            showWeeksHint={displayWeek === null}
            loading={loading}
            onOpenAccountCenter={onOpenAccountCenter}
            onOpenScheduleEditor={onOpenScheduleEditor}
          />
        )}

        {viewMode === "day" && (
          <DayListView
            sections={sections}
            periodTimeMap={periodTimeMap}
            courses={dayCourses}
            hasAnyCourses={courses.length > 0}
            showWeeksHint={displayWeek === null}
            loading={loading}
            onOpenAccountCenter={onOpenAccountCenter}
            onOpenScheduleEditor={onOpenScheduleEditor}
          />
        )}

        {viewMode === "month" && (
          <MonthMatrixView
            monthGrid={monthGrid}
            selectedIso={anchorIso}
            courses={courses}
            semesterStartDate={snapshot?.semesterStartDate ?? null}
            currentWeek={snapshot?.currentWeek ?? null}
            today={today}
            onSelectDate={(date) => {
              setSelectedDate(date);
              setViewMode("day");
            }}
          />
        )}
      </div>

      <footer className="schedule-board__footer">
        <span className="schedule-board__sync-note tabular">
          {snapshot?.semesterLabel
            ? displayWeek === null && courses.length > 0
              ? `${snapshot.semesterLabel}  未设置开学周，当前展示全学期排课`
              : snapshot.lastSyncedAt
                ? `${snapshot.semesterLabel} 上次同步 ${snapshot.lastSyncedAt}`
                : snapshot.semesterLabel
            : "等待智慧门户同步与学期时间轴初始化"}
        </span>
        <button
          type="button"
          className="schedule-board__footer-link"
          onClick={onOpenScheduleEditor}
        >
          课表与学期设置
        </button>
      </footer>
    </section>
  );
}

interface WeekGridViewProps {
  weekDays: ReturnType<typeof getWeekDays>;
  sections: number[];
  periodTimeMap: Map<number, PeriodTimeSlot>;
  courses: CourseItem[];
  hasAnyCourses: boolean;
  showWeeksHint: boolean;
  loading: boolean;
  onOpenAccountCenter: () => void;
  onOpenScheduleEditor: () => void;
}

interface CourseSlotGroup {
  key: string;
  weekday: number;
  startSection: number;
  endSection: number;
  items: CourseItem[];
}

function groupOverlappingCourses(courses: CourseItem[]): CourseSlotGroup[] {
  const map = new Map<string, CourseSlotGroup>();
  for (const course of courses) {
    const start = Math.max(1, course.startSection);
    const end = Math.max(start, course.endSection);
    const key = `${course.weekday}-${start}-${end}`;
    const existing = map.get(key);
    if (existing) {
      existing.items.push(course);
    } else {
      map.set(key, {
        key,
        weekday: course.weekday,
        startSection: start,
        endSection: end,
        items: [course],
      });
    }
  }
  return Array.from(map.values());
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

function WeekGridView({
  weekDays,
  sections,
  periodTimeMap,
  courses,
  hasAnyCourses,
  showWeeksHint,
  loading,
  onOpenAccountCenter,
  onOpenScheduleEditor,
}: WeekGridViewProps) {
  const isEmpty = !loading && courses.length === 0;
  const slotGroups = useMemo(() => groupOverlappingCourses(courses), [courses]);

  return (
    <div className="week-grid">
      <div className="week-grid__header">
        <div className="week-grid__corner">节</div>
        {weekDays.map((day) => (
          <div
            key={day.iso}
            className={`week-grid__day-head ${day.isToday ? "is-today" : ""}`}
          >
            <span className="week-grid__day-name">{day.weekdayShort}</span>
            <span className="week-grid__day-num tabular">{day.day}</span>
          </div>
        ))}
      </div>

      <div className="week-grid__body">
        <div className="week-grid__sections">
          {sections.map((section) => {
            const slot = periodTimeMap.get(section);
            return (
              <div key={section} className="week-grid__section-label tabular">
                <span>{section}</span>
                {slot && (
                  <span className="week-grid__section-time">{slot.startTime}</span>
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
            {sections.map((section) =>
              weekDays.map((day) => (
                <div key={`${day.iso}-${section}`} className="week-grid__cell" />
              ))
            )}
          </div>

          {/* 独立课程覆盖层：严格按 weekday 与 startSection..endSection 精确定位 */}
          <div className="week-grid__courses" data-testid="week-grid-courses">
            {slotGroups.map((group) => {
              const span = Math.max(1, group.endSection - group.startSection + 1);
              const primary = group.items[0];
              const extraCount = group.items.length - 1;
              const locationText = [primary.campus, primary.location]
                .filter(Boolean)
                .join(" ");
              const tooltip = group.items.map(formatCourseTooltip).join("\n");

              return (
                <article
                  key={group.key}
                  className={`week-grid__course ${span === 1 ? "is-compact" : ""}`}
                  title={tooltip}
                  style={{
                    gridColumn: `${group.weekday} / span 1`,
                    gridRow: `${group.startSection} / span ${span}`,
                  }}
                >
                  <div className="week-grid__course-head">
                    <div className="week-grid__course-name">
                      {primary.courseMark ? `${primary.courseMark} ` : ""}
                      {primary.name}
                    </div>
                    {extraCount > 0 && (
                      <span className="week-grid__course-stack tabular">
                        +{extraCount}
                      </span>
                    )}
                  </div>
                  {locationText && (
                    <div className="week-grid__course-meta">{locationText}</div>
                  )}
                  {primary.teacher && (
                    <div className="week-grid__course-meta">{primary.teacher}</div>
                  )}
                  {showWeeksHint && primary.weeksText && span >= 2 && (
                    <div className="week-grid__course-weeks tabular">
                      {primary.weeksText}
                    </div>
                  )}
                </article>
              );
            })}
          </div>

          {isEmpty && (
            <div className="schedule-empty-overlay">
              <div className="schedule-empty-card">
                <p className="schedule-empty-card__title">
                  {hasAnyCourses ? "本周暂无排课" : "暂无课表数据"}
                </p>
                <p className="schedule-empty-card__desc">
                  {hasAnyCourses
                    ? "可切换其它周次查看，或前往课表管理核对学期时间轴。"
                    : "授权登录智慧门户同步教务课表，并初始化第 1 周日期与总周数。"}
                </p>
                <div className="schedule-empty-card__actions">
                  <button
                    type="button"
                    className="btn-primary"
                    onClick={onOpenAccountCenter}
                  >
                    前往登录
                  </button>
                  <button
                    type="button"
                    className="btn-secondary"
                    onClick={onOpenScheduleEditor}
                  >
                    课表与学期设置
                  </button>
                </div>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

interface DayListViewProps {
  sections: number[];
  periodTimeMap: Map<number, PeriodTimeSlot>;
  courses: CourseItem[];
  hasAnyCourses: boolean;
  showWeeksHint: boolean;
  loading: boolean;
  onOpenAccountCenter: () => void;
  onOpenScheduleEditor: () => void;
}

function DayListView({
  sections,
  periodTimeMap,
  courses,
  hasAnyCourses,
  showWeeksHint,
  loading,
  onOpenAccountCenter,
  onOpenScheduleEditor,
}: DayListViewProps) {
  const isEmpty = !loading && courses.length === 0;

  return (
    <div className="day-list">
      {isEmpty && (
        <div className="day-list__empty-banner">
          <div>
            <p className="day-list__empty-title">
              {hasAnyCourses ? "当日无排课" : "当日暂无课程占位"}
            </p>
            <p className="day-list__empty-desc">
              {hasAnyCourses
                ? "左右滑动上方日期切换查看其它日期。"
                : "授权智慧门户同步课表，或在功能箱中配置学期时间轴与手工课表。"}
            </p>
          </div>
          <div className="day-list__empty-actions">
            <button
              type="button"
              className="btn-primary"
              onClick={onOpenAccountCenter}
            >
              授权登录
            </button>
            <button
              type="button"
              className="btn-secondary"
              onClick={onOpenScheduleEditor}
            >
              管理课表
            </button>
          </div>
        </div>
      )}

      <div className="day-list__slots">
        {sections.map((section) => {
          const startingHere = courses.filter((c) => c.startSection === section);
          const coveredByEarlier = courses.some(
            (c) => section > c.startSection && section <= c.endSection
          );
          if (startingHere.length === 0 && coveredByEarlier) {
            return null;
          }

          const slot = periodTimeMap.get(section);

          return (
            <div key={section} className="day-list__row">
              <div className="day-list__section tabular">
                <span>第 {section} 节</span>
                {slot && (
                  <span className="day-list__section-time">{slot.startTime}</span>
                )}
              </div>
              {startingHere.length > 0 ? (
                <div className="day-list__course-stack">
                  {startingHere.map((matched) => {
                    const locationText = [matched.campus, matched.location]
                      .filter(Boolean)
                      .join(" ");
                    return (
                      <article key={matched.id} className="day-list__course">
                        <div className="day-list__course-head">
                          <span className="day-list__course-name">
                            {matched.courseMark ? `${matched.courseMark} ` : ""}
                            {matched.name}
                          </span>
                          <span className="day-list__course-span tabular">
                            {matched.startSection}-{matched.endSection} 节
                          </span>
                        </div>
                        <div className="day-list__course-meta">
                          <span>{locationText || "地点 --"}</span>
                          <span>{matched.teacher ?? "教师 --"}</span>
                          {showWeeksHint && matched.weeksText && (
                            <span className="tabular">{matched.weeksText}</span>
                          )}
                          {matched.courseMarkLabel && (
                            <span>{matched.courseMarkLabel}</span>
                          )}
                          {matched.credits && (
                            <span className="tabular">{matched.credits} 学分</span>
                          )}
                        </div>
                      </article>
                    );
                  })}
                </div>
              ) : (
                <div
                  className="day-list__placeholder"
                  aria-label={`第 ${section} 节无数据`}
                >
                  <span className="day-list__dash">--</span>
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}

interface MonthMatrixViewProps {
  monthGrid: ReturnType<typeof getMonthGrid>;
  selectedIso: string;
  courses: CourseItem[];
  semesterStartDate: string | null;
  currentWeek: number | null;
  today: Date;
  onSelectDate: (date: Date) => void;
}

function MonthMatrixView({
  monthGrid,
  selectedIso,
  courses,
  semesterStartDate,
  currentWeek,
  today,
  onSelectDate,
}: MonthMatrixViewProps) {
  return (
    <div className="month-matrix">
      <div className="month-matrix__weekdays">
        {WEEKDAY_SHORT_LABELS.map((label) => (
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
            today
          );
          const weekCourses = filterCoursesByWeek(courses, cellWeek);
          const count = weekCourses.filter((c) => c.weekday === cell.weekday).length;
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
                {count > 0 ? `${count} 节` : "--"}
              </span>
            </button>
          );
        })}
      </div>
    </div>
  );
}
