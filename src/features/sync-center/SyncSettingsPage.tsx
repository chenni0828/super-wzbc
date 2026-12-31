import { useCallback, useEffect, useRef, useState } from "react";
import {
  ChevronLeft,
  ChevronRight,
  Cloud,
  History,
  RefreshCw,
  Trash2,
} from "lucide-react";
import type { AccountSubPageId } from "../../app/navigation";
import { SCHOOL_MANIFEST } from "../../platform/schoolConfig";
import { isTauriRuntime } from "../../platform/tauriBridge";
import { EmptyStateCard } from "../../shared/EmptyStateCard";
import { FloatingNotice, type FloatingNoticeTone } from "../../shared/FloatingNotice";
import { InlineSyncProgress } from "../../shared/InlineSyncProgress";
import { SelectField, type SelectFieldOption } from "../../shared/SelectField";
import {
  clearSyncCenterLogs,
  createDefaultCloudSyncScope,
  getSyncCenterSnapshot,
  runDueLocalFetches,
  updateCloudSyncPreferences,
  updateFetchPolicy,
  type CloudSyncScopePreferences,
  type FetchFrequency,
  type LocalFetchPolicyView,
  type SyncCenterSnapshot,
} from "./api";
import "./syncCenter.css";

type SyncSegmentId = "local" | "cloud" | "logs";

interface SyncSettingsPageProps {
  initialSegment?: "cloud" | "logs";
  onBack: () => void;
  onOpenSubPage: (page: AccountSubPageId) => void;
  dataRevision?: number;
  onDataChanged?: () => void;
}

const LOCAL_GROUPS = [
  { title: "学习通", keys: ["tasks_full", "account_session_check"],
    note: "获取待办时一并验证账号。同一轮无需重复读取课程列表。" },
  { title: "教务系统", keys: ["schedule", "exams"],
    note: "首次登录会自动全量同步一次课表与考试；日常自动获取默认关闭，失效后需手动授权，不会自动续期。" },
  { title: "智慧门户", keys: ["electricity", "library_seat"],
    note: "电费和座位分别按所选频率获取，不会触发教务查询。" },
];

const LOG_NAMES: Record<string, string> = {
  full_backup: "普通同步", record_delta: "同步改动", progress_events: "学习进度",
  cloud_auth: "云账号", claim_local: "认领访客数据", conflict_resolve: "处理冲突",
  latest: "从云端恢复", copy: "恢复为副本", overwrite: "覆盖恢复",
};

const MANUAL_OPTIONS = [
  { value: "manual", label: "仅手动补取" },
  { value: "off", label: "关闭" },
];

const PORTAL_FREQ_OPTIONS: readonly SelectFieldOption[] = [
  { value: "daily_first_login", label: "每日首次登录" },
  { value: "every_login", label: "每次登录" },
  { value: "daily_first_open", label: "每日首次打开" },
  { value: "daily_midnight", label: "每天零点补取" },
  ...MANUAL_OPTIONS,
];

const CHAOXING_FREQ_OPTIONS: readonly SelectFieldOption[] = [
  { value: "interval:30", label: "每次登录 + 每 30 分钟" },
  { value: "interval:60", label: "每次登录 + 每 60 分钟" },
  { value: "interval:120", label: "每次登录 + 每 120 分钟" },
  { value: "interval:360", label: "每次登录 + 每 6 小时" },
  { value: "daily_first_open", label: "每次登录 + 每日首次打开" },
  { value: "every_login", label: "仅每次登录" },
  ...MANUAL_OPTIONS,
];

