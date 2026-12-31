import { useCallback, useEffect, useState } from "react";
import { ChevronLeft, GitMerge, RefreshCw } from "lucide-react";
import { useViewportMode } from "../../platform/viewport";
import { formatShanghaiDateTime } from "../../shared/time";
import { EmptyStateCard } from "../../shared/EmptyStateCard";
import { FloatingNotice, type FloatingNoticeTone } from "../../shared/FloatingNotice";
import { InlineSyncProgress } from "../../shared/InlineSyncProgress";
import { ModalSheet } from "../../shared/ModalSheet";
import {
  listSyncConflicts,
  resolveSyncConflict,
  type SyncConflictView,
} from "./api";
import "./cloud.css";

interface SyncConflictsPageProps {
  backLabel?: string;
  onBack: () => void;
  onResolved?: () => void;
}

type ConflictVersionInfo = {
  localVersion: number | null;
  serverVersion: number | null;
  laneLabel: string;
  isSnapshot: boolean;
  localSummary: string;
  remoteSummary: string;
};

function parseRecord(raw: string | null): Record<string, unknown> | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function readVersion(obj: Record<string, unknown> | null, key: string): number | null {
  const val = obj?.[key];
  return typeof val === "number" && Number.isFinite(val) ? val : null;
}

export function describeConflict(item: SyncConflictView): ConflictVersionInfo {
  const localObj = parseRecord(item.localJson);
  const remoteObj = parseRecord(item.remoteJson);
  const baseObj = parseRecord(item.baseJson);
  const localVersion = readVersion(localObj, "localVersion") ?? readVersion(baseObj, "baseVersion");
  const serverVersion = readVersion(remoteObj, "serverVersion");
  const laneLabel =
    item.entityId === "progress_events"
      ? "同步学习进度时发现云端版本已更新"
      : item.entityId === "full_backup"
        ? "普通同步时发现云端版本已更新"
        : "同步时发现两端数据版本不一致";
  const isSnapshot = item.entityType === "cloud_snapshot";
  return {
    localVersion,
    serverVersion,
    laneLabel,
    isSnapshot,
    localSummary:
      localVersion !== null
        ? localVersion > 0
          ? `版本 v${localVersion}`
          : "尚未同步过"
        : "本机当前内容",
    remoteSummary:
      serverVersion !== null ? `版本 v${serverVersion}` : "云端最新备份",
  };
}

