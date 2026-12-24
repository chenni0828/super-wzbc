import { useCallback, useEffect, useState } from "react";
import {
  ChevronLeft,
  ChevronRight,
  Cloud,
  History,
  RefreshCw,
  ShieldCheck,
  Trash2,
} from "lucide-react";
import type { AccountSubPageId } from "../../app/navigation";
import { SCHOOL_MANIFEST } from "../../platform/schoolConfig";
import { isTauriRuntime } from "../../platform/tauriBridge";
import { EmptyStateCard } from "../../shared/EmptyStateCard";
import { FloatingNotice, type FloatingNoticeTone } from "../../shared/FloatingNotice";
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
  onBack: () => void;
  onOpenSubPage: (page: AccountSubPageId) => void;
  dataRevision?: number;
  onDataChanged?: () => void;
}

const PORTAL_FREQ_OPTIONS: readonly SelectFieldOption[] = [
  { value: "daily_first_login", label: "每日首次登录" },
  { value: "every_login", label: "每次登录" },
  { value: "daily_first_open", label: "每日首次打开" },
  { value: "daily_midnight", label: "每天零点补取" },
  { value: "manual", label: "不自动刷新" },
];

const CHAOXING_FREQ_OPTIONS: readonly SelectFieldOption[] = [
  { value: "interval:30", label: "每次登录 + 每 30 分钟" },
  { value: "interval:60", label: "每次登录 + 每 60 分钟" },
  { value: "interval:120", label: "每次登录 + 每 120 分钟" },
  { value: "interval:360", label: "每次登录 + 每 6 小时" },
  { value: "daily_first_open", label: "每次登录 + 每日首次打开" },
  { value: "every_login", label: "仅每次登录" },
  { value: "manual", label: "不自动刷新" },
];

const SESSION_CHECK_FREQ_OPTIONS: readonly SelectFieldOption[] = [
  { value: "daily_first_open", label: "每日首次打开" },
  { value: "daily_first_login", label: "每日首次登录" },
  { value: "every_login", label: "每次登录" },
  { value: "daily_midnight", label: "每天零点补检" },
  { value: "interval:30", label: "每 30 分钟" },
  { value: "interval:60", label: "每 60 分钟" },
  { value: "interval:120", label: "每 120 分钟" },
  { value: "interval:360", label: "每 6 小时" },
  { value: "manual", label: "仅手动检查" },
];

function policySelectValue(policy: LocalFetchPolicyView): string {
  if (
    (policy.providerId === "chaoxing" ||
      policy.moduleId === "account_session_check") &&
    policy.frequency === "interval"
  ) {
    return `interval:${policy.intervalMinutes ?? 60}`;
  }
  if (policy.frequency === "off") return "manual";
  return policy.frequency;
}