const SESSION_CHECK_FREQ_OPTIONS: readonly SelectFieldOption[] = [
  { value: "daily_first_open", label: "每次登录 + 每日首次打开" },
  { value: "daily_first_login", label: "每日首次登录" },
  { value: "every_login", label: "每次登录" },
  { value: "daily_midnight", label: "每天零点补检" },
  { value: "interval:30", label: "每次登录 + 每 30 分钟" },
  { value: "interval:60", label: "每次登录 + 每 60 分钟" },
  { value: "interval:120", label: "每次登录 + 每 120 分钟" },
  { value: "interval:360", label: "每次登录 + 每 6 小时" },
  ...MANUAL_OPTIONS,
];

function policySelectValue(policy: LocalFetchPolicyView): string {
  if (!policy.enabled || policy.frequency === "off") return "off";
  if (policy.frequency === "interval") return `interval:${policy.intervalMinutes ?? 60}`;
  return policy.frequency;
}

function formatShortTime(iso: string | null): string {
  if (!iso) return "尚未运行";
  const time = Date.parse(iso);
  if (!Number.isFinite(time)) return iso;
  return new Date(time + 8 * 3600_000).toISOString().slice(0, 16).replace("T", " ");
}

function statusBadgeLabel(status: string | null): { text: string; critical: boolean } {
  switch (status) {
    case "ok":
      return { text: "正常", critical: false };
    case "skipped":
      return { text: "已跳过", critical: false };
    case "error":
      return { text: "失败", critical: true };
    case "attention":
      return { text: "需处理", critical: true };
    default:
      return { text: "待运行", critical: false };
  }
}

