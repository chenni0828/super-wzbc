import { useMemo, useRef, useState } from "react";
import {
  CalendarClock,
  CircleAlert,
  Eye,
  Megaphone,
  Pencil,
  RotateCcw,
  X,
} from "lucide-react";
import type { ApiResponse } from "../../platform/contracts";
import { SCHOOL_MANIFEST } from "../../platform/schoolConfig";
import { useViewportMode } from "../../platform/viewport";
import { EmptyStateCard } from "../../shared/EmptyStateCard";
import { ModalSheet } from "../../shared/ModalSheet";
import { AnnouncementContentView } from "./AnnouncementContentView";
import {
  ANNOUNCEMENT_BODY_MAX_LEN,
  ANNOUNCEMENT_TITLE_MAX_LEN,
  beijingDateTimeLocalToIso,
  createAnnouncementId,
  createAnnouncementMutationId,
  deriveAnnouncementState,
  formatBeijingDateTime,
  isoToBeijingDateTimeLocal,
  normalizeAnnouncementBody,
  normalizeAnnouncementTitle,
  parseIsoTimestampMs,
  type AnnouncementAdminView,
  type AnnouncementMutationInput,
  type AnnouncementStatus,
  type DerivedAnnouncementState,
} from "./types";
import "./announcements.css";

type StatusFilter = "all" | AnnouncementStatus;
type PublishTiming = "now" | "scheduled";
type EditorViewMode = "form" | "preview" | "confirm_publish";

const STATUS_LABELS: Record<AnnouncementStatus, string> = {
  draft: "草稿",
  scheduled: "待发布",
  active: "展示中",
  expired: "已过期",
  withdrawn: "已撤回",
};

const FILTER_OPTIONS: ReadonlyArray<{ id: StatusFilter; label: string }> = [
  { id: "all", label: "全部" },
  { id: "active", label: "展示中" },
  { id: "scheduled", label: "待发布" },
  { id: "draft", label: "草稿" },
  { id: "expired", label: "已过期" },
  { id: "withdrawn", label: "已撤回" },
];

export interface AdminAnnouncementsPanelProps {
  announcements: AnnouncementAdminView[];
  total: number;
  hasMore: boolean;
  loadingMore: boolean;
  busy: boolean;
  error: string | null;
  schoolId?: string;
  now?: () => number;
  onRetry: () => void;
  onLoadMore: () => void;
  onMutate: (
    input: AnnouncementMutationInput
  ) => Promise<ApiResponse<AnnouncementAdminView | null>>;
}

interface EditorDraftForm {
  id: string;
  expectedRevision: number;
  sourceItem: AnnouncementAdminView | null;
  title: string;
  body: string;
  important: boolean;
  timing: PublishTiming;
  startsAtInput: string;
  endsAtInput: string;
  republishFromExpired: boolean;
}

function getRowDisplayContent(
  item: AnnouncementAdminView,
  derived: DerivedAnnouncementState
): { title: string; body: string; important: boolean; publishedAt: string | null; endsAt: string | null } {
  if (derived.visibleRelease) {
    return {
      title: derived.visibleRelease.title,
      body: derived.visibleRelease.body,
      important: derived.visibleRelease.important,
      publishedAt: derived.visibleRelease.publishedAt,
      endsAt: derived.visibleRelease.endsAt,
    };
  }
  if (derived.futureScheduled) {
    return {
      title: derived.futureScheduled.title,
      body: derived.futureScheduled.body,
      important: derived.futureScheduled.important,
      publishedAt: derived.futureScheduled.publishedAt,
      endsAt: derived.futureScheduled.endsAt,
    };
  }
  if (item.draft) {
    return {
      title: item.draft.title,
      body: item.draft.body,
      important: item.draft.important,
      publishedAt: item.draft.startsAt,
      endsAt: item.draft.endsAt,
    };
  }
  const fallback = item.scheduled ?? item.published;
  if (fallback) {
    return {
      title: fallback.title,
      body: fallback.body,
      important: fallback.important,
      publishedAt: fallback.publishedAt,
      endsAt: fallback.endsAt,
    };
  }
  return { title: "", body: "", important: false, publishedAt: null, endsAt: null };
}

function buildEditorFormFromItem(
  item: AnnouncementAdminView,
  nowMs: number,
  options?: { preferOnline?: boolean; republishFromExpired?: boolean }
): EditorDraftForm {
  const derived = deriveAnnouncementState(item, nowMs);
  const useDraft = !options?.preferOnline && item.draft !== null;

  if (useDraft && item.draft) {
    const draftEndsMs = parseIsoTimestampMs(item.draft.endsAt);
    const keepEnds = !options?.republishFromExpired || (draftEndsMs !== null && draftEndsMs > nowMs);
    const draftStartsMs = parseIsoTimestampMs(item.draft.startsAt);
    const useScheduled = draftStartsMs !== null && draftStartsMs > nowMs;
    return {
      id: item.id,
      expectedRevision: item.revision,
      sourceItem: item,
      title: item.draft.title,
      body: item.draft.body,
      important: item.draft.important,
      timing: useScheduled ? "scheduled" : "now",
      startsAtInput: useScheduled ? isoToBeijingDateTimeLocal(item.draft.startsAt) : "",
      endsAtInput: keepEnds ? isoToBeijingDateTimeLocal(item.draft.endsAt) : "",
      republishFromExpired: Boolean(options?.republishFromExpired),
    };
  }

  const release = derived.futureScheduled ?? derived.visibleRelease ?? item.scheduled ?? item.published;
  if (release) {
    const isFutureScheduled = derived.futureScheduled !== null && release === derived.futureScheduled;
    const endsMs = parseIsoTimestampMs(release.endsAt);
    const keepEnds = !options?.republishFromExpired && (endsMs === null || endsMs > nowMs);
    return {
      id: item.id,
      expectedRevision: item.revision,
      sourceItem: item,
      title: release.title,
      body: release.body,
      important: release.important,
      timing: isFutureScheduled ? "scheduled" : "now",
      startsAtInput: isFutureScheduled ? isoToBeijingDateTimeLocal(release.publishedAt) : "",
      endsAtInput: keepEnds ? isoToBeijingDateTimeLocal(release.endsAt) : "",
      republishFromExpired: Boolean(options?.republishFromExpired),
    };
  }

  return {
    id: item.id,
    expectedRevision: item.revision,
    sourceItem: item,
    title: "",
    body: "",
    important: false,
    timing: "now",
    startsAtInput: "",
    endsAtInput: "",
    republishFromExpired: Boolean(options?.republishFromExpired),
  };
}

