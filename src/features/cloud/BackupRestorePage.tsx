import { useCallback, useEffect, useState } from "react";
import { isTauri } from "@tauri-apps/api/core";
import { invokeBackend } from "../../platform/tauriBridge";
import { ChevronLeft, CloudDownload, RefreshCw, ShieldCheck, Trash2 } from "lucide-react";
import { EmptyStateCard } from "../../shared/EmptyStateCard";
import { FloatingNotice, type FloatingNoticeTone } from "../../shared/FloatingNotice";
import { ModalSheet } from "../../shared/ModalSheet";
import {
  clearCampusCloudCategory,
  executeCloudRestore,
  getCloudStatus,
  previewCloudRestore,
  type BackupPointView,
  type CloudStatusOverview,
  type RestorePreview,
} from "./api";
import "./cloud.css";

interface BackupRestorePageProps {
  onBack: () => void;
  onRestored?: () => void;
}

const CAMPUS_CATEGORIES: readonly {
  id: "schedule" | "exams" | "tasks" | "electricity_summary" | "library_seat_summary";
  label: string;
  desc: string;
}[] = [
  { id: "schedule", label: "课表副本", desc: "关闭课表云同步并从最新云端快照清除课表" },
  { id: "exams", label: "考试安排副本", desc: "关闭考试云同步并从最新云端快照清除考试数据" },
  { id: "tasks", label: "学习通待办副本", desc: "关闭待办云同步并从最新云端快照清除待办" },
  { id: "electricity_summary", label: "电费摘要", desc: "关闭并从最新云端快照清除电费余额摘要" },
  { id: "library_seat_summary", label: "座位状态摘要", desc: "关闭并从最新云端快照清除座位状态摘要" },
];

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function BackupRestorePage({ onBack, onRestored }: BackupRestorePageProps) {
  const [status, setStatus] = useState<CloudStatusOverview | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ message: string; tone: FloatingNoticeTone } | null>(
    null
  );
  const [preview, setPreview] = useState<RestorePreview | null>(null);
  const [restoreMode, setRestoreMode] = useState<"copy" | "overwrite">("copy");
  const [overwriteConfirmed, setOverwriteConfirmed] = useState(false);
  const [canRollback, setCanRollback] = useState(false);
  const checkSnapshot = (confirmed: boolean) => invokeBackend<boolean>(
    "cloud_web_rollback", { confirmed },
    () => ({ ok: false, code: "BACKUP_INVALID", message: "未找到快照", data: null })
  );
  const rollback = async () => {
    if (!window.confirm("回到上次覆盖恢复前的本机状态？之后新增的本机数据将被替换，云端不受影响。")) return;
    setBusy(true);
    try {
      const result = await checkSnapshot(true);
      setNotice({ message: result.message, tone: result.ok ? "info" : "error" });
      if (result.ok) onRestored?.();
    } finally {
      setBusy(false);
    }
  };

  const load = useCallback(async () => {
    setBusy(true);
    try {
      const res = await getCloudStatus(true);
      if (res.ok && res.data) {
        setStatus(res.data);
      } else {
        setNotice({ message: res.message, tone: "error" });
      }
    } finally {
      setBusy(false);
    }
  }, []);

  useEffect(() => {
    void load();
    if (!isTauri()) void checkSnapshot(false).then(result => setCanRollback(result.ok));
  }, [load]);

  const handleOpenPreview = async (bk: BackupPointView) => {
    setBusy(true);
    try {
      const res = await previewCloudRestore(bk.fileId);
      if (res.ok && res.data) {
        setRestoreMode("copy");
        setOverwriteConfirmed(false);
        setPreview(res.data);
      } else {
        setNotice({ message: res.message, tone: "error" });
      }
    } finally {
      setBusy(false);
    }
  };

  const handleExecuteRestore = async () => {
    if (!preview) return;
    if (restoreMode === "overwrite" && !overwriteConfirmed) return;
    setBusy(true);
    try {
      const res = await executeCloudRestore(
        preview.fileId,
        restoreMode,
        restoreMode === "overwrite" && overwriteConfirmed
      );
      if (res.ok && res.data) {
        setPreview(null);
        if (!isTauri() && restoreMode === "overwrite") setCanRollback(true);
        onRestored?.();
        setNotice({
          message: `已安全恢复 ${res.data.restoredBanks} 个题库、${res.data.restoredQuestions} 道题目、${res.data.restoredCourses} 节课程（已通过完整性校验）`,
          tone: "info",
        });
      } else {
        setNotice({ message: res.message, tone: "error" });
      }
    } finally {
      setBusy(false);
    }
  };

  const handleClearCampus = async (
    cat: "schedule" | "exams" | "tasks" | "electricity_summary" | "library_seat_summary",
    label: string
  ) => {
    if (!window.confirm("停止同步「" + label + "」并提交移除此分类的新备份？将使用完整上传额度，历史备份仍可能保留此数据。")) return;
    setBusy(true);
    try {
      const res = await clearCampusCloudCategory(cat);
      setNotice({
        message: res.message,
        tone: res.ok ? "info" : "error",
      });
      await load();
    } finally {
      setBusy(false);
    }
  };

  const backups = status?.backups ?? [];

  return (
    <div className="cloud-page">
      <header className="subpage-topbar">
        <button type="button" className="subpage-topbar__back" onClick={onBack}>
          <ChevronLeft size={18} strokeWidth={2} aria-hidden="true" />
          <span>返回</span>
        </button>
        <h1 className="subpage-topbar__title">云端备份与恢复</h1>
        <div className="subpage-topbar__right">
          <button
            type="button"
            className="subpage-topbar__action"
            disabled={busy}
            onClick={() => void load()}
          >
            <RefreshCw size={14} strokeWidth={2} aria-hidden="true" />
            <span>刷新</span>
          </button>
        </div>
      </header>

      <FloatingNotice
        message={notice?.message ?? null}
        tone={notice?.tone ?? "info"}
        onClose={() => setNotice(null)}
      />

      <section className="cloud-card">
        <h2 className="cloud-card__title">安全恢复承诺</h2>
        <p className="cloud-card__subtitle">
          下载和恢复不消耗个人每日上传额度。默认恢复为独立副本，覆盖恢复前会在本机留存安全快照。校园登录状态不受影响。
        </p>
        {canRollback && <button className="btn-secondary" disabled={busy} onClick={() => void rollback()}>
          回到上次覆盖恢复前
        </button>}
      </section>

      {backups.length === 0 ? (
        <EmptyStateCard
          icon={<CloudDownload size={18} strokeWidth={1.9} />}
          title="暂无云端历史恢复点"
          description="完成一次云端综合同步后，系统会自动保留最近 2–3 个经过 SHA-256 校验的历史恢复点。"
        />
      ) : (
        <section className="cloud-card cloud-card--flush" aria-label="历史恢复点列表">
          {backups.map((bk) => (
            <div key={bk.backupId} className="cloud-list-row">
              <div className="cloud-list-row__body">
                <span className="cloud-list-row__title tabular">
                  版本 v{bk.version} · {formatBytes(bk.byteLength)}
                </span>
                <span className="cloud-list-row__meta tabular">
                  时间：{bk.createdAt.replace("T", " ").slice(0, 16)} · 设备 {bk.deviceId} ·
                  SHA {bk.contentSha256.slice(0, 10)}
                </span>
              </div>
              <button
                type="button"
                className="btn-secondary"
                disabled={busy}
                onClick={() => void handleOpenPreview(bk)}
              >
                <ShieldCheck size={15} strokeWidth={2} aria-hidden="true" />
                <span>校验并预览</span>
              </button>
            </div>
          ))}
        </section>
      )}

      <section className="cloud-card cloud-card--flush" aria-label="分类清除云端校园数据">
        <div className="cloud-list-row">
          <div className="cloud-list-row__body">
            <h2 className="cloud-card__title">停止并清除单类云端校园数据</h2>
            <p className="cloud-card__subtitle">
              关闭某类校园数据同步后，立即推送洁净快照从云端最新副本中移除该类数据；历史恢复点仍按保留数量自动轮换。
            </p>
          </div>
        </div>
        {CAMPUS_CATEGORIES.map((cat) => (
          <div key={cat.id} className="cloud-list-row">
            <div className="cloud-list-row__body">
              <span className="cloud-list-row__title">{cat.label}</span>
              <span className="cloud-list-row__meta">{cat.desc}</span>
            </div>
            <button
              type="button"
              className="btn-ghost"
              disabled={busy}
              onClick={() => void handleClearCampus(cat.id, cat.label)}
            >
              <Trash2 size={14} strokeWidth={2} aria-hidden="true" />
              <span>清除云端</span>
            </button>
          </div>
        ))}
      </section>

      <ModalSheet
        open={preview !== null}
        onClose={() => setPreview(null)}
        variant="dialog"
        ariaLabel="恢复预览确认"
      >
        {preview && (
          <div className="cloud-modal-inner">
            <h2 className="cloud-modal-title">恢复预览（完整性校验通过）</h2>
            <p className="cloud-modal-desc tabular">
              归属学校：{preview.schoolId}（{preview.schoolMatches ? "匹配" : "不匹配"}） ·
              导出时间：{preview.exportedAt.replace("T", " ").slice(0, 16)}
            </p>
            <div className="cloud-code-box tabular">
              {`题库：${preview.bankCount} 个 · 题目：${preview.questionCount} 道\n学习事件：${preview.learningEventCount} 条 · 模拟考：${preview.examSessionCount} 场\n倒计时：${preview.countdownCount} 项 · 课表课程：${preview.scheduleCourseCount} 节\n考试安排：${preview.campusExamCount} 场 · 待办：${preview.taskCount} 条`}
            </div>

            {!preview.schoolMatches ? (
              <div className="cloud-warning-strip">
                <strong>学校标识不匹配：</strong>
                为避免跨校数据串扰，已禁止恢复该备份文件。
              </div>
            ) : (
              <>
                <div className="cloud-actions">
                  <button
                    type="button"
                    className={restoreMode === "copy" ? "btn-primary" : "btn-secondary"}
                    onClick={() => {
                      setRestoreMode("copy");
                      setOverwriteConfirmed(false);
                    }}
                  >
                    保留独立副本（推荐）
                  </button>
                  <button
                    type="button"
                    className={
                      restoreMode === "overwrite" ? "cloud-btn-critical" : "btn-secondary"
                    }
                    onClick={() => setRestoreMode("overwrite")}
                  >
                    覆盖当前空间数据
                  </button>
                </div>

                {restoreMode === "overwrite" && (
                  <label className="cloud-card__subtitle" style={{ display: "flex", gap: 8 }}>
                    <input
                      type="checkbox"
                      checked={overwriteConfirmed}
                      onChange={(e) => setOverwriteConfirmed(e.target.checked)}
                    />
                    <span>
                      我已确认覆盖当前空间的题库与业务数据（恢复前将自动备份本机原库且不影响校园登录态）
                    </span>
                  </label>
                )}

                <div className="cloud-actions">
                  <button
                    type="button"
                    className="btn-primary"
                    disabled={
                      busy || (restoreMode === "overwrite" && !overwriteConfirmed)
                    }
                    onClick={() => void handleExecuteRestore()}
                  >
                    {busy ? "安全恢复中…" : "确认执行恢复"}
                  </button>
                  <button
                    type="button"
                    className="btn-secondary"
                    onClick={() => setPreview(null)}
                  >
                    取消
                  </button>
                </div>
              </>
            )}
          </div>
        )}
      </ModalSheet>
    </div>
  );
}