export function SyncSettingsPage({
  initialSegment,
  onBack,
  onOpenSubPage,
  dataRevision = 0,
  onDataChanged,
}: SyncSettingsPageProps) {
  const caps = SCHOOL_MANIFEST.capabilities;
  const isWeb = !isTauriRuntime();
  const tabs: [SyncSegmentId, string][] = [];
  if (!isWeb) tabs.push(["local", "本机获取"]);
  if (caps.cloudSync) tabs.push(["cloud", "云端同步"]);
  tabs.push(["logs", "最近记录"]);
  const [segment, setSegment] = useState<SyncSegmentId>(initialSegment ?? tabs[0][0]);
  const [snapshot, setSnapshot] = useState<SyncCenterSnapshot | null>(null);
  const [busy, setBusy] = useState(false);
  const [runningDue, setRunningDue] = useState(false);
  const [notice, setNotice] = useState<{ message: string; tone: FloatingNoticeTone } | null>(
    null
  );

  const working = busy || runningDue;
  const [loadFailed, setLoadFailed] = useState(false);
  const requestSeq = useRef(0);

  const loadSnapshot = useCallback(async () => {
    const seq = ++requestSeq.current;
    const res = await getSyncCenterSnapshot();
    if (seq !== requestSeq.current) return;
    setLoadFailed(!res.ok);
    if (res.ok && res.data) {
      setSnapshot(res.data);
    } else if (!res.ok) {
      setNotice({ message: res.message, tone: "error" });
    }
  }, []);

  useEffect(() => {
    void loadSnapshot();
  }, [loadSnapshot, dataRevision]);

  const handleChangePolicy = async (policy: LocalFetchPolicyView, rawVal: string) => {
    let frequency: FetchFrequency = "manual";
    let intervalMinutes: number | null = null;
    if (rawVal.startsWith("interval:")) {
      frequency = "interval";
      intervalMinutes = Number(rawVal.split(":")[1] || 60);
    } else {
      frequency = rawVal as FetchFrequency;
    }

    requestSeq.current++;
    setBusy(true);
    try {
      const res = await updateFetchPolicy({
        moduleId: policy.moduleId,
        frequency,
        intervalMinutes,
        enabled: frequency !== "off",
      });
      if (res.ok && res.data) {
        setSnapshot(res.data);
        setNotice({ message: `已更新「${policy.label}」获取频率`, tone: "info" });
      } else {
        setNotice({ message: res.message, tone: "error" });
      }
    } finally {
      setBusy(false);
    }
  };

  const handleRunDueNow = async () => {
    setRunningDue(true);
    try {
      const res = await runDueLocalFetches("manual");
      if (res.ok && res.data) {
        setNotice({ message: res.message, tone: res.data.failedModules.length ? "error" : "info" });
        if ((res.data.executedModules.length || res.data.failedModules.length) && onDataChanged) {
          onDataChanged?.();
        } else {
          await loadSnapshot();
        }
      } else {
        setNotice({ message: res.message, tone: "error" });
      }
    } finally {
      setRunningDue(false);
    }
  };

  const handleToggleCloudPref = async (key: keyof CloudSyncScopePreferences) => {
    const current = snapshot?.cloudPreferences ?? createDefaultCloudSyncScope();
    const next: CloudSyncScopePreferences = {
      ...current,
      [key]: !current[key],
    };
    requestSeq.current++;
    setBusy(true);
    try {
      const res = await updateCloudSyncPreferences(next);
      if (res.ok && res.data) {
        setSnapshot(res.data);
        setNotice({ message: "已更新云端同步范围", tone: "info" });
      } else {
        setNotice({ message: res.message, tone: "error" });
      }
    } finally {
      setBusy(false);
    }
  };

  const handleClearLogs = async () => {
    requestSeq.current++;
    setBusy(true);
    try {
      const res = await clearSyncCenterLogs();
      if (res.ok && res.data) {
        setSnapshot(res.data);
        setNotice({ message: "已清空本机同步记录", tone: "info" });
      } else {
        setNotice({ message: res.message, tone: "error" });
      }
    } finally {
      setBusy(false);
    }
  };

  const supportedPolicies = (snapshot?.policies ?? []).filter((p) => p.supported);
  const prefs = snapshot?.cloudPreferences ?? createDefaultCloudSyncScope();
  const toggle = (key: keyof CloudSyncScopePreferences, title: string, note?: string) => (
    <div className="sync-row">
      <div className="sync-row__main">
        <span className="sync-row__title">{title}</span>
        {note && <span className="sync-row__meta">{note}</span>}
      </div>
      <button type="button" role="switch" aria-checked={prefs[key]} aria-label={title} className="sync-switch"
        disabled={working || (key !== "cloudSyncEnabled" && !prefs.cloudSyncEnabled)
          || (key === "autoProgressSync" && !prefs.questionBank)}
        onClick={() => void handleToggleCloudPref(key)}>
        <span className="sync-switch__thumb" />
      </button>
    </div>
  );

  return (
    <div className="sync-center-page">
      <header className="subpage-topbar">
        <button type="button" className="subpage-topbar__back" onClick={onBack}>
          <ChevronLeft size={18} strokeWidth={2} aria-hidden="true" />
          <span>{initialSegment ? "云服务" : "个人中心"}</span>
        </button>
        <h1 className="subpage-topbar__title">自动获取与同步</h1>
        <div className="subpage-topbar__right">
          {segment === "local" && !isWeb && (
            <button
              type="button"
              className="subpage-topbar__action"
              disabled={working || !supportedPolicies.some(p => p.enabled)}
              onClick={() => void handleRunDueNow()}
            >
              <RefreshCw size={14} strokeWidth={2} aria-hidden="true" />
              <span>{runningDue ? "补取中…" : "立即补取"}</span>
            </button>
          )}
          {segment === "logs" && (snapshot?.logs.length ?? 0) > 0 && (
            <button
              type="button"
              className="subpage-topbar__action"
              disabled={working}
              onClick={() => void handleClearLogs()}
            >
              <Trash2 size={14} strokeWidth={2} aria-hidden="true" />
              <span>清空</span>
            </button>
          )}
        </div>
      </header>

      <FloatingNotice
        message={notice?.message ?? null}
        tone={notice?.tone ?? "info"}
        onClose={() => setNotice(null)}
      />

      <div className="sync-segmented" role="group" aria-label="同步设置">
        {tabs.map(([id, title]) => (
          <button key={id} type="button" aria-pressed={segment === id}
            className={`sync-segmented__item${segment === id ? " is-active" : ""}`}
            onClick={() => setSegment(id)}>
            {title}
          </button>
        ))}
      </div>

      {!snapshot ? (
        <EmptyStateCard
          busy={!loadFailed}
          tone={loadFailed ? "error" : "surface"}
          icon={<RefreshCw size={18} />}
          title={loadFailed ? "无法读取设置" : "正在读取设置"}
          description={loadFailed ? "请检查本机状态后重试" : "正在读取此设备上的频率和同步范围"}
          actions={
            loadFailed
              ? [
                  {
                    label: "重试",
                    onClick: () => {
                      setLoadFailed(false);
                      setNotice(null);
                      void loadSnapshot();
                    },
                  },
                ]
              : undefined
          }
        />
      ) : segment === "local" ? (
        <section className="sync-panel" aria-label="本机自动获取策略">
          <p className="sync-note">
            本机直接从校园系统获取数据，不消耗云端额度。立即补取只运行已登录且未关闭的项目。
          </p>
          {runningDue && <InlineSyncProgress message="正在按当前策略补取本机校园数据…" />}
          {!supportedPolicies.length && (
            <EmptyStateCard icon={<RefreshCw size={18} />} title="本校暂无可自动获取的项目"
              description="仍可使用题库练习和倒计时。" />
          )}
          {LOCAL_GROUPS.map(group => {
            const rows = group.keys.map(key => supportedPolicies.find(p => p.moduleId === key))
              .filter((p): p is LocalFetchPolicyView => !!p);
            if (!rows.length) return null;
            return (
              <section className="sync-card" key={group.title}>
                <div className="sync-card__header">
                  <div>
                    <h2 className="sync-card__title">{group.title}</h2>
                    <p className="sync-card__desc">{group.note}</p>
                  </div>
                </div>
                {rows.map(policy => {
                  const badge = statusBadgeLabel(policy.lastStatus);
                  const options = policy.moduleId === "account_session_check" ? SESSION_CHECK_FREQ_OPTIONS
                    : policy.providerId === "chaoxing" ? CHAOXING_FREQ_OPTIONS : PORTAL_FREQ_OPTIONS;
                  return (
                    <div key={policy.moduleId} className="sync-row sync-row--policy">
                      <div className="sync-row__main">
                        <span className="sync-row__title">{policy.label}</span>
                        <span className="sync-row__meta tabular">
                          {formatShortTime(policy.lastRunAt)}{policy.lastRunAt && ` · ${badge.text}`}
                        </span>
                        {badge.critical && policy.lastMessage && <span className="sync-row__meta">{policy.lastMessage}</span>}
                      </div>
                      <div className="sync-row__select">
                        <SelectField value={policySelectValue(policy)} options={options} size="sm"
                          ariaLabel={`${policy.label}频率`} disabled={working}
                          onChange={val => void handleChangePolicy(policy, val)} />
                      </div>
                    </div>
                  );
                })}
              </section>
            );
          })}
        </section>
      ) : segment === "cloud" ? (
        <section className="sync-panel" aria-label="云端同步设置">
          <button type="button" className="sync-quick-link" onClick={() => onOpenSubPage("cloud-account")}>
            <Cloud size={19} aria-hidden="true" />
            <div className="sync-row__main">
              <div className="sync-quick-link__title">{snapshot.cloudSignedIn ? "云账号与同步" : "登录云账号"}</div>
              <div className="sync-quick-link__desc tabular">
                {!snapshot.cloudSignedIn ? "登录后设置此设备的同步范围"
                  : !snapshot.cloudVersion ? "在云服务页进行首次上传或恢复"
                  : `本机 v${snapshot.cloudVersion} · ${snapshot.pendingOutboxCount} 项待同步`}
              </div>
            </div>
            <ChevronRight size={16} aria-hidden="true" />
          </button>
          {snapshot.cloudSignedIn && (
            <>
              <section className="sync-card">
                {toggle("cloudSyncEnabled", "开启云端同步", "只对当前账号和设备生效。关闭后保留已有备份。")}
                {toggle("autoNightlySync", "夜间自动同步改动",
                  snapshot.autoSyncWindowLabel + "，有改动时每天最多自动上传一次。")}
                {toggle("autoProgressSync", "自动上传学习进度", prefs.questionBank
                  ? "有新答题记录时，至少间隔 10 分钟上传，使用独立额度。" : "请先开启题库与学习进度同步。")}
              </section>
              <section className="sync-card">
                <div className="sync-card__header">
                  <div>
                    <h2 className="sync-card__title">个人数据</h2>
                    <p className="sync-card__desc">开启云端同步后，倒计时随普通改动一起上传。</p>
                  </div>
                </div>
                {toggle("questionBank", "题库与学习进度", "同步收藏、笔记、错题和模拟考试。登录或回到前台时接收已同步题库的学习进度。")}
                {toggle("preferences", "个性化设置", "同步导航栏的功能入口与顺序。主题仅保存在本机。")}
              </section>
              {!isWeb && (caps.schedule || caps.exams || caps.tasks || caps.electricity || caps.librarySeat) && (
                <section className="sync-card">
                  <div className="sync-card__header">
                    <div>
                      <h2 className="sync-card__title">校园数据</h2>
                      <p className="sync-card__desc">只上传本机已获取的内容。开启后不会触发校园登录或抓取。</p>
                    </div>
                  </div>
                  {caps.schedule && toggle("schedule", "课表", "包括学期设置和手动课程。")}
                  {caps.exams && toggle("exams", "考试安排")}
                  {caps.tasks && toggle("tasks", "学习通待办", "不上传带登录参数的链接。")}
                  {caps.electricity && toggle("electricitySummary", "电费摘要", "不含房间号和充值流水。")}
                  {caps.librarySeat && toggle("librarySeatSummary", "座位状态摘要", "不含预约凭证。")}
                </section>
              )}
              <p className="sync-note">
                {isWeb ? "网页版只查看已恢复的校园数据。请在 Windows、Android 或 iOS 设置校园数据的获取和上传。" :
                  "校园账号、密码和登录凭证不上传。关闭分类只会停止同步，已有数据可在备份与恢复中清除。"}
              </p>
              {snapshot.openConflictCount > 0 && <button type="button" className="btn-secondary"
                onClick={() => onOpenSubPage("sync-conflicts")}>
                处理 {snapshot.openConflictCount} 项同步冲突
              </button>}
            </>
          )}
        </section>
      ) : (
        <section className="sync-panel" aria-label="最近同步与获取记录">
          {!snapshot.logs.length ? (
            <EmptyStateCard icon={<History size={18} />} title="暂无同步记录"
              description="最近的获取、同步和恢复记录会显示在这里。" />
          ) : (
            <div className="sync-card">
              {snapshot.logs.map(log => {
                const badge = statusBadgeLabel(log.status);
                return (
                  <div key={log.id} className="sync-log-row">
                    <div className="sync-row__main">
                      <div className="sync-row__title-line">
                        <span className="sync-row__title">
                          {supportedPolicies.find(p => p.moduleId === log.moduleId)?.label ??
                            LOG_NAMES[log.moduleId] ?? log.moduleId}
                        </span>
                        <span className={`sync-badge${badge.critical ? " sync-badge--critical" : ""}`}>{badge.text}</span>
                      </div>
                      <span className="sync-row__meta">{log.detail}</span>
                    </div>
                    <time className="sync-log-row__time tabular" dateTime={log.createdAt}>{formatShortTime(log.createdAt)}</time>
                  </div>
                );
              })}
            </div>
          )}
        </section>
      )}
    </div>
  );
}
