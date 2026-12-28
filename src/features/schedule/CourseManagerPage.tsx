import { useCallback, useEffect, useRef, useState } from "react";
import {
  AlertCircle,
  AlertTriangle,
  BookOpen,
  ChevronDown,
  ChevronLeft,
  ChevronUp,
  Pencil,
  Plus,
  RefreshCw,
  Trash2,
} from "lucide-react";
import { useViewportMode } from "../../platform/viewport";
import { EmptyStateCard } from "../../shared/EmptyStateCard";
import {
  FloatingNotice,
  type FloatingNoticeTone,
} from "../../shared/FloatingNotice";
import { ModalSheet } from "../../shared/ModalSheet";
import {
  invalidateMemorySnapshot,
  snapshotGeneration,
  useSnapshotGeneration,
  writeMemorySnapshot,
} from "../../shared/snapshotCache";
import { deleteCourse, getScheduleSnapshot } from "./api";
import { CourseFormModal, parseWeeksExpression } from "./CourseFormModal";
import { WEEKDAY_SHORT_LABELS, toIsoDate } from "./dateUtils";
import {
  ScheduleSettingsPanel,
  useScheduleSettings,
} from "./ScheduleSettingsPanel";
import {
  ScheduleTermPreview,
  type PreviewToolbarSyncState,
} from "./ScheduleTermPreview";
import type { AcademicTermKey } from "./termUtils";
import type {
  CourseItem,
  ScheduleSettings,
  UnscheduledCourseItem,
} from "./types";
import {
  SCHEDULE_OVERVIEW_CACHE_KEY,
  SCHEDULE_SNAPSHOT_CACHE_KEY,
} from "./useScheduleEntryStatus";
import { ScheduleUpdates } from "./ScheduleUpdates";
import "./ScheduleEditorPage.css";

export type CourseManagerTab = "courses" | "preview" | "settings";

const COURSE_MARK_LABELS: Record<string, string> = {
  "★": "讲课",
  "☆": "实验",
  "〇": "课外",
  "■": "实践",
  "◆": "上机",
};

function unscheduledCourseToEditable(
  item: UnscheduledCourseItem,
  totalWeeks: number
): CourseItem {
  const parsedWeeks = parseWeeksExpression(item.weeksText ?? "");
  const fallbackEnd = Math.max(1, Math.min(16, totalWeeks || 16));
  const fallbackWeeks = Array.from({ length: fallbackEnd }, (_, index) => index + 1);
  const courseMark =
    Object.keys(COURSE_MARK_LABELS).find((mark) =>
      item.description?.includes(mark)
    ) ?? null;
  return {
    id: item.id,
    name: item.name,
    teacher: item.teacher,
    location: null,
    campus: item.campus,
    courseCode: null,
    courseMark,
    courseMarkLabel: courseMark ? COURSE_MARK_LABELS[courseMark] : null,
    credits: item.credits,
    courseNature: item.category,
    teachingClass: null,
    weekday: 1,
    startSection: 1,
    endSection: 2,
    weeks: parsedWeeks.length > 0 ? parsedWeeks : fallbackWeeks,
    weeksText: item.weeksText,
    note: item.description,
  };
}

interface CourseManagerPageProps {
  refreshKey?: number;
  initialTab?: CourseManagerTab;
  showBackButton?: boolean;
  backLabel?: string;
  onBack: () => void;
  onOpenAccountCenter: () => void;
}

