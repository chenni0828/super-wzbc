import { useEffect } from "react";
import { X } from "lucide-react";
import {
  WEEKDAY_FULL_LABELS,
  formatSectionTimeRange,
  type DecoratedCourse,
} from "./dateUtils";
import type { PeriodTimeSlot } from "./types";

interface CourseDetailSheetProps {
  open: boolean;
  items: DecoratedCourse[];
  periodTimeMap: Map<number, PeriodTimeSlot>;
  showWeekBadge: boolean;
  onClose: () => void;
}

export function CourseDetailSheet({
  open,
  items,
  periodTimeMap,
  showWeekBadge,
  onClose,
}: CourseDetailSheetProps) {
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, onClose]);

  if (!open || items.length === 0) return null;

  return (
    <div
      className="course-detail-backdrop"
      role="presentation"
      onClick={(event) => {
        if (event.target === event.currentTarget) {
          onClose();
        }
      }}
    >
      <div
        className="course-detail-sheet"
        role="dialog"
        aria-modal="true"
        aria-label="课程详情"
        data-testid="course-detail-sheet"
      >
        <div className="course-detail-sheet__handle" aria-hidden="true" />

        <div className="course-detail-sheet__header">
          <div>
            <h2 className="course-detail-sheet__heading">
              {items.length > 1 ? `该时段共 ${items.length} 门课程` : "课程详情"}
            </h2>
          </div>
          <button
            type="button"
            className="course-detail-sheet__close"
            onClick={onClose}
            aria-label="关闭课程详情"
          >
            <X size={18} strokeWidth={1.9} />
          </button>
        </div>

        <div className="course-detail-sheet__list">
          {items.map(({ course, isCurrentWeek }) => {
            const timeRange = formatSectionTimeRange(
              course.startSection,
              course.endSection,
              periodTimeMap
            );
            const weekdayText = WEEKDAY_FULL_LABELS[course.weekday - 1] ?? "";
            const fullLocation = [course.campus, course.location]
              .filter(Boolean)
              .join(" ");
            const weeksDisplay =
              course.weeksText ??
              (course.weeks.length > 0 ? `${course.weeks.join(",")}周` : null);

            const rows: { label: string; value: string }[] = [
              {
                label: "上课时间",
                value: timeRange
                  ? `${weekdayText} ${timeRange}（第 ${course.startSection}-${course.endSection} 节）`
                  : `${weekdayText} 第 ${course.startSection}-${course.endSection} 节`,
              },
              {
                label: "上课地点",
                value: fullLocation || "未填写",
              },
              {
                label: "授课教师",
                value: course.teacher || "未填写",
              },
            ];

            if (weeksDisplay) {
              rows.push({ label: "生效周次", value: weeksDisplay });
            }
            if (course.courseMarkLabel || course.credits) {
              const parts = [
                course.courseMarkLabel,
                course.credits ? `${course.credits} 学分` : null,
                course.courseNature,
              ].filter(Boolean);
              if (parts.length > 0) {
                rows.push({ label: "课程属性", value: parts.join(" · ") });
              }
            }
            if (course.teachingClass) {
              rows.push({ label: "教学班", value: course.teachingClass });
            }
            if (course.note) {
              rows.push({ label: "备注", value: course.note });
            }

            return (
              <article
                key={course.id}
                className={`course-detail-card ${!isCurrentWeek ? "is-non-current" : ""}`}
              >
                <div className="course-detail-card__title-row">
                  <h3 className="course-detail-card__title">
                    {course.courseMark ? `${course.courseMark} ` : ""}
                    {course.name}
                  </h3>
                  {showWeekBadge && (
                    <span
                      className={`course-detail-card__badge ${isCurrentWeek ? "is-active" : ""}`}
                    >
                      {isCurrentWeek ? "本周" : "非本周"}
                    </span>
                  )}
                </div>

                <dl className="course-detail-card__meta">
                  {rows.map((row) => (
                    <div key={row.label} className="course-detail-card__row">
                      <dt>{row.label}</dt>
                      <dd className="tabular">{row.value}</dd>
                    </div>
                  ))}
                </dl>
              </article>
            );
          })}
        </div>
      </div>
    </div>
  );
}
