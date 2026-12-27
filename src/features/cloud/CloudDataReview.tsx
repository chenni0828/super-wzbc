import { useEffect, useMemo, useState } from "react";
import { useViewportMode } from "../../platform/viewport";
import { ModalSheet } from "../../shared/ModalSheet";
import { SelectField } from "../../shared/SelectField";
import type {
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

const STATUS_LABELS: Record<string, string> = {
  local_only: "仅本机存在",
  remote_only: "仅云端存在",
  different: "内容不同",
};

const FIELD_LABELS: Record<string, string> = {
  name: "名称",
  description: "简介",
  questionCount: "题目数量",
  questionsHash: "题目内容摘要",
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

export function guestDecisionOptions(item: LoginReviewItem) {
  if (item.category === "navigation_layout") {
    return GUEST_LOCAL_ONLY_OPTIONS;
  }
  return item.status === "different" ? GUEST_CONFLICT_OPTIONS : GUEST_LOCAL_ONLY_OPTIONS;
}

function accountDecisionOptions(item: LoginReviewItem) {
  if (item.status === "local_only") return ACCOUNT_LOCAL_ONLY_OPTIONS;
  if (item.status === "remote_only") return ACCOUNT_REMOTE_ONLY_OPTIONS;
  if (item.category === "navigation_layout") {
    return ACCOUNT_DIFFERENT_SINGLE_CHOICE_OPTIONS;
  }
  return ACCOUNT_DIFFERENT_OPTIONS;
}

function pretty(value: unknown): string {
  if (value === null || value === undefined) return "无";
  const text = typeof value === "string" ? value : JSON.stringify(value);
  return text.length > 240 ? `${text.slice(0, 240)}…` : text;
}

function formatTime(value: string | null): string {
  if (!value) return "时间未知";
  return value.replace("T", " ").slice(0, 19);
}

function defaultDecision(item: LoginReviewItem): string {
  if (item.sourceSpace === "local" || item.status === "different") return "skip";
  if (item.recommended === "use_remote") return "use_remote";
  return "keep_local";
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
  return parts.length ? parts.join("、") : "无数据";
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
  onApply: (decisions: LoginMergeDecision[]) => void;
}) {
  const [choices, setChoices] = useState<Record<string, string>>({});
  useEffect(() => {
    if (!preview) return;
    const next: Record<string, string> = {};
    for (const item of preview.items) next[item.itemId] = defaultDecision(item);
    setChoices(next);
  }, [preview]);
  const accountItems = useMemo(
    () => preview?.items.filter((item) => item.sourceSpace !== "local") ?? [],
    [preview]
  );
  const guestItems = useMemo(
    () => preview?.items.filter((item) => item.sourceSpace === "local") ?? [],
    [preview]
  );
  const viewport = useViewportMode();
  if (!preview) return null;
  const guest = guestItems.length > 0;
  const title = guest ? "核对访客数据" : "核对云端数据";
  const renderItems = (items: LoginReviewItem[]) =>
    items.map((item) => (
      <div key={item.itemId} className="cloud-card">
        <div>
          <h3 className="cloud-card__title">{item.title || "未命名数据"}</h3>
          <p className="cloud-card__subtitle tabular">
            {CATEGORY_LABELS[item.category] ?? item.category} ·{" "}
            {guest ? "访客空间" : STATUS_LABELS[item.status] ?? item.status}
            {item.localUpdatedAt && ` · ${guest ? "访客" : "本机"} ${formatTime(item.localUpdatedAt)}`}
            {item.remoteUpdatedAt && ` · ${guest ? "当前账号" : "云端"} ${formatTime(item.remoteUpdatedAt)}`}
          </p>
        </div>
        {item.fields.length > 0 && (
          <div className="cloud-compare-grid">
            <div className="cloud-compare-box">
              <span className="cloud-compare-box__label">{guest ? "访客内容" : "本机内容"}</span>
              <pre className="cloud-compare-box__content">
                {item.fields.map((field) => `${FIELD_LABELS[field.field] ?? field.field}: ${pretty(field.local)}`).join("\n")}
              </pre>
            </div>
            <div className="cloud-compare-box">
              <span className="cloud-compare-box__label">{guest ? "当前账号" : "云端内容"}</span>
              <pre className="cloud-compare-box__content">
                {item.fields.map((field) => `${FIELD_LABELS[field.field] ?? field.field}: ${pretty(field.remote)}`).join("\n")}
              </pre>
            </div>
          </div>
        )}
        <div className="cloud-field" style={{ marginTop: 10 }}>
          <span className="cloud-field__label">处理方式</span>
          <SelectField
            disabled={busy}
            value={choices[item.itemId] ?? defaultDecision(item)}
            options={
              item.sourceSpace === "local"
                ? guestDecisionOptions(item)
                : accountDecisionOptions(item)
            }
            onChange={(nextValue) =>
              setChoices((current) => ({ ...current, [item.itemId]: nextValue }))
            }
            ariaLabel={`${item.title || "未命名数据"}处理方式`}
          />
        </div>
      </div>
    ));

  return (
    <ModalSheet
      open
      onClose={onClose}
      disableDismiss={busy}
      variant={viewport === "mobile" ? "sheet" : "dialog"}
      ariaLabel={title}
    >
      <div className="cloud-modal-inner">
        <h2 className="cloud-modal-title">{title}</h2>
        <p className="cloud-modal-desc">
          {guest ? "仅将选中的内容移到当前账号。未认领的内容保留在访客空间。"
            : accountItems.length ? "确认后只更新本机，不会上传。处理完全部差异后才会记录云端版本。"
            : "没有需要选择的差异。确认后将记录当前云端版本，不会上传。"}
        </p>
        <p className="cloud-card__subtitle">
          当前账号 · {summaryText(preview.localSummary)}
          {guest && <><br />访客空间 · {summaryText(preview.guestSummary)}</>}
        </p>
        {guestItems.length > 0 && (
          <>
            {renderItems(guestItems)}
          </>
        )}
        {accountItems.length > 0 && (
          <>
            <h3 className="cloud-card__title" style={{ marginTop: 14 }}>
              当前账号本机与云端差异
            </h3>
            {renderItems(accountItems)}
          </>
        )}
        <div className="cloud-actions" style={{ marginTop: 14 }}>
          <button type="button" className="btn-secondary" disabled={busy} onClick={onClose}>
            稍后处理
          </button>
          <button
            type="button"
            className="btn-primary"
            disabled={busy}
            onClick={() =>
              onApply(
                preview.items.map((item) => ({
                  itemId: item.itemId,
                  resolution: choices[item.itemId] ?? defaultDecision(item),
                }))
              )
            }
          >
            {busy ? "正在应用…" : !preview.items.length ? "确认版本" : "应用选择"}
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
          保留的数据在下次登录此账号时可用。清除只影响当前账号的本机数据，云端备份不变。
        </p>
      </div>
    </ModalSheet>
  );
}
