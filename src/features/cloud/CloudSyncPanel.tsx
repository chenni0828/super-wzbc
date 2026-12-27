import { CloudDownload, RefreshCw, Upload } from "lucide-react";
import { InlineSyncProgress } from "../../shared/InlineSyncProgress";
import type { CloudStatusOverview } from "./api";

interface Props {
  status: CloudStatusOverview;
  refreshing: boolean;
  busy: boolean;
  error: boolean;
  onRefresh: () => void;
  onSync: (lane: "full_backup" | "progress_events") => void;
  onRestore: () => void;
  onReview: () => void;
  onSettings: () => void;
  onConflicts: () => void;
}

export function CloudSyncPanel({
  status, refreshing, busy, error, onRefresh, onSync, onRestore, onReview, onSettings, onConflicts,
}: Props) {
  const { session, syncPreferences: prefs, localCloudVersion, remoteCloudVersion, quota, backups } = status;
  if (!session) return null;
  const checking = refreshing && !error && remoteCloudVersion == null;
  const unknown = error || (!refreshing && remoteCloudVersion == null);
  const first = !checking && !unknown && !backups.length && (remoteCloudVersion ?? 0) >= localCloudVersion;
  const restore = !checking && !unknown && !!backups.length && !localCloudVersion;
  const newer = !checking && !unknown && (backups[0]?.version ?? 0) > localCloudVersion;
  const conflict = status.openConflictCount > 0;
  const blocked = quota?.writePaused || quota?.globalLevel === "block";
  const fullLimit = !first && quota?.fullLimit != null && quota.fullUsed >= quota.fullLimit;
  const progressLimit = quota?.progressLimit != null && quota.progressUsed >= quota.progressLimit;
  const scope = [
    "倒计时", prefs.questionBank && "题库与学习进度", prefs.schedule && "课表", prefs.exams && "考试",
    prefs.tasks && "学习通待办", prefs.electricitySummary && "电费摘要",
    prefs.librarySeatSummary && "座位摘要", prefs.preferences && "个性化设置",
  ].filter(Boolean).join("、");
  const action = () => {
    if (checking) return {
      title: localCloudVersion
        ? (status.pendingOutboxCount ? `本机有 ${status.pendingOutboxCount} 项改动待同步` : "本机数据已就绪")
        : "正在核对云端同步状态",
      label: "正在核对云端…",
      run: onRefresh,
      disabled: true,
      note: localCloudVersion
        ? "正在后台核对云端版本与今日额度，确认后可继续同步。"
        : "正在后台检查云端备份与今日额度，请稍候。",
    };
    if (unknown) return { title: "暂时无法确认云端版本", label: "重新检查", run: onRefresh,
      note: "本机数据已保留。连接恢复后可继续同步。" };
    if (conflict) return { title: "有待处理的同步冲突", label: backups.length ? "逐项核对" : "处理冲突",
      run: backups.length ? onReview : onConflicts, note: "先核对两端数据，再继续上传。" };
    if (restore || newer) {
      if (status.hasLocalData) return { title: "本机和云端都有数据", label: "核对差异", run: onReview,
        note: "查看云端备份，选择要保留的内容。核对不占上传额度。" };
      return { title: "发现云端备份", label: "从云端恢复", run: onRestore, download: true,
        note: "点击后下载最近的备份及后续学习进度，不占上传额度。" };
    }
    if (first && remoteCloudVersion && !prefs.questionBank) return {
      title: "云端有早期学习进度", label: "设置同步范围", run: onSettings,
      note: "开启题库与学习进度后，可在首次上传时合并这些记录。",
    };
    if (!prefs.cloudSyncEnabled) return { title: "云端同步已关闭", label: "设置同步范围", run: onSettings,
      note: first ? "开启后可手动完成首次全量上传，不占今日额度。" : "本机改动暂时只保存在此设备。" };
    const limit = blocked || quota?.globalLevel === "throttle" || fullLimit;
    return {
      title: first ? "首次全量上传 · 不占今日额度" : status.pendingOutboxCount
        ? `有 ${status.pendingOutboxCount} 项改动待同步` : "本机暂无待传改动",
      label: first ? "首次全量上传" : "同步改动",
      run: () => onSync("full_backup"),
      upload: true,
      disabled: limit && (first || status.pendingOutboxCount > 0),
      note: blocked || quota?.globalLevel === "throttle" ? "云端暂时限制上传，本机改动会保留。"
        : fullLimit ? "今天的普通同步额度已用完，本机改动会保留。"
        : first ? "本次上传所选范围内的全部内容，之后只上传新增、修改和删除的记录。"
        : "只上传有变化的记录。没有改动时可检查其他设备的更新，不扣额度。",
    };
  };
  const primary = action();
  const progress = !checking && !unknown && !first && !restore && !newer && !conflict &&
    prefs.cloudSyncEnabled && prefs.questionBank;
  const displayName = session.displayName?.trim();
  return (
    <section className="cloud-card cloud-summary" aria-label="当前云账号与同步状态">
      <div className="cloud-card__head">
        <div className="cloud-account-summary">
          <div className="cloud-account-title-row">
            <h2 className="cloud-card__title cloud-account-title">{displayName || session.email}</h2>
            {session.role === "admin" && <span className="cloud-account-role">管理员</span>}
          </div>
          {!!displayName && displayName !== session.email && <p className="cloud-card__subtitle">{session.email}</p>}
          <p className="cloud-card__subtitle tabular">
            {localCloudVersion ? `本机 v${localCloudVersion}` : "本机尚未同步"}
            {" · "}
            {checking
              ? "云端状态核对中…"
              : unknown
                ? "云端状态待确认"
                : remoteCloudVersion
                  ? `云端 v${remoteCloudVersion}`
                  : "云端暂无备份"}
          </p>
        </div>
        <button
          type="button"
          className={`btn-ghost cloud-refresh-btn${refreshing ? " is-refreshing" : ""}`}
          aria-label={refreshing ? "正在后台更新云服务状态" : "刷新云服务状态"}
          disabled={refreshing || busy}
          aria-busy={refreshing}
          onClick={onRefresh}
        >
          <RefreshCw size={15} strokeWidth={2} className={refreshing ? "cloud-refresh-spin" : undefined} aria-hidden="true" />
          <span>{refreshing ? "更新中" : "刷新"}</span>
        </button>
      </div>
      <div className="cloud-summary__action">
        <h3>{primary.title}</h3>
        <p className="cloud-card__subtitle">{primary.note}</p>
        {first && primary.upload && <p className="cloud-card__subtitle">本次包含{scope}</p>}
        {busy ? <InlineSyncProgress message="正在处理云端数据…" /> : (
          <div className="cloud-actions">
            <button type="button" className="btn-primary" disabled={refreshing || primary.disabled} onClick={primary.run}>
              {primary.download && <CloudDownload size={16} aria-hidden="true" />}
              {primary.upload && <Upload size={16} aria-hidden="true" />}
              {primary.label}
            </button>
            {progress && (
              <button type="button" className="btn-secondary" disabled={refreshing || blocked || progressLimit}
                onClick={() => onSync("progress_events")}>仅同步学习进度</button>
            )}
          </div>
        )}
      </div>
      {(quota || checking) && !unknown && (
        <dl
          className={`cloud-usage tabular${checking && !quota ? " is-pending" : ""}`}
          aria-label="今日已用同步额度"
        >
          <div>
            <dt>今日普通同步</dt>
            <dd>{quota ? `${quota.fullUsed} / ${quota.fullLimit ?? "不限"}` : "—"}</dd>
          </div>
          <div>
            <dt>今日学习进度</dt>
            <dd>{quota ? `${quota.progressUsed} / ${quota.progressLimit ?? "不限"}` : "—"}</dd>
          </div>
        </dl>
      )}
    </section>
  );
}
