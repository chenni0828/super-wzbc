import { useCallback, useEffect, useState } from "react";
import { ChevronLeft, GitMerge, RefreshCw } from "lucide-react";
import { EmptyStateCard } from "../../shared/EmptyStateCard";
import { FloatingNotice, type FloatingNoticeTone } from "../../shared/FloatingNotice";
import {
  listSyncConflicts,
  resolveSyncConflict,
  type SyncConflictView,
} from "./api";
import "./cloud.css";

interface SyncConflictsPageProps {
  onBack: () => void;
  onResolved?: () => void;
}

function prettyJson(raw: string | null): string {
  if (!raw) return "（无内容）";
  try {
    return JSON.stringify(JSON.parse(raw), null, 2);
  } catch {
    return raw;
  }
}

export function SyncConflictsPage({ onBack, onResolved }: SyncConflictsPageProps) {
  const [conflicts, setConflicts] = useState<SyncConflictView[]>([]);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ message: string; tone: FloatingNoticeTone } | null>(
    null
  );

  const load = useCallback(async () => {
    setBusy(true);
    try {
      const res = await listSyncConflicts();
      if (res.ok && res.data) {
        setConflicts(res.data);
      } else {
        setNotice({ message: res.message, tone: "error" });
      }
    } finally {
      setBusy(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const handleResolve = async (
    conflictId: string,
    resolution: "keep_local" | "keep_remote" | "keep_both"
  ) => {
    if (resolution === "keep_remote" && !window.confirm("采用云端将覆盖本机数据，未同步修改可能丢失。确认继续？")) return;
    setBusy(true);
    try {
      const res = await resolveSyncConflict(conflictId, resolution);
      if (res.ok && res.data) {
        setConflicts(res.data);
        onResolved?.();
        setNotice({ message: res.message, tone: "info" });
      } else {
        setNotice({ message: res.message, tone: "error" });
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="cloud-page">
      <header className="subpage-topbar">
        <button type="button" className="subpage-topbar__back" onClick={onBack}>
          <ChevronLeft size={18} strokeWidth={2} aria-hidden="true" />
          <span>返回</span>
        </button>
        <h1 className="subpage-topbar__title">同步冲突处理</h1>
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

      {conflicts.length === 0 ? (
        <EmptyStateCard
          icon={<GitMerge size={18} strokeWidth={1.9} />}
          title="当前没有待解决的同步冲突"
          description="当多台设备同时修改同一题库或同一版本发生分叉时，系统会保留双方版本并列示在此处供您裁决，绝不静默覆盖。"
        />
      ) : (
        conflicts.map((item) => (
          <section key={item.conflictId} className="cloud-card" aria-label="同步冲突项">
            <div>
              <h2 className="cloud-card__title">
                {item.entityType} · {item.entityId}（字段：{item.fieldName}）
              </h2>
              <p className="cloud-card__subtitle tabular">
                发现时间：{item.createdAt.replace("T", " ").slice(0, 16)}
              </p>
            </div>

            <div className="cloud-compare-grid">
              <div className="cloud-compare-box">
                <span className="cloud-compare-box__label">本机版本</span>
                <pre className="cloud-compare-box__content">{prettyJson(item.localJson)}</pre>
              </div>
              <div className="cloud-compare-box">
                <span className="cloud-compare-box__label">云端版本</span>
                <pre className="cloud-compare-box__content">{prettyJson(item.remoteJson)}</pre>
              </div>
            </div>

            <div className="cloud-actions">
              <button
                type="button"
                className="btn-primary"
                disabled={busy}
                onClick={() => void handleResolve(item.conflictId, "keep_both")}
              >
                保留双份（推荐）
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
                className="btn-secondary"
                disabled={busy}
                onClick={() => void handleResolve(item.conflictId, "keep_remote")}
              >
                采用云端
              </button>
            </div>
          </section>
        ))
      )}
    </div>
  );
}
