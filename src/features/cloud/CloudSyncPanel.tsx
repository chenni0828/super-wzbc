import { CloudDownload, RefreshCw, Upload } from "lucide-react";
import { InlineSyncProgress } from "../../shared/InlineSyncProgress";
import { formatShanghaiDateTime } from "../../shared/time";
import { chooseSyncLane, describeUpload, hasUploadContent } from "./syncPlan";
import type { CloudStatusOverview, CloudSyncNowInput } from "./api";

interface Props {
  status: CloudStatusOverview;
  refreshing: boolean;
  busy: boolean;
  error: boolean;
  onRefresh: () => void;
  onSync: (lane: CloudSyncNowInput["lane"]) => void;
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
  const { lane, blocked, partial, progressLimited } = chooseSyncLane(status);
  const plan = status.syncPlan;
  const remoteTime = formatShanghaiDateTime(status.remoteUpdatedAt ?? backups[0]?.createdAt);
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
    if (remoteCloudVersion != null && remoteCloudVersion < localCloudVersion) return {
      title: "云端版本早于本机记录", label: "重新检查", run: onRefresh, note: "已暂停上传，请重新核对云端状态。",
    };
    if (first && plan && !hasUploadContent(plan)) return {
      title: "当前范围内暂无可上传数据", label: "设置同步范围", run: onSettings,
      note: status.hasUnclaimedLocalData ? "请先迁入上方的游客数据，再上传到云端。" : "添加题库、倒计时或调整范围后再上传。",
    };
    const noChanges = !first && !status.pendingOutboxCount;
    const canPull = (remoteCloudVersion ?? 0) > localCloudVersion && prefs.questionBank;
    if (noChanges && canPull) return {
      title: "其他设备有新学习进度", label: "接收进度", run: () => onSync("pull_progress"),
      note: "只接收已同步题库的学习记录，不占上传额度。", download: true,
    };
    const useProgress = lane === "progress_events";
    return {
      title: first ? "首次全量上传 · 不占今日额度" : plan?.progressOnly
        ? `有 ${plan.eligibleProgress} 条学习记录待同步` : status.pendingOutboxCount
        ? `有 ${status.pendingOutboxCount} 项改动待同步` : "本机暂无待传改动",
      label: first ? "首次全量上传" : partial ? "先同步进度" : "同步改动",
      run: () => onSync(lane),
      upload: true,
      disabled: blocked && !noChanges,
      note: noChanges ? "可检查其他设备的更新，没有改动不扣额度。"
        : blocked ? "当前没有可用的上传额度，本机改动会保留。"
        : first ? (status.hasUnclaimedLocalData ? "未迁入的游客数据不包含在内。" : "之后只上传发生变化的记录。")
        : partial ? `本次先上传 ${Math.min(500, plan?.eligibleProgress ?? 0)} 条学习记录，其余改动留在本机待同步。`
        : useProgress ? "本次只用学习进度额度，不占普通同步额度。"
        : plan?.progressOnly && progressLimited ? "进度额度已用完，本次将使用 1 次普通同步额度。"
        : "本次使用普通同步，包含所选范围内的全部改动。",
    };
  };
  const primary = action();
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
            {checking
              ? "云端状态核对中…"
              : unknown
                ? "云端状态待确认"
                : remoteCloudVersion
                  ? remoteTime ? `云端更新于 ${remoteTime}` : "云端已有数据"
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
        {first && primary.upload && (
          <p className="cloud-card__subtitle tabular">本次包含{plan ? describeUpload(plan) : scope}</p>
        )}
        {busy ? <InlineSyncProgress message="正在处理云端数据…" /> : (
          <div className="cloud-actions">
            <button type="button" className="btn-primary" disabled={refreshing || primary.disabled} onClick={primary.run}>
              {primary.download && <CloudDownload size={16} aria-hidden="true" />}
              {primary.upload && <Upload size={16} aria-hidden="true" />}
              {primary.label}
            </button>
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
