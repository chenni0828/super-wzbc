import { useCallback, useEffect, useState } from "react";
import { isTauri } from "@tauri-apps/api/core";
import { invokeBackend } from "../../platform/tauriBridge";
import { ChevronLeft, CloudDownload, RefreshCw, ShieldCheck, Trash2 } from "lucide-react";
import { useViewportMode } from "../../platform/viewport";
import { EmptyStateCard } from "../../shared/EmptyStateCard";
import { FloatingNotice, type FloatingNoticeTone } from "../../shared/FloatingNotice";
import { InlineSyncProgress } from "../../shared/InlineSyncProgress";
import { ModalSheet } from "../../shared/ModalSheet";
import { formatShanghaiDateTime } from "../../shared/time";
import { formatNavigationPinnedSummary } from "../navigation";
import {
  clearCampusCloudCategory,
  clearCloudRemoteSnapshot,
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

type CampusCategoryId =
  | "schedule"
  | "exams"
  | "tasks"
  | "electricity_summary"
  | "library_seat_summary";

const CAMPUS_CATEGORIES: readonly {
  id: CampusCategoryId;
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
  const viewport = useViewportMode();
  const [status, setStatus] = useState<CloudStatusOverview | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadFailed, setLoadFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [busyLabel, setBusyLabel] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ message: string; tone: FloatingNoticeTone } | null>(
    null
  );
  const [preview, setPreview] = useState<RestorePreview | null>(null);
  const [restoreMode, setRestoreMode] = useState<"copy" | "overwrite" | null>(null);
  const [overwriteConfirmed, setOverwriteConfirmed] = useState(false);
  const [canRollback, setCanRollback] = useState(false);
  const [rollbackConfirmOpen, setRollbackConfirmOpen] = useState(false);
  const [clearConfirm, setClearConfirm] = useState<{
    id: CampusCategoryId;
    label: string;
  } | null>(null);

  const checkSnapshot = (confirmed: boolean) => invokeBackend<boolean>(
    "cloud_web_rollback", { confirmed },
    () => ({ ok: false, code: "BACKUP_INVALID", message: "未找到快照", data: null })
  );

  const handleConfirmRollback = async () => {
    setBusy(true);
    setBusyLabel("正在回退到上次覆盖恢复前的本机状态…");
    try {
      const result = await checkSnapshot(true);
      setRollbackConfirmOpen(false);
      setNotice({ message: result.message, tone: result.ok ? "info" : "error" });
      if (result.ok) {
        clearCloudRemoteSnapshot(true);
        onRestored?.();
      }
    } finally {
      setBusy(false);
      setBusyLabel(null);
    }
  };

  const load = useCallback(async () => {
    setLoading(true);
    setLoadFailed(false);
    try {
      const res = await getCloudStatus(true);
      if (res.ok && res.data) {
        setStatus(res.data);
      } else {
        setLoadFailed(true);
        setNotice({ message: res.message, tone: "error" });
      }
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    let active = true;
    queueMicrotask(() => {
      if (!active) return;
      void load();
      if (!isTauri()) void checkSnapshot(false).then(result => { if (active) setCanRollback(result.ok); });
    });
    return () => { active = false; };
  }, [load]);

  const handleOpenPreview = async (bk: BackupPointView) => {
    if (busy || loading) return;
    setBusy(true);
    setBusyLabel("正在校验备份和学习进度…");
    try {
      const res = await previewCloudRestore(bk.fileId);
      if (res.ok && res.data) {
        // 本机为空时可直接写入；本机已有数据时不预选副本或覆盖，避免误导或无意导入重复副本。
        setRestoreMode(status?.hasLocalData ? null : "copy");
        setOverwriteConfirmed(false);
        setPreview(res.data);
      } else {
        setNotice({ message: res.message, tone: "error" });
      }
    } finally {
      setBusy(false);
      setBusyLabel(null);
    }
  };

  const handleExecuteRestore = async () => {
    if (!preview || !restoreMode || busy) return;
    if (restoreMode === "overwrite" && !overwriteConfirmed) return;
    setBusy(true);
    setBusyLabel(restoreMode === "overwrite" ? "正在覆盖恢复本机数据…" : "正在导入恢复点内容…");
    try {
      const res = await executeCloudRestore(
        preview.fileId,
        restoreMode,
        restoreMode === "overwrite" && overwriteConfirmed,
        {
          ...(restoreMode === "overwrite" && preview.localStateFingerprint
            ? { expectedLocalStateFingerprint: preview.localStateFingerprint }
            : {}),
          ...(preview.effectiveVersion != null
            ? { expectedEffectiveVersion: preview.effectiveVersion }
            : {}),
          expectedLatestBackup: preview.isLatestBackup,
        }
      );
      if (res.ok && res.data) {
        setPreview(null);
        setRestoreMode(null);
        setOverwriteConfirmed(false);
        if (!isTauri() && restoreMode === "overwrite") setCanRollback(true);
        onRestored?.();
        setNotice({
          message: restoreMode === "overwrite" && historical
            ? res.message
            : `已恢复 ${res.data.restoredBanks} 个题库、${res.data.restoredQuestions} 道题目、${res.data.restoredCourses} 节课程`,
          tone: "info",
        });
        await load();
      } else {
        setNotice({ message: res.message, tone: "error" });
      }
    } finally {
      setBusy(false);
      setBusyLabel(null);
    }
  };

  const handleConfirmClearCampus = async () => {
    if (!clearConfirm || busy) return;
    const target = clearConfirm;
    setBusy(true);
    setBusyLabel(`正在从最新云端备份清除「${target.label}」…`);
    try {
      const res = await clearCampusCloudCategory(target.id);
      setClearConfirm(null);
      setNotice({
        message: res.message,
        tone: res.ok ? "info" : "error",
      });
      if (res.ok && !res.data?.skipped) await load();
    } finally {
      setBusy(false);
      setBusyLabel(null);
    }
  };

  const backups = status?.backups ?? [];
  const selected = backups.find((bk) => bk.fileId === preview?.fileId);
  const historical = preview?.isLatestBackup != null
    ? !preview.isLatestBackup
    : selected && selected.fileId !== backups[0]?.fileId;
  const extraBatches = backups.length ? Math.max(0, (status?.remoteCloudVersion ?? 0) - backups[0].version) : 0;
  const lastUpdate = formatShanghaiDateTime(status?.remoteUpdatedAt);
  const modalVariant = viewport === "mobile" ? "sheet" : "dialog";
  const hasLocalData = Boolean(status?.hasLocalData);

  return (
    <div className="cloud-page">
      <header className="subpage-topbar">
        <button type="button" className="subpage-topbar__back" onClick={onBack}>
          <ChevronLeft size={18} strokeWidth={2} aria-hidden="true" />
          <span>云服务</span>
        </button>
        <h1 className="subpage-topbar__title">云端备份与恢复</h1>
        <div className="subpage-topbar__right">
          <button
            type="button"
            className="subpage-topbar__action"
            disabled={busy || loading}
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

      {busyLabel && <InlineSyncProgress message={busyLabel} />}

      <section className="cloud-card">
        <h2 className="cloud-card__title">备份与学习进度</h2>
        <p className="cloud-card__subtitle">
          普通同步后可恢复完整备份。单独同步的学习进度会随最新备份一起恢复。下载和恢复不占上传额度，时间均为北京时间。
        </p>
        {extraBatches > 0 && (
          <p className="cloud-card__subtitle tabular">
            最新备份后还有 {extraBatches} 批学习进度{lastUpdate && `，更新至 ${lastUpdate}`}。
          </p>
        )}
        {canRollback && (
          <div className="cloud-actions">
            <button
              type="button"
              className="btn-secondary"
              disabled={busy || loading}
              onClick={() => setRollbackConfirmOpen(true)}
            >
              回到上次覆盖恢复前
            </button>
          </div>
        )}
      </section>

      {!status ? (
        <EmptyStateCard
          busy={loading}
          tone={loadFailed && !loading ? "error" : "surface"}
          icon={<CloudDownload size={18} />}
          title={loading ? "正在读取恢复点" : "暂时无法读取恢复点"}
          description={loading ? "正在查询云端备份列表" : "请检查网络后重新加载"}
          actions={loadFailed && !loading ? [{ label: "重新加载", onClick: () => void load() }] : undefined}
        />
      ) : backups.length === 0 ? (
        <EmptyStateCard
          icon={<CloudDownload size={18} strokeWidth={1.9} />}
          title="暂无云端历史恢复点"
          description="首次上传后会在这里显示恢复点。下载时会校验备份完整性。"
        />
      ) : (
        <section className="cloud-card cloud-card--flush" aria-label="历史恢复点列表">
          {backups.map((bk, idx) => (
            <div key={bk.backupId} className="cloud-list-row">
              <div className="cloud-list-row__body">
                <span className="cloud-list-row__title tabular">
                  {idx === 0 ? "最新备份" : "历史备份"} · {formatBytes(bk.byteLength)}
                </span>
                <span className="cloud-list-row__meta tabular">
                  {formatShanghaiDateTime(bk.createdAt) ?? "时间未知"}
                  {bk.uploadKind === "record_delta" ? " · 增量同步" : bk.uploadKind === "full_backup" ? " · 首次上传" : ""}
                </span>
              </div>
              <button
                type="button"
                className="btn-secondary"
                disabled={busy || loading}
                onClick={() => void handleOpenPreview(bk)}
              >
                <ShieldCheck size={15} strokeWidth={2} aria-hidden="true" />
                <span>校验并预览</span>
              </button>
            </div>
          ))}
        </section>
      )}

      {backups.length > 0 && (
        <section className="cloud-card cloud-card--flush" aria-label="分类清除云端校园数据">
          <div className="cloud-list-row">
            <div className="cloud-list-row__body">
              <h2 className="cloud-card__title">停止并清除单类云端校园数据</h2>
              <p className="cloud-card__subtitle">
                清除时会关闭该分类同步，并从最新云端备份移除该类数据。本机内容和历史恢复点不变。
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
                disabled={busy || loading}
                onClick={() => setClearConfirm({ id: cat.id, label: cat.label })}
              >
                <Trash2 size={14} strokeWidth={2} aria-hidden="true" />
                <span>清除云端</span>
              </button>
            </div>
          ))}
        </section>
      )}

      <ModalSheet
        open={preview !== null}
        onClose={() => { if (!busy) setPreview(null); }}
        disableDismiss={busy}
        variant={modalVariant}
        ariaLabel="恢复预览确认"
      >
        {preview && (
          <div className="cloud-modal-inner">
            <h2 className="cloud-modal-title">{historical ? "历史备份" : "最新备份"}已校验</h2>
            <p className="cloud-modal-desc tabular">
              备份创建于 {formatShanghaiDateTime(selected?.createdAt ?? preview.exportedAt) ?? "未知时间"}
            </p>
            <div className="cloud-code-box tabular">
              {`题库：${preview.bankCount} 个 · 题目：${preview.questionCount} 道\n学习记录：${preview.learningEventCount} 条${
                preview.includesLatestProgress ? `（含备份后新增的 ${preview.appendedProgressEventCount} 条）` : ""
              } · 模拟考：${preview.examSessionCount} 场\n倒计时：${preview.countdownCount} 项 · 课表课程：${preview.scheduleCourseCount} 节\n考试安排：${preview.campusExamCount} 场 · 待办：${preview.taskCount} 条${
                preview.navigationMobilePinned != null ||
                preview.navigationDesktopPinned != null
                  ? `\n窄屏导航：${formatNavigationPinnedSummary(preview.navigationMobilePinned)}\n宽屏导航：${formatNavigationPinnedSummary(preview.navigationDesktopPinned)}${
                      status?.syncPreferences.preferences
                        ? ""
                        : "\n（未开启“个性化设置”同步，恢复时将保留本机导航）"
                    }`
                  : ""
              }`}
            </div>

            {selected && (
              <details className="cloud-modal-desc">
                <summary>备份详情</summary>
                <div className="cloud-code-box tabular">
                  {`备份版本 v${selected.version} · 恢复至 v${preview.effectiveVersion ?? selected.version}\n学校 ${preview.schoolId}\n` +
                    (selected.uploadBytes != null ? `本次上传 ${formatBytes(selected.uploadBytes)} · 完整备份 ${formatBytes(selected.byteLength)}\n` : "") +
                    `设备 ${selected.deviceId}\n校验值 ${selected.contentSha256}`}
                </div>
              </details>
            )}
            {!preview.schoolMatches ? (
              <div className="cloud-warning-strip">
                <strong>学校标识不匹配：</strong>
                为避免跨校数据串扰，已禁止恢复该备份文件。
              </div>
            ) : (
              <>
                {hasLocalData ? (
                  <div className="cloud-mode-group" role="radiogroup" aria-label="选择历史恢复方式">
                    <button
                      type="button"
                      role="radio"
                      aria-checked={restoreMode === "copy"}
                      disabled={busy}
                      className={`cloud-mode-choice${restoreMode === "copy" ? " is-selected" : ""}`}
                      onClick={() => {
                        setRestoreMode("copy");
                        setOverwriteConfirmed(false);
                      }}
                    >
                      <span className="cloud-mode-choice__title">导入为独立副本</span>
                      <span className="cloud-mode-choice__desc">
                        保留本机现有内容，将此恢复点额外导入为独立副本；若本机已有同项内容会产生副本，且不会自动更新同步版本。
                      </span>
                    </button>
                    <button
                      type="button"
                      role="radio"
                      aria-checked={restoreMode === "overwrite"}
                      disabled={busy}
                      className={`cloud-mode-choice cloud-mode-choice--critical${restoreMode === "overwrite" ? " is-selected" : ""}`}
                      onClick={() => setRestoreMode("overwrite")}
                    >
                      <span className="cloud-mode-choice__title">覆盖当前空间数据</span>
                      <span className="cloud-mode-choice__desc">
                        替换当前账号的本机数据，覆盖前自动备份，不影响校园登录。
                        {historical && "覆盖后暂停上传，需先回到云服务核对差异。"}
                      </span>
                    </button>
                  </div>
                ) : (
                  <p className="cloud-modal-desc">
                    当前账号在本机尚无数据，确认后将直接恢复到此设备，不影响校园登录。
                  </p>
                )}

                {restoreMode === "overwrite" && (
                  <label className="cloud-confirm-check">
                    <input
                      type="checkbox"
                      disabled={busy}
                      checked={overwriteConfirmed}
                      onChange={(e) => setOverwriteConfirmed(e.target.checked)}
                    />
                    <span>
                      我已确认覆盖当前空间的题库与业务数据（覆盖前将自动备份本机原数据）
                    </span>
                  </label>
                )}

                <div className="cloud-actions cloud-actions--end">
                  <button
                    type="button"
                    className="btn-secondary"
                    disabled={busy}
                    onClick={() => setPreview(null)}
                  >
                    取消
                  </button>
                  <button
                    type="button"
                    className={restoreMode === "overwrite" ? "cloud-btn-critical" : "btn-primary"}
                    disabled={
                      busy || !restoreMode || (restoreMode === "overwrite" && !overwriteConfirmed)
                    }
                    onClick={() => void handleExecuteRestore()}
                  >
                    {busy
                      ? "安全恢复中…"
                      : restoreMode === "overwrite"
                        ? "确认覆盖恢复"
                        : hasLocalData
                          ? "确认导入副本"
                          : "确认恢复到本机"}
                  </button>
                </div>
              </>
            )}
          </div>
        )}
      </ModalSheet>

      <ModalSheet
        open={clearConfirm !== null}
        onClose={() => { if (!busy) setClearConfirm(null); }}
        disableDismiss={busy}
        variant={modalVariant}
        ariaLabel="清除云端分类数据确认"
      >
        {clearConfirm && (
          <div className="cloud-modal-inner">
            <h2 className="cloud-modal-title">清除云端「{clearConfirm.label}」？</h2>
            <p className="cloud-modal-desc">
              确认后将关闭此项云同步，并从最新云端备份中移除该分类（若云端有变化会使用 1 次今日普通同步额度）。本机已保存的数据和历史恢复点不受影响。
            </p>
            <div className="cloud-actions cloud-actions--end">
              <button
                type="button"
                className="btn-secondary"
                disabled={busy}
                onClick={() => setClearConfirm(null)}
              >
                取消
              </button>
              <button
                type="button"
                className="cloud-btn-critical"
                disabled={busy}
                onClick={() => void handleConfirmClearCampus()}
              >
                {busy ? "正在清除…" : "确认清除云端数据"}
              </button>
            </div>
          </div>
        )}
      </ModalSheet>

      <ModalSheet
        open={rollbackConfirmOpen}
        onClose={() => { if (!busy) setRollbackConfirmOpen(false); }}
        disableDismiss={busy}
        variant={modalVariant}
        ariaLabel="回退本机安全快照确认"
      >
        <div className="cloud-modal-inner">
          <h2 className="cloud-modal-title">回到上次覆盖恢复前？</h2>
          <p className="cloud-modal-desc">
            将用上次覆盖恢复前自动留存的本机快照替换当前浏览器空间；覆盖恢复之后在本机新增或修改的数据将被替换，云端备份不受影响。
          </p>
          <div className="cloud-actions cloud-actions--end">
            <button
              type="button"
              className="btn-secondary"
              disabled={busy}
              onClick={() => setRollbackConfirmOpen(false)}
            >
              取消
            </button>
            <button
              type="button"
              className="cloud-btn-critical"
              disabled={busy}
              onClick={() => void handleConfirmRollback()}
            >
              {busy ? "正在回退…" : "确认回退本机"}
            </button>
          </div>
        </div>
      </ModalSheet>
    </div>
  );
}
