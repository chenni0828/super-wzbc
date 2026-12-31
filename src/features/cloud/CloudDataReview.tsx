import { useEffect, useMemo, useState } from "react";
import { ChevronDown, ChevronUp, CloudDownload, X } from "lucide-react";
import { useViewportMode } from "../../platform/viewport";
import { formatShanghaiDateTime } from "../../shared/time";
import { ModalSheet } from "../../shared/ModalSheet";
import { SelectField } from "../../shared/SelectField";
import type {
  BackupPointView,
  CloudLogoutPreview,
  CloudSpaceDataSummary,
  LoginMergeDecision,
  LoginReviewItem,
  LoginReviewPreview,
} from "./api";

const CATEGORY_LABELS: Record<string, string> = {
  bank: "题库",
  countdown: "倒计时",
  schedule_course: "课表课程",
  schedule_unscheduled: "未排课课程",
  campus_exam: "考试安排",
  task: "待办任务",
  navigation_layout: "个性化设置",
};

interface ModuleGroupDef {
  id: string;
  label: string;
  categories: readonly string[];
}

const MODULE_GROUPS: readonly ModuleGroupDef[] = [
  { id: "bank", label: "题库", categories: ["bank"] },
  { id: "countdown", label: "倒计时", categories: ["countdown"] },
  {
    id: "schedule",
    label: "课表课程",
    categories: ["schedule_course", "schedule_unscheduled"],
  },
  { id: "campus_exam", label: "考试安排", categories: ["campus_exam"] },
  { id: "task", label: "待办任务", categories: ["task"] },
  { id: "navigation_layout", label: "个性化设置", categories: ["navigation_layout"] },
];

const STATUS_LABELS: Record<string, string> = {
  local_only: "仅本机存在",
  remote_only: "仅云端存在",
  different: "内容不同",
};

const FIELD_LABELS: Record<string, string> = {
  name: "名称",
  description: "简介",
  questionCount: "题目数量",
  officialVersion: "题库版本",
  answeredCount: "已答题数",
  favoriteCount: "收藏题数",
  noteCount: "有笔记的题数",
  learningEventCount: "学习记录数",
  examCount: "模拟考场数",
  title: "标题",
  targetDate: "目标日期",
  category: "分类",
  repeatRule: "重复规则",
  note: "备注",
  isPinned: "置顶",
  teacher: "教师",
  location: "地点",
  weeksText: "周次",
  startsAt: "开始时间",
  endsAt: "结束时间",
  status: "状态",
  dueAt: "截止时间",
  navigationLayout: "导航入口",
};

const GUEST_LOCAL_ONLY_OPTIONS = [
  { value: "skip", label: "暂不认领" },
  { value: "keep_local", label: "认领到当前账号" },
];

const GUEST_CONFLICT_OPTIONS = [
  { value: "skip", label: "暂不认领" },
  { value: "keep_both", label: "认领并保留双份" },
];

const UNIFIED_GUEST_CONFLICT_OPTIONS = [
  { value: "skip", label: "暂不处理" },
  { value: "keep_local", label: "采用本机游客版" },
  { value: "use_remote", label: "采用云端版" },
  { value: "keep_both", label: "保留双份" },
];

const UNIFIED_GUEST_SINGLE_CONFLICT_OPTIONS = [
  { value: "skip", label: "暂不处理" },
  { value: "keep_local", label: "采用本机游客版" },
  { value: "use_remote", label: "采用云端版" },
];

const ACCOUNT_DIFFERENT_OPTIONS = [
  { value: "skip", label: "暂不处理" },
  { value: "keep_local", label: "保留本机" },
  { value: "use_remote", label: "采用云端" },
  { value: "keep_both", label: "保留双份" },
];

const ACCOUNT_LOCAL_ONLY_OPTIONS = [
  { value: "keep_local", label: "保留本机" },
  { value: "skip", label: "暂不处理" },
];

const ACCOUNT_REMOTE_ONLY_OPTIONS = [
  { value: "use_remote", label: "下载到本机" },
  { value: "skip", label: "暂不下载" },
];

const ACCOUNT_DIFFERENT_SINGLE_CHOICE_OPTIONS = [
  { value: "skip", label: "暂不处理" },
  { value: "keep_local", label: "保留本机" },
  { value: "use_remote", label: "采用云端" },
];

function isReviewConflict(item: LoginReviewItem) {
  return item.status === "different" || Boolean(item.sameOfficialSource);
}

