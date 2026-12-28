import { memo, useMemo, type CSSProperties, type ReactNode } from "react";
import { CalendarDays, ChevronRight, KeyRound } from "lucide-react";
import {
  resolveCourseColorIndex,
  type CourseColorIndex,
} from "./courseColor";
import {
  WEEKDAY_FULL_LABELS,
  WEEKDAY_SHORT_LABELS,
  buildWeekCourseBlocks,
  type CalendarDayCell,
  type DecoratedCourse,
} from "./dateUtils";
import type { WeekCurrentTimePosition } from "./liveStatusUtils";
import { formatCompactCourseWeeks } from "./termUtils";
import type { CourseItem, PeriodTimeSlot, WeekStartDay } from "./types";

export type WeekGridRowItem = {
  kind: "section";
  section: number;
  gridRow: number;
};

export type WeekGridHeaderMode = "calendar" | "weekday-only";

export function formatCourseCompactLocation(
  course: CourseItem,
  omitCampusPrefix: boolean
): string {
  if (omitCampusPrefix && course.location) {
    return course.location;
  }
  return [course.campus, course.location].filter(Boolean).join(" ");
}

export function formatCourseTooltip(course: CourseItem): string {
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

/**
 * 为无公历日期锚点的跨学期周视图预览生成纯星期列头（遵守周一/周日起始日及周末开关）。
 */
export function buildStaticWeekColumns(
  weekStartDay: WeekStartDay = 1,
  showWeekend = true
): CalendarDayCell[] {
  const order =
    weekStartDay === 7
      ? [7, 1, 2, 3, 4, 5, 6]
      : [1, 2, 3, 4, 5, 6, 7];
  const filtered = showWeekend
    ? order
    : order.filter((weekday) => weekday <= 5);
  const placeholderDate = new Date(2000, 0, 1);

  return filtered.map((weekday) => ({
    date: placeholderDate,
    iso: `static-weekday-${weekday}`,
    year: 2000,
    month: 1,
    day: weekday,
    weekday,
    weekdayShort: WEEKDAY_SHORT_LABELS[weekday - 1],
    weekdayFull: WEEKDAY_FULL_LABELS[weekday - 1],
    isToday: false,
    isCurrentMonth: true,
  }));
}

export interface ScheduleWeekGridProps {
  weekDays: CalendarDayCell[];
  sections: number[];
  weekRows: WeekGridRowItem[];
  sectionRowMap: Map<number, number>;
  gridTemplateRows: string;
  periodTimeMap: Map<number, PeriodTimeSlot>;
  courses: DecoratedCourse[];
  courseColorMap: ReadonlyMap<string, CourseColorIndex>;
  hasAnyCourses: boolean;
  omitCampusPrefix: boolean;
  loading: boolean;
  /** 表头渲染模式：calendar 显示公历月/日与今日高亮；weekday-only 仅显示周一~周日（适用于未来学期预览） */
  headerMode?: WeekGridHeaderMode;
  /** 是否在课程色块底部展示紧凑周次范围（如 1-16周 / 2-14双），适用于「全部周次」总览预览 */
  showWeekRangeLabel?: boolean;
  emptyHint?: string | null;
  /** 自定义周视图空态覆盖层（用于学期预览精细空态引导） */
  emptyOverlay?: ReactNode;
  liveCourseId?: string | null;
  todayWeekday?: number;
  currentTimePosition?: WeekCurrentTimePosition | null;
  desktopRowMetrics?: { rowHeight: number } | null;
  onSelectDay?: (date: Date) => void;
  onOpenDetail: (items: DecoratedCourse[]) => void;
  onOpenAccountCenter?: () => void;
  onOpenScheduleEditor?: () => void;
}

export const ScheduleWeekGrid = memo(function ScheduleWeekGrid({
  weekDays,
  sections,
  weekRows,
  sectionRowMap,
  gridTemplateRows,
  periodTimeMap,
  courses,
  courseColorMap,
  hasAnyCourses,
  omitCampusPrefix,
  loading,
  headerMode = "calendar",
  showWeekRangeLabel = false,
  emptyHint = null,
  emptyOverlay,
  liveCourseId = null,
  todayWeekday = 0,
  currentTimePosition = null,
  desktopRowMetrics = null,
  onSelectDay,
  onOpenDetail,
  onOpenAccountCenter,
  onOpenScheduleEditor,
}: ScheduleWeekGridProps) {
  const isCalendarMode = headerMode === "calendar";
  const todayColIndex = useMemo(() => {
    if (!isCalendarMode) return null;
    const idx = weekDays.findIndex((day) => day.isToday);
    return idx >= 0 ? idx + 1 : null;
  }, [isCalendarMode, weekDays]);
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
          {isCalendarMode && weekDays[0] ? `${weekDays[0].month}月` : "节"}
        </div>
        {weekDays.map((day) =>
          isCalendarMode ? (
            <button
              key={day.iso}
              type="button"
              className={`week-grid__day-head ${day.isToday ? "is-today" : ""}`}
              onClick={() => onSelectDay?.(day.date)}
              aria-label={`查看 ${day.month}月${day.day}日 ${day.weekdayFull} 日视图`}
            >
              <span className="week-grid__day-name">{day.weekdayShort}</span>
              <span className="week-grid__day-num tabular">{day.day}</span>
            </button>
          ) : (
            <div
              key={day.iso}
              className="week-grid__day-head week-grid__day-head--static"
              aria-label={day.weekdayFull}
            >
              <span className="week-grid__day-static-label">
                {day.weekdayFull}
              </span>
            </div>
          )
        )}
      </div>

      <div className="week-grid__body">
        <div className="week-grid__sections">
          {weekRows.map((row) => {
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
          {/* 轻量化背景层：弱化网格线、按需突出今日列 */}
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
              const isLastSection =
                row.section === sections[sections.length - 1];
              const showRowRule = row.section % 2 === 0 && !isLastSection;

              return weekDays.map((day, colIdx) => (
                <div
                  key={`${day.iso}-${row.section}`}
                  className={`week-grid__cell ${showRowRule ? "is-pair-end" : ""}`}
                  style={{ gridColumn: colIdx + 1, gridRow: row.gridRow }}
                />
              ));
            })}
          </div>

          {/* 跨周极淡水平辅助线（仅日历态渲染） */}
          {todayColIndex !== null && currentTimePosition && (
            <div
              className="week-grid__now-guide"
              aria-hidden="true"
              style={{ top: currentTimePosition.topCss }}
            />
          )}

          {/* 独立课程覆盖层：按节次映射到真实网格行，兼容冲突并排 */}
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
              const locationText = formatCourseCompactLocation(
                primary,
                omitCampusPrefix
              );
              const compactWeeks = showWeekRangeLabel
                ? formatCompactCourseWeeks(primary)
                : null;
              const tooltip = block.items
                .map((entry) => formatCourseTooltip(entry.course))
                .join("\n");
              const colorIndex = resolveCourseColorIndex(
                primary.name,
                courseColorMap
              );
              const isSplit = block.laneCount > 1;
              const isLiveBlock =
                isCalendarMode &&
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

              const showBadges =
                extraCount > 0 || !isCurrentWeek || Boolean(compactWeeks);
              const showBottom =
                (span >= 2 && Boolean(locationText)) || showBadges;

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
                      {showBadges && (
                        <div className="week-grid__course-badges">
                          {compactWeeks && (
                            <span className="week-grid__course-weeks tabular">
                              {compactWeeks}
                            </span>
                          )}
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

          {/* 今日列当前时间指示条（仅日历态渲染） */}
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
        </div>

        {isEmpty &&
          (emptyOverlay !== undefined ? (
            emptyOverlay
          ) : (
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
                      onClick={
                        emptyHint ? onOpenScheduleEditor : onOpenAccountCenter
                      }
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
          ))}
      </div>
    </div>
  );
});
