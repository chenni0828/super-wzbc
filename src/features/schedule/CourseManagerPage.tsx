import { useCallback, useEffect, useRef, useState } from "react";
import {
  AlertTriangle,
  ChevronDown,
  ChevronLeft,
  ChevronUp,
  Pencil,
  Plus,
  Trash2,
} from "lucide-react";
import { useViewportMode } from "../../platform/viewport";
import {
  FloatingNotice,
  type FloatingNoticeTone,
} from "../../shared/FloatingNotice";
import { ModalSheet } from "../../shared/ModalSheet";
import {
  invalidateMemorySnapshot,
  writeMemorySnapshot,
} from "../../shared/snapshotCache";
import { deleteCourse, getScheduleSettings, getScheduleSnapshot } from "./api";
import { CourseFormModal } from "./CourseFormModal";
import { WEEKDAY_SHORT_LABELS, toIsoDate } from "./dateUtils";
import type { CourseItem, UnscheduledCourseItem } from "./types";
import { SCHEDULE_SNAPSHOT_CACHE_KEY } from "./useScheduleEntryStatus";
import "./ScheduleEditorPage.css";

interface CourseManagerPageProps {
  refreshKey?: number;
  onBack: () => void;
  onOpenAccountCenter: () => void;
}

export function CourseManagerPage({
  refreshKey = 0,
  onBack,
  onOpenAccountCenter,
}: CourseManagerPageProps) {
  const viewport = useViewportMode();
  const [courses, setCourses] = useState<CourseItem[]>([]);
  const [unscheduledCourses, setUnscheduledCourses] = useState<
    UnscheduledCourseItem[]
  >([]);
  const [totalSections, setTotalSections] = useState(12);
  const [totalWeeks, setTotalWeeks] = useState(20);
  const [unscheduledOpen, setUnscheduledOpen] = useState(false);

  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [feedbackTone, setFeedbackTone] = useState<FloatingNoticeTone>("info");

  const [formOpen, setFormOpen] = useState(false);
  const [editingCourse, setEditingCourse] = useState<CourseItem | null>(null);
  const [deletingCourseId, setDeletingCourseId] = useState<string | null>(null);
  const [confirmDeleteCourse, setConfirmDeleteCourse] =
    useState<CourseItem | null>(null);

  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const loadData = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    const [snapRes, settingsRes] = await Promise.all([
      getScheduleSnapshot({ view: "week", anchorDate: toIsoDate(new Date()) }),
      getScheduleSettings(),
    ]);
    if (!mountedRef.current) return;
    setLoading(false);

    if (!snapRes.ok) {
      const msg = snapRes.message || "读取课程清单失败";
      setLoadError(msg);
      return;
    }

    if (snapRes.data) {
      writeMemorySnapshot(SCHEDULE_SNAPSHOT_CACHE_KEY, snapRes.data, refreshKey);
      setCourses(snapRes.data.courses);
      setUnscheduledCourses(snapRes.data.unscheduledCourses);
      setTotalSections(snapRes.data.maxSections || 12);
      if (snapRes.data.totalWeeks) {
        setTotalWeeks(snapRes.data.totalWeeks);
      }
    } else {
      setCourses([]);
      setUnscheduledCourses([]);
    }

    if (settingsRes.ok && settingsRes.data) {
      setTotalSections(
        settingsRes.data.morningSections +
          settingsRes.data.afternoonSections +
          settingsRes.data.eveningSections
      );
      setTotalWeeks(settingsRes.data.totalWeeks);
    }
  }, [refreshKey]);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  const handleSaved = (message: string) => {
    setFormOpen(false);
    setEditingCourse(null);
    invalidateMemorySnapshot(SCHEDULE_SNAPSHOT_CACHE_KEY);
    setFeedbackTone("info");
    setFeedback(message);
    void loadData();
  };

  const handleConfirmDelete = async () => {
    const target = confirmDeleteCourse;
    if (!target || deletingCourseId) return;
    setDeletingCourseId(target.id);
    try {
      const res = await deleteCourse(target.id);
      if (!mountedRef.current) return;
      setConfirmDeleteCourse(null);
      setFeedbackTone(res.ok ? "info" : "error");
      setFeedback(res.message);
      if (res.ok) {
        invalidateMemorySnapshot(SCHEDULE_SNAPSHOT_CACHE_KEY);
        await loadData();
      }
    } finally {
      if (mountedRef.current) {
        setDeletingCourseId(null);
      }
    }
  };

  const subtitleText =
    courses.length > 0
      ? unscheduledCourses.length > 0
        ? `共 ${courses.length} 门排课 · ${unscheduledCourses.length} 门实践课`
        : `共 ${courses.length} 门排课`
      : "教务同步与本地自建课程";

  return (
    <div className="schedule-editor" data-testid="course-manager-page">
      <header className="subpage-topbar">
        <button
          type="button"
          className="subpage-topbar__back"
          onClick={onBack}
          data-testid="subpage-back-btn"
        >
          <ChevronLeft size={18} strokeWidth={2} aria-hidden="true" />
          <span>功能</span>
        </button>

        <h1 className="subpage-topbar__title">课程管理</h1>

        <div className="subpage-topbar__right">
          <button
            type="button"
            className="subpage-topbar__action subpage-topbar__action--primary"
            onClick={() => {
              setEditingCourse(null);
              setFormOpen(true);
            }}
            data-testid="course-add-btn"
          >
            <Plus size={14} strokeWidth={2.2} aria-hidden="true" />
            <span>新增</span>
          </button>
        </div>
      </header>

      <p className="subpage-subtitle tabular">{subtitleText}</p>

      <FloatingNotice
        message={feedback}
        tone={feedbackTone}
        onClose={() => setFeedback(null)}
      />

      {loading && courses.length === 0 ? (
        <section className="schedule-editor__panel" aria-busy="true">
          <p className="schedule-editor__empty-title">正在读取课程清单</p>
          <p className="schedule-editor__empty-desc">正在读取本地课表数据，请稍候</p>
        </section>
      ) : loadError && courses.length === 0 ? (
        <section className="course-manager-error" role="alert">
          <p className="course-manager-error__title">课程清单读取失败</p>
          <p className="schedule-editor__empty-desc">{loadError}</p>
          <button
            type="button"
            className="btn-secondary"
            onClick={() => void loadData()}
          >
            重试
          </button>
        </section>
      ) : courses.length === 0 ? (
        <section className="schedule-editor__panel" aria-label="已录入课程列表">
          <p className="schedule-editor__empty-title">暂无课程记录</p>
          <p className="schedule-editor__empty-desc">
            可点击右上角新增本地课程，或前往个人中心授权智慧门户同步教务课表。
          </p>
          <div className="course-empty-actions">
            <button
              type="button"
              className="btn-primary"
              onClick={() => {
                setEditingCourse(null);
                setFormOpen(true);
              }}
            >
              新增课程
            </button>
            <button
              type="button"
              className="btn-secondary"
              onClick={onOpenAccountCenter}
            >
              前往授权
            </button>
          </div>
        </section>
      ) : (
        <ul
          className="course-list-card"
          aria-label="已录入课程列表"
          data-testid="course-manager-list"
        >
          {courses.map((course) => {
            const weekdayLabel =
              WEEKDAY_SHORT_LABELS[course.weekday - 1] ?? String(course.weekday);
            const place = [course.campus, course.location]
              .filter(Boolean)
              .join(" ");
            const metaParts = [
              `周${weekdayLabel} ${course.startSection}-${course.endSection}节`,
              course.weeksText || null,
              place || null,
            ].filter(Boolean);

            return (
              <li key={course.id} className="course-row">
                <div className="course-row__main">
                  <div className="course-row__name">
                    {course.courseMark ? `${course.courseMark} ` : ""}
                    {course.name}
                  </div>
                  <div className="course-row__meta tabular">
                    {metaParts.join(" · ")}
                  </div>
                </div>
                <div className="course-row__actions">
                  <button
                    type="button"
                    className="course-row__icon-btn"
                    onClick={() => {
                      setEditingCourse(course);
                      setFormOpen(true);
                    }}
                    aria-label={`编辑 ${course.name}`}
                    data-testid={`course-edit-btn-${course.id}`}
                  >
                    <Pencil size={15} strokeWidth={1.8} aria-hidden="true" />
                  </button>
                  <button
                    type="button"
                    className="course-row__icon-btn"
                    disabled={deletingCourseId === course.id}
                    onClick={() => setConfirmDeleteCourse(course)}
                    aria-label={`删除 ${course.name}`}
                    data-testid={`course-delete-btn-${course.id}`}
                  >
                    <Trash2 size={15} strokeWidth={1.8} aria-hidden="true" />
                  </button>
                </div>
              </li>
            );
          })}
        </ul>
      )}

      <section
        className="schedule-editor__panel"
        aria-label="未排课与实践课程"
        data-testid="schedule-unscheduled-section"
      >
        <button
          type="button"
          className="schedule-collapse-head"
          aria-expanded={unscheduledOpen}
          onClick={() => setUnscheduledOpen((prev) => !prev)}
        >
          <div className="schedule-collapse-head__text">
            <h2 className="schedule-editor__panel-title">未排课 / 实践课程</h2>
            <span className="schedule-editor__count tabular">
              {unscheduledCourses.length > 0
                ? `${unscheduledCourses.length} 门`
                : "-- 门"}
            </span>
          </div>
          {unscheduledOpen ? (
            <ChevronUp size={18} strokeWidth={1.8} aria-hidden="true" />
          ) : (
            <ChevronDown size={18} strokeWidth={1.8} aria-hidden="true" />
          )}
        </button>

        {unscheduledOpen &&
          (unscheduledCourses.length === 0 ? (
            <div className="schedule-editor__empty">
              <p className="schedule-editor__empty-title">暂无未排课或实践课程</p>
              <p className="schedule-editor__empty-desc">
                同步教务课表后，无固定星期节次的实践或其它课程会展示在此。
              </p>
            </div>
          ) : (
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
                      ]
                        .filter(Boolean)
                        .join(" · ") || "无排课时间说明"}
                    </div>
                  </div>
                </li>
              ))}
            </ul>
          ))}
      </section>

      <p className="schedule-footnote">来源：教务系统课表与本地课程</p>

      <CourseFormModal
        open={formOpen}
        editingCourse={editingCourse}
        totalSections={totalSections}
        totalWeeks={totalWeeks}
        onClose={() => {
          setFormOpen(false);
          setEditingCourse(null);
        }}
        onSaved={handleSaved}
      />

      <ModalSheet
        open={Boolean(confirmDeleteCourse)}
        onClose={() => {
          if (!deletingCourseId) setConfirmDeleteCourse(null);
        }}
        disableDismiss={Boolean(deletingCourseId)}
        ariaLabel="确认删除课程"
        panelTestId="schedule-delete-confirm-modal"
        variant={viewport === "mobile" ? "sheet" : "dialog"}
      >
        <h2 className="schedule-sheet__title">删除课程</h2>
        <p className="schedule-sheet__hint">
          {confirmDeleteCourse
            ? `确定要删除「${confirmDeleteCourse.name}」吗？此操作无法撤销。`
            : ""}
        </p>
        <div className="schedule-sheet__actions">
          <button
            type="button"
            className="schedule-sheet__btn schedule-sheet__btn--cancel"
            disabled={Boolean(deletingCourseId)}
            onClick={() => setConfirmDeleteCourse(null)}
          >
            取消
          </button>
          <button
            type="button"
            className="schedule-sheet__btn schedule-sheet__btn--danger"
            disabled={Boolean(deletingCourseId)}
            data-testid="schedule-delete-confirm-btn"
            onClick={() => void handleConfirmDelete()}
          >
            <AlertTriangle size={16} strokeWidth={1.9} aria-hidden="true" />
            {deletingCourseId ? "删除中..." : "确认删除"}
          </button>
        </div>
      </ModalSheet>
    </div>
  );
}