export function AdminAnnouncementsPanel({
  announcements,
  total,
  hasMore,
  loadingMore,
  busy,
  error,
  schoolId = SCHOOL_MANIFEST.schoolId,
  now = () => Date.now(),
  onRetry,
  onLoadMore,
  onMutate,
}: AdminAnnouncementsPanelProps) {
  const viewport = useViewportMode();
  const [filter, setFilter] = useState<StatusFilter>("all");
  const [submitting, setSubmitting] = useState(false);

  // 编辑器模态态（表单 / 预览 / 发布确认在同一 ModalSheet 内切换）
  const [editor, setEditor] = useState<EditorDraftForm | null>(null);
  const [editorMode, setEditorMode] = useState<EditorViewMode>("form");
  const [formError, setFormError] = useState<string | null>(null);
  const [conflictItem, setConflictItem] = useState<AnnouncementAdminView | null>(null);

  // 行级预览 / 撤回确认 / 取消定时确认
  const [rowPreview, setRowPreview] = useState<AnnouncementAdminView | null>(null);
  const [withdrawTarget, setWithdrawTarget] = useState<AnnouncementAdminView | null>(null);
  const [withdrawError, setWithdrawError] = useState<string | null>(null);
  const [cancelScheduleTarget, setCancelScheduleTarget] = useState<AnnouncementAdminView | null>(null);
  const [cancelScheduleError, setCancelScheduleError] = useState<string | null>(null);

  // 同一逻辑提交在结果不确定重试时复用同一 mutationId，修改内容或成功后轮换
  const pendingMutationRef = useRef<{ signature: string; mutationId: string } | null>(null);

  const isBusy = busy || submitting;
  const nowMs = now();

  const itemsWithState = useMemo(
    () =>
      announcements.map((item) => ({
        item,
        derived: deriveAnnouncementState(item, nowMs),
      })),
    [announcements, nowMs]
  );

  const counts = useMemo(() => {
    const map: Record<StatusFilter, number> = {
      all: itemsWithState.length,
      draft: 0,
      scheduled: 0,
      active: 0,
      expired: 0,
      withdrawn: 0,
    };
    for (const entry of itemsWithState) {
      map[entry.derived.status] += 1;
    }
    return map;
  }, [itemsWithState]);

  const filteredItems = useMemo(
    () =>
      filter === "all"
        ? itemsWithState
        : itemsWithState.filter((entry) => entry.derived.status === filter),
    [itemsWithState, filter]
  );

  const resolveMutationId = (signature: string): string => {
    if (pendingMutationRef.current?.signature === signature) {
      return pendingMutationRef.current.mutationId;
    }
    const mutationId = createAnnouncementMutationId();
    pendingMutationRef.current = { signature, mutationId };
    return mutationId;
  };

  const clearPendingMutation = () => {
    pendingMutationRef.current = null;
  };

  const openCreate = () => {
    clearPendingMutation();
    setConflictItem(null);
    setFormError(null);
    setEditorMode("form");
    setEditor({
      id: createAnnouncementId(),
      expectedRevision: 0,
      sourceItem: null,
      title: "",
      body: "",
      important: false,
      timing: "now",
      startsAtInput: "",
      endsAtInput: "",
      republishFromExpired: false,
    });
  };

  const openEdit = (item: AnnouncementAdminView, republishFromExpired = false) => {
    clearPendingMutation();
    setConflictItem(null);
    setFormError(null);
    setEditorMode("form");
    setEditor(buildEditorFormFromItem(item, now(), { republishFromExpired }));
  };

  const closeEditor = () => {
    if (isBusy) return;
    clearPendingMutation();
    setEditor(null);
    setEditorMode("form");
    setFormError(null);
    setConflictItem(null);
  };

  const patchEditor = (patch: Partial<EditorDraftForm>) => {
    clearPendingMutation();
    setFormError(null);
    setEditor((prev) => (prev ? { ...prev, ...patch } : prev));
  };

  const validateEditorForDraft = (
    form: EditorDraftForm
  ): { ok: true; payload: Omit<AnnouncementMutationInput, "mutationId"> } | { ok: false; message: string } => {
    const title = normalizeAnnouncementTitle(form.title);
    const body = normalizeAnnouncementBody(form.body);
    if (title.length > ANNOUNCEMENT_TITLE_MAX_LEN) {
      return { ok: false, message: `公告标题不能超过 ${ANNOUNCEMENT_TITLE_MAX_LEN} 字` };
    }
    if (body.length > ANNOUNCEMENT_BODY_MAX_LEN) {
      return { ok: false, message: `公告正文不能超过 ${ANNOUNCEMENT_BODY_MAX_LEN} 字` };
    }
    const startsAt =
      form.timing === "scheduled" && form.startsAtInput.trim()
        ? beijingDateTimeLocalToIso(form.startsAtInput)
        : null;
    if (form.timing === "scheduled" && form.startsAtInput.trim() && !startsAt) {
      return { ok: false, message: "定时发布时间格式无效" };
    }
    const endsAt = form.endsAtInput.trim() ? beijingDateTimeLocalToIso(form.endsAtInput) : null;
    if (form.endsAtInput.trim() && !endsAt) {
      return { ok: false, message: "结束时间格式无效" };
    }
    return {
      ok: true,
      payload: {
        id: form.id,
        schoolId,
        expectedRevision: form.expectedRevision,
        action: "save_draft",
        title,
        body,
        important: form.important,
        startsAt,
        endsAt,
      },
    };
  };

  const validateEditorForPublish = (
    form: EditorDraftForm
  ): { ok: true; payload: Omit<AnnouncementMutationInput, "mutationId"> } | { ok: false; message: string } => {
    const title = normalizeAnnouncementTitle(form.title);
    const body = normalizeAnnouncementBody(form.body);
    if (title.length < 1) {
      return { ok: false, message: "请填写公告标题" };
    }
    if (title.length > ANNOUNCEMENT_TITLE_MAX_LEN) {
      return { ok: false, message: `公告标题不能超过 ${ANNOUNCEMENT_TITLE_MAX_LEN} 字` };
    }
    if (body.length < 1) {
      return { ok: false, message: "请填写公告正文" };
    }
    if (body.length > ANNOUNCEMENT_BODY_MAX_LEN) {
      return { ok: false, message: `公告正文不能超过 ${ANNOUNCEMENT_BODY_MAX_LEN} 字` };
    }

    const currentNowMs = now();
    const endsAt = form.endsAtInput.trim() ? beijingDateTimeLocalToIso(form.endsAtInput) : null;
    if (form.endsAtInput.trim() && !endsAt) {
      return { ok: false, message: "结束时间格式无效" };
    }

    if (form.timing === "scheduled") {
      const startsAt = beijingDateTimeLocalToIso(form.startsAtInput);
      if (!startsAt) {
        return { ok: false, message: "请填写有效的定时发布时间（北京时间）" };
      }
      const startsMs = parseIsoTimestampMs(startsAt)!;
      if (startsMs <= currentNowMs) {
        return { ok: false, message: "定时发布时间已过，请选择晚于当前的时间，或改用立即发布" };
      }
      if (endsAt && parseIsoTimestampMs(endsAt)! <= startsMs) {
        return { ok: false, message: "结束时间必须晚于定时发布时间" };
      }
      return {
        ok: true,
        payload: {
          id: form.id,
          schoolId,
          expectedRevision: form.expectedRevision,
          action: "publish_scheduled",
          title,
          body,
          important: form.important,
          startsAt,
          endsAt,
        },
      };
    }

    if (endsAt && parseIsoTimestampMs(endsAt)! <= currentNowMs) {
      return { ok: false, message: "结束时间必须晚于当前时间（或留空表示长期展示）" };
    }

    return {
      ok: true,
      payload: {
        id: form.id,
        schoolId,
        expectedRevision: form.expectedRevision,
        action: "publish_now",
        title,
        body,
        important: form.important,
        endsAt,
      },
    };
  };

  const executeEditorMutation = async (
    payloadWithoutMutation: Omit<AnnouncementMutationInput, "mutationId">,
    options: { closeOnSuccess: boolean; reloadOnlineOnSuccess?: boolean }
  ) => {
    if (isBusy) return;
    const signature = JSON.stringify(payloadWithoutMutation);
    const mutationId = resolveMutationId(signature);
    setSubmitting(true);
    setFormError(null);
    setConflictItem(null);
    try {
      const res = await onMutate({ ...payloadWithoutMutation, mutationId });
      if (res.ok) {
        clearPendingMutation();
        if (options.closeOnSuccess) {
          setEditor(null);
          setEditorMode("form");
        } else if (res.data) {
          const saved = res.data;
          if (options.reloadOnlineOnSuccess) {
            setEditor(buildEditorFormFromItem(saved, now(), { preferOnline: true }));
          } else {
            setEditor((prev) =>
              prev
                ? {
                    ...prev,
                    expectedRevision: saved.revision,
                    sourceItem: saved,
                  }
                : null
            );
          }
          setEditorMode("form");
        }
        return;
      }

      if (res.code === "VERSION_CONFLICT") {
        clearPendingMutation();
        setConflictItem(res.data ?? null);
        setEditorMode("form");
        setFormError(res.message || "该公告已被其他管理操作修改，请先刷新确认最新版本");
        return;
      }

      setEditorMode("form");
      setFormError(res.message || "操作失败，请重试");
    } finally {
      setSubmitting(false);
    }
  };

  const handleSaveDraft = async () => {
    if (!editor || isBusy) return;
    const checked = validateEditorForDraft(editor);
    if (!checked.ok) {
      setFormError(checked.message);
      return;
    }
    await executeEditorMutation(checked.payload, { closeOnSuccess: false });
  };

  const handleDiscardDraft = async () => {
    if (!editor || !editor.sourceItem || isBusy) return;
    await executeEditorMutation(
      {
        id: editor.id,
        schoolId,
        expectedRevision: editor.expectedRevision,
        action: "discard_draft",
      },
      { closeOnSuccess: false, reloadOnlineOnSuccess: true }
    );
  };

  const handleRequestPublishConfirm = () => {
    if (!editor || isBusy) return;
    const checked = validateEditorForPublish(editor);
    if (!checked.ok) {
      setFormError(checked.message);
      return;
    }
    setFormError(null);
    setEditorMode("confirm_publish");
  };

  const handleConfirmPublish = async () => {
    if (!editor || isBusy) return;
    const checked = validateEditorForPublish(editor);
    if (!checked.ok) {
      setEditorMode("form");
      setFormError(checked.message);
      return;
    }
    await executeEditorMutation(checked.payload, { closeOnSuccess: true });
  };

  const handleReloadConflict = () => {
    if (!conflictItem) {
      onRetry();
      return;
    }
    clearPendingMutation();
    setConflictItem(null);
    setFormError(null);
    setEditor(buildEditorFormFromItem(conflictItem, now()));
  };

  const handleConfirmWithdraw = async () => {
    if (!withdrawTarget || isBusy) return;
    const payload: Omit<AnnouncementMutationInput, "mutationId"> = {
      id: withdrawTarget.id,
      schoolId,
      expectedRevision: withdrawTarget.revision,
      action: "withdraw",
    };
    const mutationId = resolveMutationId(JSON.stringify(payload));
    setSubmitting(true);
    setWithdrawError(null);
    try {
      const res = await onMutate({ ...payload, mutationId });
      if (res.ok) {
        clearPendingMutation();
        setWithdrawTarget(null);
      } else {
        if (res.code === "VERSION_CONFLICT") clearPendingMutation();
        setWithdrawError(res.message || "撤回失败，请刷新后重试");
      }
    } finally {
      setSubmitting(false);
    }
  };

  const handleConfirmCancelSchedule = async () => {
    if (!cancelScheduleTarget || isBusy) return;
    const payload: Omit<AnnouncementMutationInput, "mutationId"> = {
      id: cancelScheduleTarget.id,
      schoolId,
      expectedRevision: cancelScheduleTarget.revision,
      action: "cancel_scheduled",
    };
    const mutationId = resolveMutationId(JSON.stringify(payload));
    setSubmitting(true);
    setCancelScheduleError(null);
    try {
      const res = await onMutate({ ...payload, mutationId });
      if (res.ok) {
        clearPendingMutation();
        setCancelScheduleTarget(null);
      } else {
        if (res.code === "VERSION_CONFLICT") clearPendingMutation();
        setCancelScheduleError(res.message || "取消定时计划失败，请刷新后重试");
      }
    } finally {
      setSubmitting(false);
    }
  };

  const editorDerived = editor?.sourceItem
    ? deriveAnnouncementState(editor.sourceItem, nowMs)
    : null;
  const editorHasOnlineDirtyDraft = Boolean(
    editor?.sourceItem?.draft &&
      editorDerived &&
      (editorDerived.status === "active" || editorDerived.status === "scheduled")
  );
  const editorTitleCount = editor ? normalizeAnnouncementTitle(editor.title).length : 0;
  const editorBodyCount = editor ? normalizeAnnouncementBody(editor.body).length : 0;

  return (
    <section
      className="admin-panel"
      role="tabpanel"
      id="admin-panel-announcements"
      aria-labelledby="admin-tab-announcements"
    >
      <div className="admin-section-head">
        <div className="admin-section-head__text">
          <h2 className="admin-section-head__title">公告</h2>
          <p className="admin-section-head__desc">
            发布后，全校同学可在个人中心与网页登录页右上角的铃铛中查看。
          </p>
        </div>
        <button
          type="button"
          className="subpage-topbar__action subpage-topbar__action--primary admin-section-head__action"
          disabled={isBusy}
          onClick={openCreate}
          data-testid="admin-ann-create-btn"
        >
          <Megaphone size={14} strokeWidth={2.1} aria-hidden="true" />
          <span>新建公告</span>
        </button>
      </div>

      {announcements.length > 0 && (
        <div className="ann-admin-filters" role="tablist" aria-label="按公告状态筛选">
          {FILTER_OPTIONS.map((option) => (
            <button
              key={option.id}
              type="button"
              role="tab"
              aria-selected={filter === option.id}
              className={`ann-admin-filter${filter === option.id ? " is-active" : ""}`}
              onClick={() => setFilter(option.id)}
              data-testid={`admin-ann-filter-${option.id}`}
            >
              <span>{option.label}</span>
              <span className="ann-admin-filter__count tabular">{counts[option.id]}</span>
            </button>
          ))}
        </div>
      )}

      {error && announcements.length === 0 ? (
        <EmptyStateCard
          tone="error"
          role="alert"
          icon={<CircleAlert size={17} strokeWidth={1.8} />}
          title="公告读取失败"
          description={error}
          actions={[{ label: "重试", onClick: onRetry }]}
        />
      ) : announcements.length === 0 ? (
        <EmptyStateCard
          icon={<Megaphone size={17} strokeWidth={1.8} />}
          title="还没有公告"
          description="点「新建公告」创建草稿或立即发布，同学在个人中心与网页登录页右上角铃铛即可查看。"
        />
      ) : filteredItems.length === 0 ? (
        <EmptyStateCard
          tone="inset"
          icon={<Megaphone size={17} strokeWidth={1.8} />}
          title="当前筛选下没有公告"
          description="可切换状态筛选或查看全部公告。"
          actions={[{ label: "查看全部", variant: "ghost", onClick: () => setFilter("all") }]}
        />
      ) : (
        <div className="admin-list">
          <div className="admin-list__row admin-list__row--head">
            <h3 className="cloud-card__title">公告列表</h3>
            <span className="admin-muted tabular">
              {filter === "all" ? `共 ${total} 条` : `当前 ${filteredItems.length} / 共 ${total} 条`}
            </span>
          </div>

          {filteredItems.map(({ item, derived }) => {
            const summary = getRowDisplayContent(item, derived);
            const displayTitle = summary.title || "（未命名草稿）";
            const statusLabel = STATUS_LABELS[derived.status];
            const isOnline = derived.status === "active" || derived.status === "scheduled";
            const canCancelSchedule =
              derived.status === "scheduled" || derived.hasPendingUpdate;
            const isExpired = derived.status === "expired";
            const isWithdrawn = derived.status === "withdrawn";

            const timeDetails: string[] = [];
            if (derived.visibleRelease) {
              timeDetails.push(`发布 ${formatBeijingDateTime(derived.visibleRelease.publishedAt)}`);
              if (derived.visibleRelease.endsAt) {
                timeDetails.push(`截止 ${formatBeijingDateTime(derived.visibleRelease.endsAt)}`);
              }
            }
            if (derived.futureScheduled) {
              timeDetails.push(
                derived.status === "active"
                  ? `待发布更新 ${formatBeijingDateTime(derived.futureScheduled.publishedAt)}`
                  : `计划 ${formatBeijingDateTime(derived.futureScheduled.publishedAt)} 发布`
              );
            }
            if (isExpired && (item.scheduled?.endsAt || item.published?.endsAt)) {
              const ended = item.scheduled?.endsAt ?? item.published?.endsAt;
              timeDetails.push(`已于 ${formatBeijingDateTime(ended)} 结束`);
            }
            timeDetails.push(`修改 ${formatBeijingDateTime(item.updatedAt)}`);

            return (
              <div
                key={item.id}
                className="admin-list__row"
                data-testid={`admin-ann-row-${item.id}`}
              >
                <div className="admin-list__main">
                  <div className="ann-admin-badges">
                    <span
                      className={`admin-chip ${
                        derived.status === "active"
                          ? "admin-chip--active"
                          : "admin-chip--muted"
                      }`}
                    >
                      {statusLabel}
                    </span>
                    <span
                      className={`ann-badge ${
                        summary.important ? "ann-badge--important" : "ann-badge--normal"
                      }`}
                    >
                      {summary.important ? "重要" : "普通"}
                    </span>
                    {derived.hasPendingUpdate && (
                      <span className="admin-chip admin-chip--active">有待发布更新</span>
                    )}
                    {derived.hasUnpublishedChanges && (
                      <span className="admin-chip admin-chip--muted">有未发布修改</span>
                    )}
                  </div>
                  <span className="admin-list__title">{displayTitle}</span>
                  <span className="admin-list__meta tabular">
                    r{item.revision} · {timeDetails.join(" · ")}
                  </span>
                </div>

                <div className="admin-list__side">
                  <button
                    type="button"
                    className="btn-ghost admin-row-btn"
                    disabled={isBusy}
                    onClick={() => setRowPreview(item)}
                    data-testid={`admin-ann-preview-${item.id}`}
                  >
                    <Eye size={13} strokeWidth={2} aria-hidden="true" />
                    <span>预览</span>
                  </button>

                  {isExpired || isWithdrawn ? (
                    <button
                      type="button"
                      className="btn-ghost admin-row-btn"
                      disabled={isBusy}
                      onClick={() => openEdit(item, isExpired)}
                      data-testid={`admin-ann-republish-${item.id}`}
                    >
                      <RotateCcw size={13} strokeWidth={2} aria-hidden="true" />
                      <span>重新发布</span>
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="btn-ghost admin-row-btn"
                      disabled={isBusy}
                      onClick={() => openEdit(item, false)}
                      data-testid={`admin-ann-edit-${item.id}`}
                    >
                      <Pencil size={13} strokeWidth={2} aria-hidden="true" />
                      <span>编辑</span>
                    </button>
                  )}

                  {canCancelSchedule && (
                    <button
                      type="button"
                      className="btn-ghost admin-row-btn"
                      disabled={isBusy}
                      onClick={() => {
                        clearPendingMutation();
                        setCancelScheduleError(null);
                        setCancelScheduleTarget(item);
                      }}
                      data-testid={`admin-ann-cancel-schedule-${item.id}`}
                    >
                      <CalendarClock size={13} strokeWidth={2} aria-hidden="true" />
                      <span>取消定时</span>
                    </button>
                  )}

                  {isOnline && (
                    <button
                      type="button"
                      className="btn-ghost admin-row-btn"
                      disabled={isBusy}
                      onClick={() => {
                        clearPendingMutation();
                        setWithdrawError(null);
                        setWithdrawTarget(item);
                      }}
                      data-testid={`admin-ann-withdraw-${item.id}`}
                    >
                      撤回
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}

      {hasMore && (
        <div className="ann-admin-load-more">
          <button
            type="button"
            className="btn-secondary"
            disabled={isBusy || loadingMore}
            onClick={onLoadMore}
          >
            {loadingMore ? "加载中…" : "加载更多公告"}
          </button>
        </div>
      )}

      <div className="cloud-card admin-guide">
        <span className="admin-guide__icon" aria-hidden="true">
          <Megaphone size={17} strokeWidth={1.8} />
        </span>
        <div className="admin-guide__body">
          <h3 className="cloud-card__title">公告展示与提醒规则</h3>
          <p className="cloud-card__subtitle">
            全校同学可在个人中心与网页登录页右上角的铃铛中查看本校公告。普通公告只显示未读红点，重要公告会自动提醒未读同学一次；修订原公告或保存草稿不会重置已读与已提醒状态，需要重新全员提醒时请新建一条公告。
          </p>
        </div>
      </div>

      {/* 新建 / 编辑 / 预览 / 发布确认 共用单一 ModalSheet */}
      <ModalSheet
        open={Boolean(editor)}
        onClose={closeEditor}
        disableDismiss={isBusy}
        labelledBy="admin-ann-editor-title"
        variant={viewport === "mobile" ? "sheet" : "dialog"}
        panelTestId="admin-ann-editor-modal"
      >
        {editor && (
          <>
            <div className="shared-modal__head">
              <div className="shared-modal__head-text">
                <h2 id="admin-ann-editor-title" className="shared-modal__title">
                  {editorMode === "preview"
                    ? "预览公告"
                    : editorMode === "confirm_publish"
                      ? "确认发布公告"
                      : editor.sourceItem
                        ? editor.republishFromExpired
                          ? "重新发布公告"
                          : "编辑公告"
                        : "新建公告"}
                </h2>
                <p className="shared-modal__subtitle">
                  {editorMode === "preview"
                    ? "核对标题、换行与展示时间，预览不会写入数据库。"
                    : editorMode === "confirm_publish"
                      ? "请核对以下发布信息，确认后立即提交至服务端。"
                      : editor.sourceItem
                        ? "保存草稿不影响线上当前展示内容；发布后将沿用同一公告 ID。"
                        : "支持先保存草稿，核对无误后再立即或定时发布。"}
                </p>
              </div>
              <button
                type="button"
                className="shared-modal__close"
                disabled={isBusy}
                onClick={closeEditor}
                aria-label="关闭"
              >
                <X size={18} strokeWidth={2} aria-hidden="true" />
              </button>
            </div>

            {editorMode === "preview" ? (
              <>
                <div className="shared-modal__scroll admin-modal-body">
                  <AnnouncementContentView
                    adminPreview
                    title={normalizeAnnouncementTitle(editor.title)}
                    body={normalizeAnnouncementBody(editor.body)}
                    important={editor.important}
                    publishedAt={
                      editor.timing === "scheduled"
                        ? beijingDateTimeLocalToIso(editor.startsAtInput)
                        : null
                    }
                    endsAt={beijingDateTimeLocalToIso(editor.endsAtInput)}
                    timeLabel={
                      editor.timing === "scheduled" && editor.startsAtInput
                        ? `计划发布于 ${formatBeijingDateTime(beijingDateTimeLocalToIso(editor.startsAtInput), { includeYear: true })}（北京时间）`
                        : "发布时间：立即生效（北京时间）"
                    }
                  />
                </div>
                <div className="admin-modal-actions">
                  <button
                    type="button"
                    className="btn-secondary"
                    disabled={isBusy}
                    onClick={() => setEditorMode("form")}
                  >
                    返回编辑
                  </button>
                  <button
                    type="button"
                    className="btn-primary"
                    disabled={isBusy}
                    onClick={handleRequestPublishConfirm}
                  >
                    去发布
                  </button>
                </div>
              </>
            ) : editorMode === "confirm_publish" ? (
              <>
                <div className="shared-modal__scroll admin-modal-body">
                  {formError && (
                    <div className="feedback-banner feedback-banner--error" role="alert">
                      <span>{formError}</span>
                    </div>
                  )}
                  <div className="ann-admin-confirm-card">
                    <dl className="ann-admin-confirm-list">
                      <div className="ann-admin-confirm-row">
                        <dt>发布方式</dt>
                        <dd>
                          {editor.sourceItem
                            ? "更新原公告（沿用原公告 ID）"
                            : "新建全校公告"}
                        </dd>
                      </div>
                      <div className="ann-admin-confirm-row">
                        <dt>公告标题</dt>
                        <dd>{normalizeAnnouncementTitle(editor.title)}</dd>
                      </div>
                      <div className="ann-admin-confirm-row">
                        <dt>重要程度</dt>
                        <dd>{editor.important ? "重要公告" : "普通公告"}</dd>
                      </div>
                      <div className="ann-admin-confirm-row">
                        <dt>生效时间</dt>
                        <dd className="tabular">
                          {editor.timing === "scheduled"
                            ? `${formatBeijingDateTime(beijingDateTimeLocalToIso(editor.startsAtInput), { includeYear: true })}（北京时间）`
                            : "立即生效"}
                        </dd>
                      </div>
                      <div className="ann-admin-confirm-row">
                        <dt>结束时间</dt>
                        <dd className="tabular">
                          {editor.endsAtInput
                            ? `${formatBeijingDateTime(beijingDateTimeLocalToIso(editor.endsAtInput), { includeYear: true })}（北京时间）`
                            : "长期展示"}
                        </dd>
                      </div>
                    </dl>
                    <p className="ann-admin-confirm-note">
                      {editor.important
                        ? "重要公告会向尚未读过本条公告的同学自动弹窗提醒一次；已有已读或已提醒状态不会重置。"
                        : "普通公告不会自动弹窗，仅在同学铃铛处产生未读红点。"}
                      {editor.sourceItem
                        ? " 本次操作为更新原公告，不会重置任何同学的已读或已提醒记录。"
                        : ""}
                    </p>
                  </div>
                </div>
                <div className="admin-modal-actions">
                  <button
                    type="button"
                    className="btn-secondary"
                    disabled={isBusy}
                    onClick={() => setEditorMode("form")}
                  >
                    返回修改
                  </button>
                  <button
                    type="button"
                    className="btn-primary"
                    disabled={isBusy}
                    onClick={() => void handleConfirmPublish()}
                    data-testid="admin-ann-confirm-publish-btn"
                  >
                    {submitting
                      ? "提交中…"
                      : editor.timing === "scheduled"
                        ? "确认定时发布"
                        : "确认立即发布"}
                  </button>
                </div>
              </>
            ) : (
              <>
                <div className="shared-modal__scroll admin-modal-body">
                  {conflictItem ? (
                    <div
                      className="ann-admin-conflict-box"
                      role="alert"
                      data-testid="admin-ann-conflict-alert"
                    >
                      <span>
                        {formError ??
                          `该公告已被其他管理操作修改（服务端最新为 r${conflictItem.revision}），当前未覆盖你的输入。`}
                      </span>
                      <div>
                        <button
                          type="button"
                          className="btn-secondary admin-row-btn"
                          disabled={isBusy}
                          onClick={handleReloadConflict}
                        >
                          加载服务端最新版本
                        </button>
                      </div>
                    </div>
                  ) : (
                    formError && (
                      <div className="feedback-banner feedback-banner--error" role="alert">
                        <span>{formError}</span>
                      </div>
                    )
                  )}

                  {editorHasOnlineDirtyDraft && (
                    <div
                      className="ann-admin-dirty-banner"
                      role="note"
                      data-testid="admin-ann-dirty-banner"
                    >
                      <span className="ann-admin-dirty-banner__text">
                        已保存的修改尚未发布，线上仍展示旧版。你可以预览当前草稿、继续编辑后发布，或放弃草稿回到线上版本。
                      </span>
                      <div className="ann-admin-dirty-banner__actions">
                        <button
                          type="button"
                          className="btn-secondary admin-row-btn"
                          disabled={isBusy}
                          onClick={() => setEditorMode("preview")}
                        >
                          预览当前草稿
                        </button>
                        <button
                          type="button"
                          className="btn-ghost admin-row-btn"
                          disabled={isBusy}
                          onClick={() => void handleDiscardDraft()}
                          data-testid="admin-ann-discard-draft-btn"
                        >
                          放弃草稿回到线上版本
                        </button>
                      </div>
                    </div>
                  )}

                  {editor.republishFromExpired && (
                    <div className="ann-preview-banner" role="note">
                      原公告已过期，已载入正文内容。请确认生效时间与结束时间（可留空长期展示）后再重新发布。
                    </div>
                  )}

                  <div className="cloud-field">
                    <div className="admin-field-row">
                      <label className="cloud-field__label" htmlFor="admin-ann-title">
                        公告标题
                      </label>
                      <span className="admin-field-hint tabular">
                        {editorTitleCount} / {ANNOUNCEMENT_TITLE_MAX_LEN}
                      </span>
                    </div>
                    <input
                      id="admin-ann-title"
                      type="text"
                      maxLength={ANNOUNCEMENT_TITLE_MAX_LEN}
                      className="cloud-input"
                      placeholder="例如：本周六凌晨系统维护通知"
                      disabled={isBusy}
                      value={editor.title}
                      onChange={(e) => patchEditor({ title: e.target.value })}
                    />
                  </div>

                  <div className="cloud-field">
                    <div className="admin-field-row">
                      <label className="cloud-field__label" htmlFor="admin-ann-body">
                        公告正文（纯文本，保留换行）
                      </label>
                      <span className="admin-field-hint tabular">
                        {editorBodyCount} / {ANNOUNCEMENT_BODY_MAX_LEN}
                      </span>
                    </div>
                    <textarea
                      id="admin-ann-body"
                      maxLength={ANNOUNCEMENT_BODY_MAX_LEN}
                      className="admin-textarea admin-textarea--text"
                      placeholder="写清楚时间、影响范围和注意事项即可"
                      disabled={isBusy}
                      value={editor.body}
                      onChange={(e) => patchEditor({ body: e.target.value })}
                    />
                  </div>

                  <div className="cloud-field">
                    <span className="cloud-field__label">重要程度</span>
                    <div
                      className="ann-admin-choice-group"
                      role="radiogroup"
                      aria-label="选择公告重要程度"
                    >
                      <button
                        type="button"
                        role="radio"
                        aria-checked={!editor.important}
                        disabled={isBusy}
                        className={`ann-admin-choice${!editor.important ? " is-active" : ""}`}
                        onClick={() => patchEditor({ important: false })}
                      >
                        普通公告
                      </button>
                      <button
                        type="button"
                        role="radio"
                        aria-checked={editor.important}
                        disabled={isBusy}
                        className={`ann-admin-choice${editor.important ? " is-active" : ""}`}
                        onClick={() => patchEditor({ important: true })}
                      >
                        重要公告
                      </button>
                    </div>
                    <span className="admin-field-hint">
                      {editor.important
                        ? "除未读红点外，将向尚未读过的同学自动弹窗提醒一次。"
                        : "仅在同学铃铛处产生未读红点，不自动弹窗。"}
                    </span>
                  </div>

                  <div className="cloud-field">
                    <span className="cloud-field__label">发布时机</span>
                    <div
                      className="ann-admin-choice-group"
                      role="radiogroup"
                      aria-label="选择发布时机"
                    >
                      <button
                        type="button"
                        role="radio"
                        aria-checked={editor.timing === "now"}
                        disabled={isBusy}
                        className={`ann-admin-choice${editor.timing === "now" ? " is-active" : ""}`}
                        onClick={() => patchEditor({ timing: "now" })}
                      >
                        立即发布
                      </button>
                      <button
                        type="button"
                        role="radio"
                        aria-checked={editor.timing === "scheduled"}
                        disabled={isBusy}
                        className={`ann-admin-choice${editor.timing === "scheduled" ? " is-active" : ""}`}
                        onClick={() => patchEditor({ timing: "scheduled" })}
                      >
                        定时发布
                      </button>
                    </div>
                  </div>

                  {editor.timing === "scheduled" && (
                    <label className="cloud-field">
                      <span className="cloud-field__label">定时发布时间（北京时间）</span>
                      <input
                        type="datetime-local"
                        className="cloud-input"
                        disabled={isBusy}
                        value={editor.startsAtInput}
                        onChange={(e) => patchEditor({ startsAtInput: e.target.value })}
                        data-testid="admin-ann-starts-at"
                      />
                    </label>
                  )}

                  <div className="cloud-field">
                    <div className="admin-field-row">
                      <label className="cloud-field__label" htmlFor="admin-ann-ends-at">
                        结束时间（北京时间，留空长期展示）
                      </label>
                      {editor.endsAtInput && (
                        <button
                          type="button"
                          className="admin-inline-link"
                          disabled={isBusy}
                          onClick={() => patchEditor({ endsAtInput: "" })}
                        >
                          清除
                        </button>
                      )}
                    </div>
                    <input
                      id="admin-ann-ends-at"
                      type="datetime-local"
                      className="cloud-input"
                      disabled={isBusy}
                      value={editor.endsAtInput}
                      onChange={(e) => patchEditor({ endsAtInput: e.target.value })}
                    />
                  </div>
                </div>

                <div className="ann-admin-editor-actions">
                  <div className="ann-admin-editor-actions__left">
                    <button
                      type="button"
                      className="btn-ghost"
                      disabled={isBusy}
                      onClick={() => setEditorMode("preview")}
                      data-testid="admin-ann-preview-btn"
                    >
                      <Eye size={14} strokeWidth={2} aria-hidden="true" />
                      <span>预览</span>
                    </button>
                    <button
                      type="button"
                      className="btn-secondary"
                      disabled={isBusy}
                      onClick={() => void handleSaveDraft()}
                      data-testid="admin-ann-save-draft-btn"
                    >
                      {submitting ? "保存中…" : "保存草稿"}
                    </button>
                  </div>
                  <div className="ann-admin-editor-actions__right">
                    <button
                      type="button"
                      className="btn-secondary"
                      disabled={isBusy}
                      onClick={closeEditor}
                    >
                      取消
                    </button>
                    <button
                      type="button"
                      className="btn-primary"
                      disabled={isBusy}
                      onClick={handleRequestPublishConfirm}
                      data-testid="admin-ann-publish-btn"
                    >
                      {editor.timing === "scheduled" ? "定时发布" : "发布"}
                    </button>
                  </div>
                </div>
              </>
            )}
          </>
        )}
      </ModalSheet>

      {/* 列表行独立预览弹窗（无副作用） */}
      <ModalSheet
        open={Boolean(rowPreview)}
        onClose={() => setRowPreview(null)}
        labelledBy="admin-ann-row-preview-title"
        variant={viewport === "mobile" ? "sheet" : "dialog"}
        panelTestId="admin-ann-row-preview-modal"
      >
        {rowPreview && (() => {
          const derived = deriveAnnouncementState(rowPreview, nowMs);
          const content = getRowDisplayContent(rowPreview, derived);
          return (
            <>
              <div className="shared-modal__head">
                <div className="shared-modal__head-text">
                  <h2 id="admin-ann-row-preview-title" className="shared-modal__title">
                    公告预览
                  </h2>
                  <p className="shared-modal__subtitle">
                    当前状态：{STATUS_LABELS[derived.status]}
                    {derived.hasUnpublishedChanges ? " · 另有未发布草稿" : ""}
                  </p>
                </div>
                <button
                  type="button"
                  className="shared-modal__close"
                  onClick={() => setRowPreview(null)}
                  aria-label="关闭预览"
                >
                  <X size={18} strokeWidth={2} aria-hidden="true" />
                </button>
              </div>
              <div className="shared-modal__scroll">
                <AnnouncementContentView
                  adminPreview
                  title={content.title}
                  body={content.body}
                  important={content.important}
                  publishedAt={content.publishedAt}
                  endsAt={content.endsAt}
                />
              </div>
              <div className="admin-modal-actions">
                <button
                  type="button"
                  className="btn-secondary"
                  onClick={() => setRowPreview(null)}
                >
                  关闭
                </button>
                <button
                  type="button"
                  className="btn-primary"
                  onClick={() => {
                    const target = rowPreview;
                    setRowPreview(null);
                    openEdit(target, derived.status === "expired");
                  }}
                >
                  进入编辑
                </button>
              </div>
            </>
          );
        })()}
      </ModalSheet>

      {/* 撤回确认弹窗 */}
      <ModalSheet
        open={Boolean(withdrawTarget)}
        onClose={() => {
          if (!isBusy) {
            setWithdrawTarget(null);
            setWithdrawError(null);
          }
        }}
        disableDismiss={isBusy}
        labelledBy="admin-ann-withdraw-title"
        variant={viewport === "mobile" ? "sheet" : "dialog"}
      >
        {withdrawTarget && (
          <>
            <div className="shared-modal__head">
              <div className="shared-modal__head-text">
                <h2 id="admin-ann-withdraw-title" className="shared-modal__title">
                  撤回这条公告？
                </h2>
                <p className="shared-modal__subtitle">
                  撤回后将立即从用户公告列表消失，正文会保留为草稿供后续修改；已有用户阅读状态不会被重置。
                </p>
              </div>
              <button
                type="button"
                className="shared-modal__close"
                disabled={isBusy}
                onClick={() => {
                  setWithdrawTarget(null);
                  setWithdrawError(null);
                }}
                aria-label="关闭"
              >
                <X size={18} strokeWidth={2} aria-hidden="true" />
              </button>
            </div>
            <div className="shared-modal__scroll">
              {withdrawError && (
                <div className="feedback-banner feedback-banner--error" role="alert">
                  <span>{withdrawError}</span>
                </div>
              )}
              <div className="cloud-code-box admin-textarea--text">
                {getRowDisplayContent(
                  withdrawTarget,
                  deriveAnnouncementState(withdrawTarget, nowMs)
                ).title || "（未命名公告）"}
              </div>
            </div>
            <div className="admin-modal-actions">
              <button
                type="button"
                className="btn-secondary"
                disabled={isBusy}
                onClick={() => {
                  setWithdrawTarget(null);
                  setWithdrawError(null);
                }}
              >
                取消
              </button>
              <button
                type="button"
                className="cloud-btn-critical"
                disabled={isBusy}
                onClick={() => void handleConfirmWithdraw()}
                data-testid="admin-ann-confirm-withdraw-btn"
              >
                {submitting ? "处理中…" : "确认撤回"}
              </button>
            </div>
          </>
        )}
      </ModalSheet>

      {/* 取消定时发布确认弹窗 */}
      <ModalSheet
        open={Boolean(cancelScheduleTarget)}
        onClose={() => {
          if (!isBusy) {
            setCancelScheduleTarget(null);
            setCancelScheduleError(null);
          }
        }}
        disableDismiss={isBusy}
        labelledBy="admin-ann-cancel-schedule-title"
        variant={viewport === "mobile" ? "sheet" : "dialog"}
      >
        {cancelScheduleTarget && (
          <>
            <div className="shared-modal__head">
              <div className="shared-modal__head-text">
                <h2 id="admin-ann-cancel-schedule-title" className="shared-modal__title">
                  取消待发布的定时计划？
                </h2>
                <p className="shared-modal__subtitle">
                  取消后该定时版本不会自动生效，内容会保留到草稿中；若当前已有展示中的版本，将继续保持展示。
                </p>
              </div>
              <button
                type="button"
                className="shared-modal__close"
                disabled={isBusy}
                onClick={() => {
                  setCancelScheduleTarget(null);
                  setCancelScheduleError(null);
                }}
                aria-label="关闭"
              >
                <X size={18} strokeWidth={2} aria-hidden="true" />
              </button>
            </div>
            <div className="shared-modal__scroll">
              {cancelScheduleError && (
                <div className="feedback-banner feedback-banner--error" role="alert">
                  <span>{cancelScheduleError}</span>
                </div>
              )}
              <div className="cloud-code-box admin-textarea--text">
                {cancelScheduleTarget.scheduled?.title || "（待发布计划）"}
              </div>
            </div>
            <div className="admin-modal-actions">
              <button
                type="button"
                className="btn-secondary"
                disabled={isBusy}
                onClick={() => {
                  setCancelScheduleTarget(null);
                  setCancelScheduleError(null);
                }}
              >
                取消
              </button>
              <button
                type="button"
                className="btn-primary"
                disabled={isBusy}
                onClick={() => void handleConfirmCancelSchedule()}
                data-testid="admin-ann-confirm-cancel-schedule-btn"
              >
                {submitting ? "处理中…" : "确认取消定时"}
              </button>
            </div>
          </>
        )}
      </ModalSheet>
    </section>
  );
}