export function CourseManagerPage({
  refreshKey = 0,
  initialTab = "courses",
  showBackButton = true,
  backLabel = "功能",
  onBack,
  onOpenAccountCenter,
}: CourseManagerPageProps) {
  const viewport = useViewportMode();
  const [activeTab, setActiveTab] = useState<CourseManagerTab>(initialTab);
  const [courses, setCourses] = useState<CourseItem[]>([]);
  const [unscheduledCourses, setUnscheduledCourses] = useState<
    UnscheduledCourseItem[]
  >([]);
  const [totalSections, setTotalSections] = useState(12);
  const [totalWeeks, setTotalWeeks] = useState(20);
  const [unscheduledOpen, setUnscheduledOpen] = useState(false);

  const [summary, setSummary] = useState("");
  const [authorized, setAuthorized] = useState(false);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [feedbackTone, setFeedbackTone] = useState<FloatingNoticeTone>("info");

  const [formOpen, setFormOpen] = useState(false);
  const [editingCourse, setEditingCourse] = useState<CourseItem | null>(null);
  const [deletingCourseId, setDeletingCourseId] = useState<string | null>(null);
  const [confirmDeleteCourse, setConfirmDeleteCourse] =
    useState<CourseItem | null>(null);
  const [previewTargetTerm, setPreviewTargetTerm] =
    useState<AcademicTermKey | null>(null);
  const [previewToolbarSync, setPreviewToolbarSync] =
    useState<PreviewToolbarSyncState>({
      syncing: false,
      canSync: false,
      triggerSync: async () => {},
    });

  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    setActiveTab(initialTab);
  }, [initialTab]);

  const showNotice = useCallback(
    (message: string, tone: FloatingNoticeTone) => {
      setFeedbackTone(tone);
      setFeedback(message);
    },
    []
  );

  const version = useSnapshotGeneration(SCHEDULE_SNAPSHOT_CACHE_KEY);
  const loadData = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    const generation = version;
    const snapRes = await getScheduleSnapshot({
      view: "week",
      anchorDate: toIsoDate(new Date()),
    });
    if (!mountedRef.current || generation !== snapshotGeneration(SCHEDULE_SNAPSHOT_CACHE_KEY)) return;
    setLoading(false);

    if (!snapRes.ok) {
      const msg = snapRes.message || "读取课程清单失败";
      setLoadError(msg);
      return;
    }

    if (snapRes.data) {
      writeMemorySnapshot(
        SCHEDULE_SNAPSHOT_CACHE_KEY,
        snapRes.data,
        refreshKey
      );
      setSummary(snapRes.message);
      setAuthorized(snapRes.data.status !== "expired" && Boolean(snapRes.data.lastSyncedAt || snapRes.data.status));
      setCourses(snapRes.data.courses);
      setUnscheduledCourses(snapRes.data.unscheduledCourses);
      if (snapRes.data.maxSections) {
        setTotalSections(snapRes.data.maxSections);
      }
      if (snapRes.data.totalWeeks) {
        setTotalWeeks(snapRes.data.totalWeeks);
      }
    } else {
      setCourses([]);
      setUnscheduledCourses([]);
    }
  }, [refreshKey, version]);

  const handleSettingsChange = useCallback((next: ScheduleSettings) => {
    setTotalSections(
      next.morningSections + next.afternoonSections + next.eveningSections
    );
    setTotalWeeks(next.totalWeeks);
  }, []);

  const settingsController = useScheduleSettings({
    refreshKey,
    onFeedback: showNotice,
    onSettingsChange: handleSettingsChange,
  });

  useEffect(() => {
    setCourses([]);
    setUnscheduledCourses([]);
    setConfirmDeleteCourse(null);
    setEditingCourse(null);
    setFormOpen(false);
    void loadData();
  }, [loadData]);

  const handleSaved = (message: string) => {
    setFormOpen(false);
    setEditingCourse(null);
    invalidateMemorySnapshot(SCHEDULE_SNAPSHOT_CACHE_KEY);
    invalidateMemorySnapshot(SCHEDULE_OVERVIEW_CACHE_KEY);
    showNotice(message, "info");
  };

  const handleConfirmDelete = async () => {
    const target = confirmDeleteCourse;
    if (!target || deletingCourseId) return;
    setDeletingCourseId(target.id);
    try {
      const res = await deleteCourse(target.id);
      if (!mountedRef.current) return;
      setConfirmDeleteCourse(null);
      showNotice(res.message, res.ok ? "info" : "error");
      if (res.ok) {
        invalidateMemorySnapshot(SCHEDULE_SNAPSHOT_CACHE_KEY);
        invalidateMemorySnapshot(SCHEDULE_OVERVIEW_CACHE_KEY);
      }
    } finally {
      if (mountedRef.current) {
        setDeletingCourseId(null);
      }
    }
  };

  const handleOpenTermPreview = useCallback((term: AcademicTermKey) => {
    setPreviewTargetTerm(term);
    setActiveTab("preview");
  }, []);

  const subtitleText =
    activeTab === "settings"
      ? "配置学期周次与节次时间"
      : activeTab === "preview"
        ? "周视图只读预览，不影响当前学期"
        : courses.length > 0
          ? unscheduledCourses.length > 0
            ? `共 ${courses.length} 门排课 · ${unscheduledCourses.length} 门实践课`
            : `共 ${courses.length} 门排课`
          : "教务同步与本地自建课程";

  return (
    <div className="schedule-editor" data-testid="course-manager-page">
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

        <h1 className="subpage-topbar__title">课程管理</h1>

        <div className="subpage-topbar__right">
          {activeTab === "courses" ? (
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
          ) : activeTab === "preview" ? (
            previewToolbarSync.canSync ? (
              <button
                type="button"
                className="subpage-topbar__action"
                onClick={() => void previewToolbarSync.triggerSync()}
                disabled={previewToolbarSync.syncing}
                data-testid="schedule-preview-topbar-refresh"
              >
                <RefreshCw size={14} strokeWidth={1.9} aria-hidden="true" />
                <span>{previewToolbarSync.syncing ? "查询中" : "刷新"}</span>
              </button>
            ) : (
              <span className="subpage-topbar__spacer" aria-hidden="true" />
            )
          ) : (
            <button
              type="button"
              className="subpage-topbar__action"
              onClick={() => void settingsController.handleSync()}
              disabled={
                settingsController.syncing || settingsController.savingSettings
              }
              data-testid="schedule-sync-btn"
            >
              <RefreshCw size={14} strokeWidth={1.9} aria-hidden="true" />
              <span>{settingsController.syncing ? "同步中" : "同步"}</span>
            </button>
          )}
        </div>
      </header>

      <div className="course-manager-subhead">
        <p className="subpage-subtitle tabular">{subtitleText}</p>
        <div
          className="course-manager-tabs"
          role="tablist"
          aria-label="课程管理视图"
          data-testid="course-manager-tabs"
        >
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "courses"}
            className={`course-manager-tabs__btn${activeTab === "courses" ? " is-active" : ""}`}
            onClick={() => setActiveTab("courses")}
            data-testid="course-manager-tab-courses"
          >
            课程清单
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "preview"}
            className={`course-manager-tabs__btn${activeTab === "preview" ? " is-active" : ""}`}
            onClick={() => setActiveTab("preview")}
            data-testid="course-manager-tab-preview"
          >
            学期预览
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "settings"}
            className={`course-manager-tabs__btn${activeTab === "settings" ? " is-active" : ""}`}
            onClick={() => setActiveTab("settings")}
            data-testid="course-manager-tab-settings"
          >
            课表设置
          </button>
        </div>
      </div>

      <FloatingNotice
        message={feedback}
        tone={feedbackTone}
        onClose={() => setFeedback(null)}
      />

      {activeTab === "courses" ? (
        <div key="courses" className="course-manager-pane">
          <ScheduleUpdates
            key={version}
            summary={summary}
            notice={showNotice}
            onOpenTermPreview={handleOpenTermPreview}
          />
          {loading && courses.length === 0 ? (
            <EmptyStateCard
              busy
              icon={<BookOpen size={17} strokeWidth={1.8} />}
              title="正在读取课程清单"
              description="正在读取本地课表数据，请稍候"
            />
          ) : loadError && courses.length === 0 ? (
            <EmptyStateCard
              tone="error"
              role="alert"
              icon={<AlertCircle size={17} strokeWidth={1.9} />}
              title="课程清单读取失败"
              description={loadError}
              actions={[
                {
                  label: "重试",
                  onClick: () => void loadData(),
                  showChevron: false,
                },
              ]}
            />
          ) : courses.length === 0 ? (
            <EmptyStateCard
              icon={<BookOpen size={17} strokeWidth={1.8} />}
              ariaLabel="已录入课程列表"
              title={unscheduledCourses.length ? "本学期仅有实践课" : "暂无固定排课"}
              description={summary || "同步教务课表，或手动添加本地课程"}
              actions={[
                {
                  label: "手动新增",
                  variant: "ghost",
                  onClick: () => {
                    setEditingCourse(null);
                    setFormOpen(true);
                  },
                },
                {
                  label: authorized ? "课表设置" : "前往授权",
                  variant: "primary",
                  onClick: authorized ? () => setActiveTab("settings") : onOpenAccountCenter,
                },
              ]}
            />
          ) : (
            <ul
              className="course-list-card"
              aria-label="已录入课程列表"
              data-testid="course-manager-list"
            >
              {courses.map((course) => {
                const weekdayLabel =
                  WEEKDAY_SHORT_LABELS[course.weekday - 1] ??
                  String(course.weekday);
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
                <h2 className="schedule-editor__panel-title">
                  未排课 / 实践课程
                </h2>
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
                <EmptyStateCard
                  tone="inset"
                  title="暂无未排课或实践课程"
                  description="同步教务课表后，无固定星期节次的实践或其它课程会展示在此。"
                />
              ) : (
                <ul className="schedule-editor__list">
                  {unscheduledCourses.map((item) => {
                    const editable = unscheduledCourseToEditable(item, totalWeeks);
                    return (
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
                        <div className="course-row__actions">
                          <button
                            type="button"
                            className="course-row__icon-btn"
                            onClick={() => {
                              setEditingCourse(editable);
                              setFormOpen(true);
                            }}
                            aria-label={`编辑 ${item.name}`}
                            data-testid={`course-edit-btn-${item.id}`}
                          >
                            <Pencil size={15} strokeWidth={1.8} aria-hidden="true" />
                          </button>
                          <button
                            type="button"
                            className="course-row__icon-btn"
                            disabled={deletingCourseId === item.id}
                            onClick={() => setConfirmDeleteCourse(editable)}
                            aria-label={`删除 ${item.name}`}
                            data-testid={`course-delete-btn-${item.id}`}
                          >
                            <Trash2 size={15} strokeWidth={1.8} aria-hidden="true" />
                          </button>
                        </div>
                      </li>
                    );
                  })}
                </ul>
              ))}
          </section>

          <p className="schedule-footnote">来源：教务系统课表与本地课程</p>
        </div>
      ) : activeTab === "preview" ? (
        <div key="preview" className="course-manager-pane">
          <ScheduleTermPreview
            viewport={viewport}
            refreshKey={refreshKey}
            requestedTerm={previewTargetTerm}
            onNotice={showNotice}
            onOpenAccountCenter={onOpenAccountCenter}
            onToolbarSyncStateChange={setPreviewToolbarSync}
          />
          <p className="schedule-footnote">来源：教务系统多学期课表只读预览</p>
        </div>
      ) : (
        <div key="settings" className="course-manager-pane">
          <ScheduleSettingsPanel controller={settingsController} />
          <p className="schedule-footnote">来源：教务系统课表与本地设置</p>
        </div>
      )}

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