function formatShortTime(iso: string | null): string {
  if (!iso) return "尚未运行";
  return iso.replace("T", " ").slice(0, 16);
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
  onBack,
  onOpenSubPage,
  dataRevision = 0,
  onDataChanged,
}: SyncSettingsPageProps) {
  const [segment, setSegment] = useState<SyncSegmentId>("local");
  const [snapshot, setSnapshot] = useState<SyncCenterSnapshot | null>(null);
  const [busy, setBusy] = useState(false);
  const [runningDue, setRunningDue] = useState(false);
  const [notice, setNotice] = useState<{ message: string; tone: FloatingNoticeTone } | null>(
    null
  );

  const isWeb = !isTauriRuntime();

  const loadSnapshot = useCallback(async () => {
    const res = await getSyncCenterSnapshot();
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
        setNotice({ message: res.data.summary, tone: "info" });
        if (res.data.executedModules.length > 0 && onDataChanged) {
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
  const caps = SCHOOL_MANIFEST.capabilities;

  return (
    <div className="sync-center-page">
      <header className="subpage-topbar">
        <button type="button" className="subpage-topbar__back" onClick={onBack}>
          <ChevronLeft size={18} strokeWidth={2} aria-hidden="true" />
          <span>个人中心</span>
        </button>
        <h1 className="subpage-topbar__title">自动获取与同步</h1>
        <div className="subpage-topbar__right">
          {segment === "local" && !isWeb && (
            <button
              type="button"
              className="subpage-topbar__action"
              disabled={runningDue}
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
              disabled={busy}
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

      <div className="sync-segmented" role="tablist" aria-label="同步设置分段">
        <button
          type="button"
          role="tab"
          aria-selected={segment === "local"}
          className={`sync-segmented__item${segment === "local" ? " is-active" : ""}`}
          onClick={() => setSegment("local")}
        >
          本机获取
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={segment === "cloud"}
          className={`sync-segmented__item${segment === "cloud" ? " is-active" : ""}`}
          onClick={() => setSegment("cloud")}
        >
          云端同步
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={segment === "logs"}
          className={`sync-segmented__item${segment === "logs" ? " is-active" : ""}`}
          onClick={() => setSegment("logs")}
        >
          最近记录
        </button>
      </div>

      {segment === "local" && (
        <section className="sync-panel" aria-label="本机自动获取策略">
          <div className="sync-note">
            本机自动获取与会话检查仅与本校教务或学习通直连，<strong>零 Appwrite 云端请求、不消耗云同步额度</strong>。
            系统休眠或离线期间错过的任务会在恢复运行后自动补取；选择「不自动刷新」或「仅手动检查」后，只会在你手动刷新或补取时执行。
          </div>

          {isWeb ? (
            <EmptyStateCard
              icon={<ShieldCheck size={18} strokeWidth={1.9} />}
              title="网页端不接管校园系统登录"
              description="为了保护校园账号与会话安全，网页版仅查看云端已授权同步的只读副本；教务与学习通自动获取请在桌面端或 Android 客户端配置。"
            />
          ) : supportedPolicies.length === 0 ? (
            <EmptyStateCard
              icon={<RefreshCw size={18} strokeWidth={1.9} />}
              title="当前学校未开启可自动获取的校园模块"
              description="题库练习、倒计时与云端同步仍可独立使用。"
            />
          ) : (
            <div className="sync-card">
              <div className="sync-card__header">
                <div>
                  <h2 className="sync-card__title">校园数据获取与检查频率</h2>
                  <p className="sync-card__desc">
                    已按当前学校能力清单（{SCHOOL_MANIFEST.schoolName}）自动匹配模块
                  </p>
                </div>
              </div>
              <div className="sync-list">
                {supportedPolicies.map((policy) => {
                  const badge = statusBadgeLabel(policy.lastStatus);
                  const options =
                    policy.moduleId === "account_session_check"
                      ? SESSION_CHECK_FREQ_OPTIONS
                      : policy.providerId === "chaoxing"
                        ? CHAOXING_FREQ_OPTIONS
                        : PORTAL_FREQ_OPTIONS;
                  return (
                    <div key={policy.moduleId} className="sync-row">
                      <div className="sync-row__main">
                        <div className="sync-row__title-line">
                          <span className="sync-row__title">{policy.label}</span>
                          <span
                            className={`sync-badge${badge.critical ? " sync-badge--critical" : ""}`}
                          >
                            {badge.text}
                          </span>
                        </div>
                        {policy.moduleId === "account_session_check" && (
                          <span className="sync-row__meta">
                            检查教务、电费/座位与学习通会话是否失效，异常会同步到首页提醒
                          </span>
                        )}
                        <span className="sync-row__meta tabular">
                          上次运行：{formatShortTime(policy.lastRunAt)}
                          {policy.lastMessage ? ` · ${policy.lastMessage}` : ""}
                        </span>
                      </div>
                      <div className="sync-row__controls">
                        <div className="sync-row__select">
                          <SelectField
                            value={policySelectValue(policy)}
                            options={options}
                            size="sm"
                            ariaLabel={`${policy.label}获取频率`}
                            disabled={busy}
                            onChange={(val) => void handleChangePolicy(policy, val)}
                          />
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          )}
        </section>
      )}

      {segment === "cloud" && (
        <section className="sync-panel" aria-label="云端同步范围与隐私边界">
          <div className="sync-quick-links">
            <button
              type="button"
              className="sync-quick-link"
              onClick={() => onOpenSubPage("cloud-account")}
            >
              <div>
                <div className="sync-quick-link__title">云账号与额度</div>
                <div className="sync-quick-link__desc tabular">
                  本地版本 v{snapshot?.cloudVersion ?? 0} · 待传{" "}
                  {snapshot?.pendingOutboxCount ?? 0}
                </div>
              </div>
              <ChevronRight size={16} strokeWidth={2} aria-hidden="true" />
            </button>
            <button
              type="button"
              className="sync-quick-link"
              onClick={() => onOpenSubPage("backup-restore")}
            >
              <div>
                <div className="sync-quick-link__title">云端备份与恢复</div>
                <div className="sync-quick-link__desc">
                  管理历史恢复点与校园数据清理
                </div>
              </div>
              <ChevronRight size={16} strokeWidth={2} aria-hidden="true" />
            </button>
          </div>

          <div className="sync-card">
            <div className="sync-card__header">
              <div>
                <h2 className="sync-card__title">同步总开关与错峰计划</h2>
                <p className="sync-card__desc tabular">
                  {snapshot?.autoSyncWindowLabel ?? "每日 00:30（北京时间错峰窗口）"} ·
                  默认完整备份 1 次/天 + 学习进度 3 次/天
                </p>
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={prefs.cloudSyncEnabled}
                aria-label="开启云端同步"
                className="sync-switch"
                disabled={busy}
                onClick={() => void handleToggleCloudPref("cloudSyncEnabled")}
              >
                <span className="sync-switch__thumb" />
              </button>
            </div>

            <div className="sync-list">
              <div className="sync-row">
                <div className="sync-row__main">
                  <span className="sync-row__title">每日错峰自动完整备份</span>
                  <span className="sync-row__meta">
                    应用打开或回到前台时检查，北京时间错峰窗口内每天最多自动执行一次
                  </span>
                </div>
                <button
                  type="button"
                  role="switch"
                  aria-checked={prefs.autoNightlySync}
                  aria-label="每日错峰自动完整备份"
                  className="sync-switch"
                  disabled={busy || !prefs.cloudSyncEnabled}
                  onClick={() => void handleToggleCloudPref("autoNightlySync")}
                >
                  <span className="sync-switch__thumb" />
                </button>
              </div>

              <div className="sync-row">
                <div className="sync-row__main">
                  <span className="sync-row__title">自动同步学习进度</span>
                  <span className="sync-row__meta">
                    存在未同步事件时最多每 10 分钟尝试一次，仍受每日额度限制
                  </span>
                </div>
                <button
                  type="button"
                  role="switch"
                  aria-checked={prefs.autoProgressSync}
                  aria-label="自动同步学习进度"
                  className="sync-switch"
                  disabled={busy || !prefs.cloudSyncEnabled}
                  onClick={() => void handleToggleCloudPref("autoProgressSync")}
                >
                  <span className="sync-switch__thumb" />
                </button>
              </div>

              <div className="sync-row">
                <div className="sync-row__main">
                  <span className="sync-row__title">题库、错题、收藏、笔记与复习计划</span>
                  <span className="sync-row__meta">
                    开启云同步后默认启用；模拟考试进度与追加式答题事件跨设备合并
                  </span>
                </div>
                <button
                  type="button"
                  role="switch"
                  aria-checked={prefs.questionBank}
                  aria-label="同步个人题库与学习进度"
                  className="sync-switch"
                  disabled={busy || !prefs.cloudSyncEnabled}
                  onClick={() => void handleToggleCloudPref("questionBank")}
                >
                  <span className="sync-switch__thumb" />
                </button>
              </div>

              {caps.schedule && (
                <div className="sync-row">
                  <div className="sync-row__main">
                    <span className="sync-row__title">课表、学期设置与手动课程</span>
                    <span className="sync-row__meta">
                      默认关闭；同步洁净脱敏副本，不含学号与教务登录态
                    </span>
                  </div>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={prefs.schedule}
                    aria-label="同步课表"
                    className="sync-switch"
                    disabled={busy || !prefs.cloudSyncEnabled}
                    onClick={() => void handleToggleCloudPref("schedule")}
                  >
                    <span className="sync-switch__thumb" />
                  </button>
                </div>
              )}

              {caps.exams && (
                <div className="sync-row">
                  <div className="sync-row__main">
                    <span className="sync-row__title">考试安排</span>
                    <span className="sync-row__meta">默认关闭；仅同步课程、考场与时间副本</span>
                  </div>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={prefs.exams}
                    aria-label="同步考试安排"
                    className="sync-switch"
                    disabled={busy || !prefs.cloudSyncEnabled}
                    onClick={() => void handleToggleCloudPref("exams")}
                  >
                    <span className="sync-switch__thumb" />
                  </button>
                </div>
              )}

              {caps.tasks && (
                <div className="sync-row">
                  <div className="sync-row__main">
                    <span className="sync-row__title">学习通待办</span>
                    <span className="sync-row__meta">
                      默认关闭；自动剥离含登录参数的跳转链接 action_url
                    </span>
                  </div>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={prefs.tasks}
                    aria-label="同步学习通待办"
                    className="sync-switch"
                    disabled={busy || !prefs.cloudSyncEnabled}
                    onClick={() => void handleToggleCloudPref("tasks")}
                  >
                    <span className="sync-switch__thumb" />
                  </button>
                </div>
              )}

              {caps.electricity && (
                <div className="sync-row">
                  <div className="sync-row__main">
                    <span className="sync-row__title">电费余额摘要</span>
                    <span className="sync-row__meta">
                      默认关闭；仅同步余电与预计天数，永久排除房间号与充值流水
                    </span>
                  </div>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={prefs.electricitySummary}
                    aria-label="同步电费余额摘要"
                    className="sync-switch"
                    disabled={busy || !prefs.cloudSyncEnabled}
                    onClick={() => void handleToggleCloudPref("electricitySummary")}
                  >
                    <span className="sync-switch__thumb" />
                  </button>
                </div>
              )}

              {caps.librarySeat && (
                <div className="sync-row">
                  <div className="sync-row__main">
                    <span className="sync-row__title">图书馆座位状态摘要</span>
                    <span className="sync-row__meta">
                      默认关闭；仅同步状态摘要，永久排除预约凭证与操作接口参数
                    </span>
                  </div>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={prefs.librarySeatSummary}
                    aria-label="同步图书馆座位状态摘要"
                    className="sync-switch"
                    disabled={busy || !prefs.cloudSyncEnabled}
                    onClick={() => void handleToggleCloudPref("librarySeatSummary")}
                  >
                    <span className="sync-switch__thumb" />
                  </button>
                </div>
              )}

              <div className="sync-row">
                <div className="sync-row__main">
                  <span className="sync-row__title">应用偏好设置</span>
              <span className="sync-row__meta">默认关闭，主题仅保存在本机</span>
                </div>
                <button
                  type="button"
                  role="switch"
                  aria-checked={prefs.preferences}
                  aria-label="同步应用偏好"
                  className="sync-switch"
                  disabled={busy || !prefs.cloudSyncEnabled}
                  onClick={() => void handleToggleCloudPref("preferences")}
                >
                  <span className="sync-switch__thumb" />
                </button>
              </div>
            </div>
          </div>

          <div className="sync-note sync-note--locked">
            <strong>永久禁止上传（不可开启）：</strong>
            教务/学习通登录状态、校园账号、密码、Cookie、Token、WebView 会话、验证码、原始接口响应、诊断日志及整库 SQLite 文件永远仅留存在当前设备。
          </div>

          {(snapshot?.openConflictCount ?? 0) > 0 && (
            <button
              type="button"
              className="btn-secondary"
              onClick={() => onOpenSubPage("sync-conflicts")}
            >
              <Cloud size={15} strokeWidth={2} aria-hidden="true" />
              <span>查看并解决 {snapshot?.openConflictCount} 项同步冲突</span>
            </button>
          )}
        </section>
      )}

      {segment === "logs" && (
        <section className="sync-panel" aria-label="最近同步与获取记录">
          {(snapshot?.logs.length ?? 0) === 0 ? (
            <EmptyStateCard
              icon={<History size={18} strokeWidth={1.9} />}
              title="暂无同步记录"
              description="执行本机自动获取、云端同步或恢复操作后，最近 200 条状态摘要会记录在此处。"
            />
          ) : (
            <div className="sync-card">
              <div className="sync-list">
                {snapshot?.logs.map((log) => {
                  const badge = statusBadgeLabel(log.status);
                  return (
                    <div key={log.id} className="sync-log-row">
                      <div className="sync-row__main">
                        <div className="sync-row__title-line">
                          <span className="sync-row__title">{log.moduleId}</span>
                          <span
                            className={`sync-badge${badge.critical ? " sync-badge--critical" : ""}`}
                          >
                            {badge.text}
                          </span>
                        </div>
                        <span className="sync-row__meta">{log.detail}</span>
                      </div>
                      <span className="sync-log-row__time tabular">
                        {formatShortTime(log.createdAt)}
                      </span>
                    </div>
                  );
                })}
              </div>
            </div>
          )}
        </section>
      )}
    </div>
  );
}