export function SyncConflictsPage({
  backLabel = "云服务",
  onBack,
  onResolved,
}: SyncConflictsPageProps) {
  const viewport = useViewportMode();
  const [conflicts, setConflicts] = useState<SyncConflictView[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadFailed, setLoadFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [busyLabel, setBusyLabel] = useState<string | null>(null);
  const [remoteConfirm, setRemoteConfirm] = useState<{
    item: SyncConflictView;
    info: ConflictVersionInfo;
  } | null>(null);
  const [notice, setNotice] = useState<{ message: string; tone: FloatingNoticeTone } | null>(
    null
  );

  const load = useCallback(async () => {
    setLoading(true);
    setLoadFailed(false);
    try {
      const res = await listSyncConflicts();
      if (res.ok && res.data) {
        setConflicts(res.data);
      } else {
        setLoadFailed(true);
        setNotice({ message: res.message, tone: "error" });
      }
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const handleResolve = async (
    conflictId: string,
    resolution: "keep_local" | "keep_remote" | "keep_both"
  ) => {
    if (busy) return;
    setBusy(true);
    setBusyLabel(
      resolution === "keep_remote"
        ? "正在下载并采用云端版本…"
        : resolution === "keep_both"
          ? "正在下载云端内容并保留双份…"
          : "正在核对云端版本并保留本机…"
    );
    try {
      const res = await resolveSyncConflict(conflictId, resolution);
      setRemoteConfirm(null);
      if (res.ok && res.data) {
        setConflicts(res.data);
        onResolved?.();
        setNotice({ message: res.message, tone: "info" });
      } else {
        if (res.code === "VERSION_CONFLICT") await load();
        setNotice({ message: res.message, tone: "error" });
      }
    } finally {
      setBusy(false);
      setBusyLabel(null);
    }
  };

  return (
    <div className="cloud-page">
      <header className="subpage-topbar">
        <button type="button" className="subpage-topbar__back" onClick={onBack}>
          <ChevronLeft size={18} strokeWidth={2} aria-hidden="true" />
          <span>{backLabel}</span>
        </button>
        <h1 className="subpage-topbar__title">同步冲突处理</h1>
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

      {loading && conflicts.length === 0 ? (
        <EmptyStateCard
          busy
          icon={<GitMerge size={18} strokeWidth={1.9} />}
          title="正在读取同步冲突"
          description="正在检查本机待处理的版本冲突"
        />
      ) : loadFailed && conflicts.length === 0 ? (
        <EmptyStateCard
          tone="error"
          icon={<GitMerge size={18} strokeWidth={1.9} />}
          title="同步冲突读取失败"
          description="请重新读取待处理的冲突列表"
          actions={[{ label: "重试", onClick: () => void load() }]}
        />
      ) : conflicts.length === 0 ? (
        <EmptyStateCard
          icon={<GitMerge size={18} strokeWidth={1.9} />}
          title="当前没有待解决的同步冲突"
          description="其他设备已提交新版本时，可在这里决定保留方式。"
        />
      ) : (
        conflicts.map((item) => {
          const info = describeConflict(item);
          return (
            <section key={item.conflictId} className="cloud-card" aria-label="同步冲突项">
              <div>
                <h2 className="cloud-card__title">
                  {info.isSnapshot ? "云端备份已被其他设备更新" : "本机与云端内容不一致"}
                </h2>
                <p className="cloud-card__subtitle tabular">
                  {info.laneLabel} · 发现于 {formatShanghaiDateTime(item.createdAt) ?? "未知时间"}
                </p>
              </div>

              <div className="cloud-compare-grid">
                <div className="cloud-compare-box">
                  <span className="cloud-compare-box__label">本机记录</span>
                  <strong className="cloud-compare-box__value tabular">{info.localSummary}</strong>
                  <span className="cloud-list-row__meta">包含此设备尚未上传的改动</span>
                </div>
                <div className="cloud-compare-box">
                  <span className="cloud-compare-box__label">云端最新</span>
                  <strong className="cloud-compare-box__value tabular">{info.remoteSummary}</strong>
                  <span className="cloud-list-row__meta">其他设备提交的最新备份版本</span>
                </div>
              </div>

              <ul className="cloud-conflict-guide">
                <li><strong>保留双份</strong>：下载云端内容并与本机共存，重复项另存为副本，不丢失任何改动。</li>
                <li><strong>保留本机</strong>：保持本机数据不变并确认当前云端版本，下次同步时上传本机改动。</li>
                <li><strong>采用云端</strong>：用云端最新备份覆盖本机数据（覆盖前自动留存安全备份，不影响校园登录）。</li>
              </ul>

              <div className="cloud-actions">
                <button
                  type="button"
                  className="btn-secondary"
                  disabled={busy}
                  onClick={() => void handleResolve(item.conflictId, "keep_both")}
                >
                  保留双份
                </button>
                <button
                  type="button"
                  className="btn-secondary"
                  disabled={busy}
                  onClick={() => void handleResolve(item.conflictId, "keep_local")}
                >
                  保留本机
                </button>
                <button
                  type="button"
                  className="cloud-btn-critical"
                  disabled={busy}
                  onClick={() => setRemoteConfirm({ item, info })}
                >
                  采用云端
                </button>
              </div>
            </section>
          );
        })
      )}

      <ModalSheet
        open={remoteConfirm !== null}
        onClose={() => { if (!busy) setRemoteConfirm(null); }}
        disableDismiss={busy}
        variant={viewport === "mobile" ? "sheet" : "dialog"}
        ariaLabel="采用云端版本确认"
      >
        {remoteConfirm && (
          <div className="cloud-modal-inner">
            <h2 className="cloud-modal-title">确认采用云端版本？</h2>
            <p className="cloud-modal-desc tabular">
              将使用云端 {remoteConfirm.info.remoteSummary} 覆盖本机（当前 {remoteConfirm.info.localSummary}）。
              本机尚未上传的修改会被替换；覆盖前会自动留存本机安全备份，校园登录态不受影响。
            </p>
            <div className="cloud-actions cloud-actions--end">
              <button
                type="button"
                className="btn-secondary"
                disabled={busy}
                onClick={() => setRemoteConfirm(null)}
              >
                取消
              </button>
              <button
                type="button"
                className="cloud-btn-critical"
                disabled={busy}
                onClick={() => void handleResolve(remoteConfirm.item.conflictId, "keep_remote")}
              >
                {busy ? "正在覆盖…" : "确认采用云端"}
              </button>
            </div>
          </div>
        )}
      </ModalSheet>
    </div>
  );
}