export function guestDecisionOptions(item: LoginReviewItem, hasRemote = false) {
  if (item.remoteEntityId && hasRemote && item.remoteHash) {
    return UNIFIED_GUEST_CONFLICT_OPTIONS.filter((option) => option.value !== "keep_local");
  }
  if (item.sameOfficialSource && item.status === "local_only") {
    return [
      { value: "skip", label: "暂不认领" },
      { value: "keep_local", label: "迁入为独立副本" },
    ];
  }
  if (hasRemote && item.status === "different" && item.remoteHash) {
    return item.category === "navigation_layout"
      ? UNIFIED_GUEST_SINGLE_CONFLICT_OPTIONS
      : UNIFIED_GUEST_CONFLICT_OPTIONS;
  }
  if (item.category === "navigation_layout") {
    return GUEST_LOCAL_ONLY_OPTIONS;
  }
  return item.status === "different" ? GUEST_CONFLICT_OPTIONS : GUEST_LOCAL_ONLY_OPTIONS;
}

function accountDecisionOptions(item: LoginReviewItem) {
  if (item.remoteEntityId) {
    return [
      { value: "skip", label: "暂不处理" },
      { value: "use_remote", label: "用云端替换本机" },
      { value: "keep_both", label: "保留双份" },
    ];
  }
  if (item.status === "local_only") return ACCOUNT_LOCAL_ONLY_OPTIONS;
  if (item.status === "remote_only") return ACCOUNT_REMOTE_ONLY_OPTIONS;
  if (item.category === "navigation_layout") {
    return ACCOUNT_DIFFERENT_SINGLE_CHOICE_OPTIONS;
  }
  return ACCOUNT_DIFFERENT_OPTIONS;
}

function optionsForItem(item: LoginReviewItem, hasRemote: boolean) {
  return item.sourceSpace === "local"
    ? guestDecisionOptions(item, hasRemote)
    : accountDecisionOptions(item);
}

function pretty(value: unknown): string {
  if (value === null || value === undefined) return "无";
  const text = typeof value === "string" ? value : JSON.stringify(value);
  return text.length > 240 ? `${text.slice(0, 240)}…` : text;
}

function formatTime(value: string | null): string {
  return formatShanghaiDateTime(value) ?? "时间未知";
}

function hasSummaryData(summary: CloudSpaceDataSummary | null | undefined): boolean {
  if (!summary) return false;
  return (
    summary.banks > 0 ||
    summary.countdowns > 0 ||
    summary.scheduleCourses > 0 ||
    summary.scheduleUnscheduledCourses > 0 ||
    summary.campusExams > 0 ||
    summary.tasks > 0
  );
}

function summaryText(summary: CloudSpaceDataSummary): string {
  const parts: string[] = [];
  if (summary.banks) parts.push(`${summary.banks} 个题库`);
  if (summary.countdowns) parts.push(`${summary.countdowns} 个倒计时`);
  if (summary.scheduleCourses + summary.scheduleUnscheduledCourses) {
    parts.push(`${summary.scheduleCourses + summary.scheduleUnscheduledCourses} 门课程`);
  }
  if (summary.campusExams) parts.push(`${summary.campusExams} 场考试`);
  if (summary.tasks) {
    parts.push(
      `${summary.tasks} 条待办（待处理 ${summary.tasksPending}、逾期 ${summary.tasksOverdue}、已完成 ${summary.tasksCompleted}）`
    );
  }
  return parts.length ? parts.join("、") : "暂无数据";
}

type MacroPresetId =
  | "migrate_all"
  | "skip_all"
  | "smart_merge"
  | "use_remote_all"
  | "keep_local_all"
  | "custom";

function computePresetChoices(
  items: readonly LoginReviewItem[],
  preset: MacroPresetId,
  hasRemote: boolean
): Record<string, string> {
  const next: Record<string, string> = {};
  for (const item of items) {
    if (item.sameOfficialSource && preset !== "use_remote_all") {
      next[item.itemId] = "skip";
    } else if (preset === "migrate_all") {
      if (item.sourceSpace === "local") {
        next[item.itemId] =
          item.status === "different" && item.category !== "navigation_layout"
            ? "keep_both"
            : "keep_local";
      } else {
        next[item.itemId] = item.status === "remote_only" ? "use_remote" : "keep_local";
      }
    } else if (preset === "skip_all") {
      next[item.itemId] = "skip";
    } else if (preset === "smart_merge") {
      if (item.status === "local_only") next[item.itemId] = "keep_local";
      else if (item.status === "remote_only") next[item.itemId] = "use_remote";
      else next[item.itemId] = "skip";
    } else if (preset === "use_remote_all") {
      next[item.itemId] = item.remoteHash ? "use_remote" : "skip";
    } else if (preset === "keep_local_all") {
      if (item.status === "remote_only") {
        next[item.itemId] = "skip";
      } else if (item.sourceSpace === "local" && item.status === "different" && (!hasRemote || !item.remoteHash)) {
        next[item.itemId] = item.category === "navigation_layout" ? "keep_local" : "keep_both";
      } else {
        next[item.itemId] = "keep_local";
      }
    }
  }
  return next;
}

