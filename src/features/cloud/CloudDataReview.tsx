import { useEffect, useMemo, useState } from "react";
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
};

const STATUS_LABELS: Record<string, string> = {
  local_only: "仅本机存在",
  remote_only: "仅云端存在",
  different: "内容不同",
};

const GUEST_REVIEW_OPTIONS = [
  { value: "skip", label: "暂不认领" },
  { value: "keep_local", label: "认领到当前账号" },
  { value: "keep_both", label: "认领并保留双份" },
];

const ACCOUNT_DIFFERENT_OPTIONS = [
  { value: "keep_local", label: "保留本机" },
  { value: "use_remote", label: "采用云端" },
  { value: "keep_both", label: "保留双份" },
  { value: "skip", label: "暂不处理" },
];

const ACCOUNT_LOCAL_ONLY_OPTIONS = [
  { value: "keep_local", label: "保留本机" },
  { value: "skip", label: "暂不处理" },
];

const ACCOUNT_REMOTE_ONLY_OPTIONS = [
  { value: "use_remote", label: "下载到本机" },
  { value: "skip", label: "暂不下载" },
];

function accountDecisionOptions(item: LoginReviewItem) {
  if (item.status === "local_only") return ACCOUNT_LOCAL_ONLY_OPTIONS;
  if (item.status === "remote_only") return ACCOUNT_REMOTE_ONLY_OPTIONS;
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
  if (item.sourceSpace === "local") return "skip";
  if (item.recommended === "keep_both") return "keep_both";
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
  if (!preview) return null;
  const renderItems = (items: LoginReviewItem[]) =>
    items.map((item) => (
      <div key={item.itemId} className="cloud-card" style={{ marginTop: 10 }}>
        <div>
          <h3 className="cloud-card__title">{item.title || "未命名数据"}</h3>
          <p className="cloud-card__subtitle tabular">
            {CATEGORY_LABELS[item.category] ?? item.category} ·{" "}
            {STATUS_LABELS[item.status] ?? item.status} · 本机：{formatTime(item.localUpdatedAt)} ·
            云端：{formatTime(item.remoteUpdatedAt)}
          </p>
        </div>
        {item.fields.length > 0 && (
          <div className="cloud-compare-grid">
            <div className="cloud-compare-box">
              <span className="cloud-compare-box__label">本机内容</span>
              <pre className="cloud-compare-box__content">
                {item.fields.map((field) => `${field.field}: ${pretty(field.local)}`).join("\n")}
              </pre>
            </div>
            <div className="cloud-compare-box">
              <span className="cloud-compare-box__label">云端内容</span>
              <pre className="cloud-compare-box__content">
                {item.fields.map((field) => `${field.field}: ${pretty(field.remote)}`).join("\n")}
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
                ? GUEST_REVIEW_OPTIONS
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
      variant="dialog"
      ariaLabel="登录数据核对"
    >
      <div className="cloud-modal-inner">
        <h2 className="cloud-modal-title">登录数据核对</h2>
        <p className="cloud-modal-desc">
          对比在设备本地完成，不消耗个人上传额度；确认后只修改本机数据，不会自动上传。
        </p>
        <p className="cloud-card__subtitle">
          当前账号本机：{summaryText(preview.localSummary)}
          <br />
          本机访客空间：{summaryText(preview.guestSummary)}
        </p>
        {guestItems.length > 0 && (
          <>
            <h3 className="cloud-card__title" style={{ marginTop: 14 }}>
              本机访客数据（未归属）
            </h3>
            <p className="cloud-card__subtitle">
              这些数据目前不会显示在当前云账号空间；认领后会迁移到当前账号，暂不认领则保留在访客空间。
            </p>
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
            {busy ? "正在应用…" : "应用选择"}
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
  onSyncThenLogout: () => void;
}) {
  if (!preview) return null;
  return (
    <ModalSheet
      open
      onClose={onClose}
      disableDismiss={busy || syncing}
      variant="dialog"
      ariaLabel="退出云账号的数据归属"
    >
      <div className="cloud-modal-inner">
        <h2 className="cloud-modal-title">退出云账号</h2>
        <p className="cloud-modal-desc tabular">
          {preview.email} · 当前账号本机：{summaryText(preview.summary)}
        </p>
        {preview.unsyncedCount > 0 && (
          <div className="feedback-banner feedback-banner--error" role="alert">
            当前账号还有 {preview.unsyncedCount} 项未同步数据。仅退出登录时这些数据会继续保留在本机；
            如需清除本机缓存，请先完成同步。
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
            仅退出登录（保留本机缓存）
          </button>
          <button
            type="button"
            className="btn-secondary"
            disabled={busy || syncing || preview.unsyncedCount > 0}
            onClick={() => onChoose("follow_account")}
          >
            退出并清除本机缓存
          </button>
          {preview.unsyncedCount > 0 && (
            <button
              type="button"
              className="btn-secondary"
              disabled={busy || syncing}
              onClick={onSyncThenLogout}
            >
              {syncing ? "正在同步…" : "先同步并退出"}
            </button>
          )}
        </div>
        <p className="cloud-card__subtitle" style={{ marginTop: 10 }}>
          仅退出登录：只结束当前会话，本机账号缓存和学习数据原样保留，其他账号无法访问；下次登录该账号可继续使用。
          退出并清除本机缓存：仅清除此账号在本机的缓存，云端数据不变；未同步数据需先处理。
        </p>
      </div>
    </ModalSheet>
  );
}