function resolveBatchValueForItem(
  item: LoginReviewItem,
  action: "keep_local" | "use_remote" | "keep_both" | "skip",
  hasRemote: boolean
): string {
  const allowed = new Set(optionsForItem(item, hasRemote).map((opt) => opt.value));
  if (item.sameOfficialSource && action === "keep_local") return "skip";
  if (allowed.has(action)) return action;
  if (action === "keep_both") {
    if (allowed.has("keep_local")) return "keep_local";
    if (allowed.has("use_remote")) return "use_remote";
  }
  if (action === "keep_local" && item.status === "different" && allowed.has("keep_both")) {
    return "keep_both";
  }
  return "skip";
}

export function LoginReviewDialog({
  preview,
  busy,
  onClose,
  onApply,
}: {
  preview: LoginReviewPreview | null;
  busy: boolean;
  onClose: () => void;
  onApply: (
    decisions: LoginMergeDecision[],
    options?: { clearGuestAfterApply?: boolean }
  ) => void;
}) {
  const viewport = useViewportMode();
  const hasRemote = Boolean(preview?.remoteFileId || preview?.remoteSummary);
  const hasGuest = Boolean(
    preview &&
      (preview.items.some((item) => item.sourceSpace === "local") ||
        hasSummaryData(preview.guestSummary))
  );
  const hasAccountLocal = Boolean(preview && hasSummaryData(preview.localSummary));

  const [preset, setPreset] = useState<MacroPresetId>("migrate_all");
  const [choices, setChoices] = useState<Record<string, string>>({});
  const [expandedGroups, setExpandedGroups] = useState<Record<string, boolean>>({});
  const [clearGuestAfterApply, setClearGuestAfterApply] = useState(false);
  const [replaceConfirmed, setReplaceConfirmed] = useState(false);

  const groupedItems = useMemo(() => {
    if (!preview) return [];
    const groups: Array<{
      id: string;
      label: string;
      items: LoginReviewItem[];
      conflictCount: number;
      localOnlyCount: number;
      remoteOnlyCount: number;
    }> = [];
    for (const def of MODULE_GROUPS) {
      const items = preview.items
        .filter((item) => def.categories.includes(item.category))
        .sort((a, b) => {
          const rank = (item: LoginReviewItem) => isReviewConflict(item) ? 0 : item.status === "local_only" ? 1 : 2;
          return rank(a) - rank(b);
        });
      if (!items.length) continue;
      groups.push({
        id: def.id,
        label: def.label,
        items,
        conflictCount: items.filter(isReviewConflict).length,
        localOnlyCount: items.filter((item) => !isReviewConflict(item) && item.status === "local_only").length,
        remoteOnlyCount: items.filter((item) => !isReviewConflict(item) && item.status === "remote_only").length,
      });
    }
    return groups;
  }, [preview]);

  useEffect(() => {
    if (!preview) return;
    const initialPreset: MacroPresetId = hasRemote ? "smart_merge" : "migrate_all";
    setPreset(initialPreset);
    setChoices(computePresetChoices(preview.items, initialPreset, hasRemote));
    setClearGuestAfterApply(false);
    setReplaceConfirmed(false);
    const expanded: Record<string, boolean> = {};
    for (const def of MODULE_GROUPS) {
      const hasConflict = preview.items.some(
        (item) => def.categories.includes(item.category) && isReviewConflict(item)
      );
      if (hasConflict) expanded[def.id] = true;
    }
    setExpandedGroups(expanded);
  }, [preview, hasRemote]);

  if (!preview) return null;

  const conflictItems = preview.items.filter(isReviewConflict);
  const hasSeparateBanks = conflictItems.some((item) => item.sameOfficialSource);
  const replacingBanks = conflictItems.filter((item) =>
    item.sourceSpace === "account" && item.remoteEntityId && choices[item.itemId] === "use_remote"
  );
  const unresolvedConflictCount = conflictItems.filter(
    (item) => (choices[item.itemId] ?? "skip") === "skip"
  ).length;
  const activeDecisionCount = preview.items.filter(
    (item) => (choices[item.itemId] ?? "skip") !== "skip"
  ).length;
  const canClearGuest = hasRemote && hasGuest && preset === "use_remote_all" && activeDecisionCount > 0 &&
    preview.items.every((item) => choices[item.itemId] === (item.remoteHash ? "use_remote" : "skip"));
  const clearGuest = canClearGuest && clearGuestAfterApply;

  const enterCustom = () => {
    setPreset("custom");
    setClearGuestAfterApply(false);
    setReplaceConfirmed(false);
  };

  const buildConflictExpandedMap = () => {
    const expanded: Record<string, boolean> = {};
    for (const group of groupedItems) {
      if (group.conflictCount > 0) expanded[group.id] = true;
    }
    return expanded;
  };

  const selectPreset = (nextPreset: MacroPresetId) => {
    setPreset(nextPreset);
    setReplaceConfirmed(false);
    if (nextPreset !== "use_remote_all") {
      setClearGuestAfterApply(false);
    }
    if (nextPreset === "custom") {
      const conflictExpanded = buildConflictExpandedMap();
      if (Object.keys(conflictExpanded).length > 0) {
        setExpandedGroups(conflictExpanded);
      } else if (groupedItems.length <= 1 || preview.items.length <= 12) {
        const allExpanded: Record<string, boolean> = {};
        for (const group of groupedItems) allExpanded[group.id] = true;
        setExpandedGroups(allExpanded);
      } else {
        setExpandedGroups({});
      }
      return;
    }
    setChoices(computePresetChoices(preview.items, nextPreset, hasRemote));
    setExpandedGroups(nextPreset === "smart_merge" || hasSeparateBanks ? buildConflictExpandedMap() : {});
  };

  const applyConflictBatch = (resolution: "keep_local" | "use_remote" | "keep_both") => {
    enterCustom();
    setChoices((prev) => {
      const next = { ...prev };
      for (const item of conflictItems) {
        next[item.itemId] = resolveBatchValueForItem(item, resolution, hasRemote);
      }
      return next;
    });
  };

  const applyGroupBatch = (
    groupItems: readonly LoginReviewItem[],
    action: "keep_local" | "use_remote" | "keep_both" | "skip"
  ) => {
    enterCustom();
    setChoices((prev) => {
      const next = { ...prev };
      for (const item of groupItems) {
        next[item.itemId] = resolveBatchValueForItem(item, action, hasRemote);
      }
      return next;
    });
  };

  const groupBulkSelectValue = (groupItems: readonly LoginReviewItem[]): string => {
    const distinct = new Set(groupItems.map((item) => choices[item.itemId] ?? "skip"));
    if (distinct.size === 1) return [...distinct][0];
    return "mixed";
  };

  const title = !hasRemote
    ? "迁入本机游客数据"
    : hasGuest
      ? "比对本机游客与云端数据"
      : "核对本机与云端数据";

  const subtitle = !hasRemote
    ? "登录前保存在本机游客空间的数据已安全保留。请选择如何带入当前云账号："
    : hasGuest
      ? "检测到本机游客空间与云端备份均有数据。确认前不会覆盖任何内容，也不占上传额度。"
      : preview.items.length
        ? "确认后仅更新本机，不自动上传。处理完云端差异后才会同步记录云端版本。"
        : "本机与云端数据一致。确认后将记录当前云端版本，不会上传或覆盖。";

  const primaryLabel = busy
    ? "正在应用…"
    : !preview.items.length
      ? "确认版本"
      : activeDecisionCount === 0
        ? "暂不处理并关闭"
        : preset === "use_remote_all" && hasRemote
          ? "以云端为准并应用"
          : preset === "migrate_all" && !hasRemote && !hasSeparateBanks
            ? `迁入全部数据（${activeDecisionCount} 项）`
            : `应用当前方案（${activeDecisionCount} 项）`;

  return (
    <ModalSheet
      open
      onClose={onClose}
      disableDismiss={busy}
      variant={viewport === "mobile" ? "sheet" : "dialog"}
      labelledBy="cloud-login-review-title"
      panelClassName="cloud-review-dialog"
      panelTestId="cloud-login-review-dialog"
    >
      <div className="shared-modal__head">
        <div className="shared-modal__head-text">
          <h2 id="cloud-login-review-title" className="shared-modal__title">
            {title}
          </h2>
          <p className="shared-modal__subtitle">{subtitle}</p>
        </div>
        <button
          type="button"
          className="shared-modal__close"
          disabled={busy}
          onClick={onClose}
          aria-label="稍后处理"
        >
          <X size={18} strokeWidth={2} aria-hidden="true" />
        </button>
      </div>

      <div className="shared-modal__scroll cloud-review-scroll">

        {/* L1 空间概览对比卡 */}
        <div className="cloud-review-summary-grid" aria-label="两端数据概览">
          {hasGuest && (
            <div className="cloud-review-summary-box">
              <span className="cloud-review-summary-box__label">本机游客空间</span>
              <span className="cloud-review-summary-box__text tabular">
                {summaryText(preview.guestSummary)}
              </span>
            </div>
          )}
          {hasRemote && preview.remoteSummary && (
            <div className="cloud-review-summary-box">
              <span className="cloud-review-summary-box__label tabular">
                云端账号备份
              </span>
              <span className="cloud-review-summary-box__text tabular">
                {summaryText(preview.remoteSummary)}
              </span>
            </div>
          )}
          {(hasAccountLocal || (!hasGuest && !hasRemote)) && (
            <div className="cloud-review-summary-box">
              <span className="cloud-review-summary-box__label">当前账号本机</span>
              <span className="cloud-review-summary-box__text tabular">
                {summaryText(preview.localSummary)}
              </span>
            </div>
          )}
        </div>

        {/* L1 顶层一键策略 */}
        {preview.items.length > 0 && (
          <div className="cloud-mode-group" role="radiogroup" aria-label="选择合并策略">
            {!hasRemote ? (
              <>
                <button
                  type="button"
                  role="radio"
                  aria-checked={preset === "migrate_all"}
                  className={`cloud-mode-choice${preset === "migrate_all" ? " is-selected" : ""}`}
                  disabled={busy}
                  data-testid="review-preset-migrate-all"
                  onClick={() => selectPreset("migrate_all")}
                >
                  <span className="cloud-mode-choice__title">
                    {hasSeparateBanks ? "迁入其他数据" : "全部迁入当前账号（推荐）"}
                  </span>
                  <span className="cloud-mode-choice__desc">
                    {hasSeparateBanks ? "同源题库暂不迁入，请单独选择。" : "将游客空间的题库进度、课表、待办、倒计时与偏好带入当前账号。"}
                  </span>
                </button>
                <button
                  type="button"
                  role="radio"
                  aria-checked={preset === "custom"}
                  className={`cloud-mode-choice${preset === "custom" ? " is-selected" : ""}`}
                  disabled={busy}
                  data-testid="review-preset-custom"
                  onClick={() => selectPreset("custom")}
                >
                  <span className="cloud-mode-choice__title">按模块自定义挑选</span>
                  <span className="cloud-mode-choice__desc">
                    按题库、课表、倒计时等模块自由勾选要迁入的内容，其余安全留在游客空间。
                  </span>
                </button>
              </>
            ) : (
              <>
                <button
                  type="button"
                  role="radio"
                  aria-checked={preset === "smart_merge"}
                  className={`cloud-mode-choice${preset === "smart_merge" ? " is-selected" : ""}`}
                  disabled={busy}
                  data-testid="review-preset-smart-merge"
                  onClick={() => selectPreset("smart_merge")}
                >
                  <span className="cloud-mode-choice__title">智能合并（推荐）</span>
                  <span className="cloud-mode-choice__desc">
                    自动保留两边独有内容；
                    {conflictItems.length > 0
                      ? `仅需处理 ${conflictItems.length} 项内容不同的冲突条目。`
                      : "当前无冲突项，可一键无损合并。"}
                  </span>
                </button>
                <button
                  type="button"
                  role="radio"
                  aria-checked={preset === "use_remote_all"}
                  className={`cloud-mode-choice${preset === "use_remote_all" ? " is-selected" : ""}`}
                  disabled={busy}
                  data-testid="review-preset-use-remote"
                  onClick={() => selectPreset("use_remote_all")}
                >
                  <span className="cloud-mode-choice__title">全部以云端为准</span>
                  <span className="cloud-mode-choice__desc">
                    恢复云端备份到当前账号；未选迁入的游客数据默认安全留在游客空间。
                  </span>
                </button>
                <button
                  type="button"
                  role="radio"
                  aria-checked={preset === "keep_local_all"}
                  className={`cloud-mode-choice${preset === "keep_local_all" ? " is-selected" : ""}`}
                  disabled={busy}
                  data-testid="review-preset-keep-local"
                  onClick={() => selectPreset("keep_local_all")}
                >
                  <span className="cloud-mode-choice__title">
                    {hasGuest ? "优先保留本机数据" : "保留当前本机数据"}
                  </span>
                  <span className="cloud-mode-choice__desc">
                    {hasGuest
                      ? "迁入游客数据，同源题库先跳过，暂不下载云端独有数据。"
                      : "保留本机已有内容，暂不覆盖或下载云端独有数据。"}
                  </span>
                </button>
              </>
            )}
          </div>
        )}

        {hasSeparateBanks && (
          <p className="shared-modal__subtitle">
            同一官方题库的不同副本各有独立的学习进度。默认跳过这些副本，选择保留双份可分别继续学习。
          </p>
        )}
        {replacingBanks.length > 0 && (
          <label className="cloud-confirm-check">
            <input type="checkbox" checked={replaceConfirmed} disabled={busy}
              onChange={(event) => setReplaceConfirmed(event.target.checked)} />
            <span>确认用云端替换本机的 {replacingBanks.length} 份题库，本机副本独有的学习进度将丢失</span>
          </label>
        )}
        {/* 选择「全部以云端为准」时提供默认不勾选的清空游客空间选项 */}
        {canClearGuest && (
          <label className="cloud-confirm-check" data-testid="review-clear-guest-option">
            <input
              type="checkbox"
              checked={clearGuestAfterApply}
              disabled={busy}
              onChange={(event) => setClearGuestAfterApply(event.target.checked)}
            />
            <span>同时清空本机游客空间的业务数据（不影响校园账号会话）</span>
          </label>
        )}

        {/* 存在冲突项时提供一键批量处理栏 */}
        {conflictItems.length > 0 && hasRemote && (
          <div className="cloud-review-conflict-bar" data-testid="review-conflict-quickbar">
            <span className="cloud-review-conflict-bar__label tabular">
              {unresolvedConflictCount > 0
                ? `有 ${conflictItems.length} 项内容不同（${unresolvedConflictCount} 项待决定）`
                : `${conflictItems.length} 项冲突已选定处理方式`}
            </span>
            <div className="cloud-review-conflict-bar__actions">
              <button
                type="button"
                className="btn-ghost cloud-review-mini-btn"
                disabled={busy}
                onClick={() => applyConflictBatch("keep_local")}
              >
                冲突全用本机
              </button>
              <button
                type="button"
                className="btn-ghost cloud-review-mini-btn"
                disabled={busy}
                onClick={() => applyConflictBatch("use_remote")}
              >
                冲突全用云端
              </button>
              <button
                type="button"
                className="btn-ghost cloud-review-mini-btn"
                disabled={busy}
                onClick={() => applyConflictBatch("keep_both")}
              >
                冲突保留双份
              </button>
            </div>
          </div>
        )}

        {/* L2 按模块折叠分组 */}
        {groupedItems.length > 0 && (
          <div className="cloud-review-groups" aria-label="按模块核对数据">
            {groupedItems.map((group) => {
              const isExpanded = Boolean(expandedGroups[group.id]);
              const bulkVal = groupBulkSelectValue(group.items);
              const bulkOptions = [
                ...(bulkVal === "mixed" ? [{ value: "mixed", label: "按项混合" }] : []),
                ...(group.items.some((item) =>
                  optionsForItem(item, hasRemote).some((opt) => opt.value === "keep_local")
                )
                  ? [
                      {
                        value: "keep_local",
                        label: hasGuest && !hasRemote ? "整组迁入" : "整组用本机",
                      },
                    ]
                  : []),
                ...(hasRemote &&
                group.items.some((item) =>
                  optionsForItem(item, hasRemote).some((opt) => opt.value === "use_remote")
                )
                  ? [{ value: "use_remote", label: "整组用云端" }]
                  : []),
                ...(group.items.some((item) =>
                  optionsForItem(item, hasRemote).some((opt) => opt.value === "keep_both")
                )
                  ? [{ value: "keep_both", label: "整组留双份" }]
                  : []),
                { value: "skip", label: "整组暂不处理" },
              ];

              return (
                <section
                  key={group.id}
                  className="cloud-review-group"
                  data-testid={`review-group-${group.id}`}
                >
                  <div className="cloud-review-group__head">
                    <button
                      type="button"
                      className="cloud-review-group__toggle"
                      aria-expanded={isExpanded}
                      onClick={() =>
                        setExpandedGroups((prev) => ({
                          ...prev,
                          [group.id]: !prev[group.id],
                        }))
                      }
                    >
                      <span className="cloud-review-group__title">{group.label}</span>
                      <span className="cloud-review-group__counts tabular">
                        <span>{group.items.length} 项</span>
                        {group.conflictCount > 0 && (
                          <span className="cloud-review-pill cloud-review-pill--notice">
                            冲突 {group.conflictCount}
                          </span>
                        )}
                      </span>
                      {isExpanded ? (
                        <ChevronUp size={15} strokeWidth={2} aria-hidden="true" />
                      ) : (
                        <ChevronDown size={15} strokeWidth={2} aria-hidden="true" />
                      )}
                    </button>
                    <div className="cloud-review-group__bulk">
                      <SelectField
                        disabled={busy}
                        value={bulkVal}
                        options={bulkOptions}
                        onChange={(nextVal) => {
                          if (
                            nextVal === "keep_local" ||
                            nextVal === "use_remote" ||
                            nextVal === "keep_both" ||
                            nextVal === "skip"
                          ) {
                            applyGroupBatch(group.items, nextVal);
                          }
                        }}
                        ariaLabel={`${group.label}批量处理方式`}
                      />
                    </div>
                  </div>

                  {isExpanded && (
                    <div className="cloud-review-group__body">
                      {group.items.map((item) => {
                        const isGuestItem = item.sourceSpace === "local";
                        const comparingCloud = hasRemote && Boolean(item.remoteHash);
                        return (
                          <div key={item.itemId} className="cloud-review-item">
                            <div className="cloud-review-item__head">
                              <div className="cloud-review-item__meta-wrap">
                                <span className="cloud-review-item__title">
                                  {item.title || "未命名数据"}
                                </span>
                                <span className="cloud-review-item__sub tabular">
                                  {CATEGORY_LABELS[item.category] ?? item.category} ·{" "}
                                  {item.sameOfficialSource ? "同一官方题库的不同副本" : isGuestItem && item.status === "local_only"
                                    ? "本机游客独有"
                                    : STATUS_LABELS[item.status] ?? item.status}
                                  {item.localUpdatedAt &&
                                    ` · ${isGuestItem ? "游客" : "本机"} ${formatTime(item.localUpdatedAt)}`}
                                  {item.remoteUpdatedAt &&
                                    ` · ${comparingCloud ? "云端" : "账号"} ${formatTime(item.remoteUpdatedAt)}`}
                                </span>
                              </div>
                              <div className="cloud-review-item__select">
                                <SelectField
                                  disabled={busy}
                                  value={choices[item.itemId] ?? "skip"}
                                  options={optionsForItem(item, hasRemote)}
                                  onChange={(nextValue) => {
                                    enterCustom();
                                    setChoices((current) => ({
                                      ...current,
                                      [item.itemId]: nextValue,
                                    }));
                                  }}
                                  ariaLabel={`${item.title || "未命名数据"}处理方式`}
                                />
                              </div>
                            </div>

                            {item.fields.length > 0 && (
                              <div className="cloud-compare-grid">
                                <div className="cloud-compare-box">
                                  <span className="cloud-compare-box__label">
                                    {isGuestItem ? "本机游客内容" : "当前账号本机"}
                                  </span>
                                  <pre className="cloud-compare-box__content">
                                    {item.fields
                                      .map(
                                        (field) =>
                                          `${FIELD_LABELS[field.field] ?? field.field}: ${pretty(field.local)}`
                                      )
                                      .join("\n")}
                                  </pre>
                                </div>
                                <div className="cloud-compare-box">
                                  <span className="cloud-compare-box__label">
                                    {comparingCloud ? "云端备份内容" : "当前账号内容"}
                                  </span>
                                  <pre className="cloud-compare-box__content">
                                    {item.fields
                                      .map(
                                        (field) =>
                                          `${FIELD_LABELS[field.field] ?? field.field}: ${pretty(field.remote)}`
                                      )
                                      .join("\n")}
                                  </pre>
                                </div>
                              </div>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  )}
                </section>
              );
            })}
          </div>
        )}
      </div>

      <div className="shared-modal__actions cloud-actions cloud-actions--end cloud-review-actions">
        <button type="button" className="btn-secondary" disabled={busy} onClick={onClose}>
          稍后处理
        </button>
        <button
          type="button"
          className="btn-primary"
          disabled={busy || (replacingBanks.length > 0 && !replaceConfirmed)}
          data-testid="cloud-review-apply-btn"
          onClick={() => {
            if (preview.items.length > 0 && activeDecisionCount === 0) {
              onClose();
              return;
            }
            onApply(
              preview.items.map((item) => ({
                itemId: item.itemId,
                resolution: choices[item.itemId] ?? "skip",
              })),
              { clearGuestAfterApply: clearGuest }
            );
          }}
        >
          {primaryLabel}
        </button>
      </div>
    </ModalSheet>
  );
}

export function CloudRestorePromptDialog({
  backup,
  busy,
  onClose,
  onRestore,
}: {
  backup: BackupPointView | null;
  busy: boolean;
  onClose: () => void;
  onRestore: () => void;
}) {
  const viewport = useViewportMode();
  if (!backup) return null;
  return (
    <ModalSheet
      open
      onClose={onClose}
      disableDismiss={busy}
      variant={viewport === "mobile" ? "sheet" : "dialog"}
      ariaLabel="发现云端备份"
    >
      <div className="cloud-modal-inner" data-testid="cloud-restore-prompt-dialog">
        <h2 className="cloud-modal-title">发现云端已有备份</h2>
        <p className="cloud-modal-desc tabular">
          云端备份创建于 {formatTime(backup.createdAt)}。本机暂无数据，是否一并恢复备份和后续学习进度？恢复不占上传额度。
        </p>
        <div className="cloud-actions cloud-actions--end" style={{ marginTop: 14 }}>
          <button type="button" className="btn-secondary" disabled={busy} onClick={onClose}>
            稍后再说
          </button>
          <button
            type="button"
            className="btn-primary"
            disabled={busy}
            data-testid="cloud-restore-prompt-confirm"
            onClick={onRestore}
          >
            <CloudDownload size={16} strokeWidth={2} aria-hidden="true" />
            <span>{busy ? "正在恢复…" : "立即从云端恢复"}</span>
          </button>
        </div>
      </div>
    </ModalSheet>
  );
}

export function LogoutDialog({
  preview,
  busy,
  syncing,
  onClose,
  onChoose,
  onSyncThenLogout,
}: {
  preview: CloudLogoutPreview | null;
  busy: boolean;
  syncing: boolean;
  onClose: () => void;
  onChoose: (choice: "keep_local" | "follow_account") => void;
  onSyncThenLogout?: () => void;
}) {
  const viewport = useViewportMode();
  if (!preview) return null;
  return (
    <ModalSheet
      open
      onClose={onClose}
      disableDismiss={busy || syncing}
      variant={viewport === "mobile" ? "sheet" : "dialog"}
      ariaLabel="退出云账号的数据归属"
    >
      <div className="cloud-modal-inner">
        <h2 className="cloud-modal-title">退出云账号</h2>
        <p className="cloud-modal-desc tabular">
          {preview.email} · 当前账号本机：{summaryText(preview.summary)}
        </p>
        {preview.unsyncedCount > 0 && (
          <div className="feedback-banner feedback-banner--error" role="alert">
            还有 {preview.unsyncedCount} 项数据未同步。退出时请保留本机数据。
          </div>
        )}
        <div className="cloud-actions" style={{ marginTop: 14 }}>
          <button type="button" className="btn-secondary" disabled={busy || syncing} onClick={onClose}>
            取消
          </button>
          <button
            type="button"
            className="btn-primary"
            disabled={busy || syncing}
            onClick={() => onChoose("keep_local")}
          >
            退出并保留本机数据
          </button>
          <button
            type="button"
            className="cloud-btn-critical"
            disabled={busy || syncing || preview.unsyncedCount > 0}
            onClick={() => onChoose("follow_account")}
          >
            退出并清除本机数据
          </button>
          {onSyncThenLogout && preview.unsyncedCount > 0 && (
            <button
              type="button"
              className="btn-secondary"
              disabled={busy || syncing}
              onClick={onSyncThenLogout}
            >
              {syncing ? "正在同步…" : "同步后退出并保留本机数据"}
            </button>
          )}
        </div>
        <p className="cloud-card__subtitle">
          退出后将切换回本机游客空间；保留的数据会安全暂存在当前账号空间，下次重新登录此账号时自动恢复显示。清除只影响此设备的本机数据，云端备份不变。
        </p>
      </div>
    </ModalSheet>
  );
}
