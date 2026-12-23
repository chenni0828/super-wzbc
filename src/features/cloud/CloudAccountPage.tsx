import { useCallback, useEffect, useState } from "react";
import {
  ChevronLeft,
  ChevronRight,
  Cloud,
  Copy,
  KeyRound,
  LogOut,
  RefreshCw,
  Server,
  ShieldAlert,
  Trash2,
  Upload,
} from "lucide-react";
import type { AccountSubPageId } from "../../app/navigation";
import { SCHOOL_MANIFEST } from "../../platform/schoolConfig";
import { FloatingNotice, type FloatingNoticeTone } from "../../shared/FloatingNotice";
import { ModalSheet } from "../../shared/ModalSheet";
import {
  claimLocalDataToCloud,
  deleteCloudAccount,
  getCloudStatus,
  loginCloudAccount,
  logoutCloudAccount,
  recoverCloudPassword,
  registerCloudAccount,
  saveCloudRuntimeConfig,
  syncCloudNow,
  type CloudRuntimeConfig,
  type CloudStatusOverview,
  type SensitiveScanFinding,
} from "./api";
import "./cloud.css";

interface CloudAccountPageProps {
  onBack: () => void;
  onOpenSubPage: (page: AccountSubPageId) => void;
  onDataChanged?: () => void;
}

type AuthTabId = "login" | "register" | "recover";

export function CloudAccountPage({
  onBack,
  onOpenSubPage,
  onDataChanged,
}: CloudAccountPageProps) {
  const [status, setStatus] = useState<CloudStatusOverview | null>(null);
  const [authTab, setAuthTab] = useState<AuthTabId>("login");
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ message: string; tone: FloatingNoticeTone } | null>(
    null
  );

  // 表单字段
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [inviteCode, setInviteCode] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [recoveryCode, setRecoveryCode] = useState("");
  const [newPassword, setNewPassword] = useState("");

  // 弹窗态
  const [configModalOpen, setConfigModalOpen] = useState(false);
  const [cfgDraft, setCfgDraft] = useState<CloudRuntimeConfig>({
    appwriteEndpoint: SCHOOL_MANIFEST.cloud.appwriteEndpoint || "https://sgp.cloud.appwrite.io/v1",
    appwriteProjectId: SCHOOL_MANIFEST.cloud.appwriteProjectId || "",
    coreApiUrl: SCHOOL_MANIFEST.cloud.coreApiUrl || "",
    mcpUrl: SCHOOL_MANIFEST.cloud.mcpUrl || "",
    webAppUrl: SCHOOL_MANIFEST.cloud.webAppUrl || "",
  });
  const [issuedRecoveryCode, setIssuedRecoveryCode] = useState<string | null>(null);
  const [sensitiveFindings, setSensitiveFindings] = useState<SensitiveScanFinding[] | null>(
    null
  );
  const [deleteConfirmOpen, setDeleteConfirmOpen] = useState(false);
  const [deleteConfirmText, setDeleteConfirmText] = useState("");

  const loadStatus = useCallback(async (refreshRemote = true) => {
    const res = await getCloudStatus(refreshRemote);
    if (res.ok && res.data) {
      setStatus(res.data);
      setCfgDraft(res.data.runtimeConfig);
    } else if (!res.ok) {
      setNotice({ message: res.message, tone: "error" });
    }
  }, []);

  useEffect(() => {
    void loadStatus(true);
  }, [loadStatus]);

  const handleSaveConfig = async () => {
    setBusy(true);
    try {
      const res = await saveCloudRuntimeConfig(cfgDraft);
      if (res.ok && res.data) {
        setStatus(res.data);
        setConfigModalOpen(false);
        setNotice({ message: "云服务节点配置已保存", tone: "info" });
      } else {
        setNotice({ message: res.message, tone: "error" });
      }
    } finally {
      setBusy(false);
    }
  };

  const handleRegister = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    try {
      const res = await registerCloudAccount({
        inviteCode: inviteCode.trim(),
        email: email.trim(),
        password,
        displayName: displayName.trim() || undefined,
      });
      if (res.ok && res.data) {
        setIssuedRecoveryCode(res.data.recoveryCode);
        setAuthTab("login");
        setNotice({ message: "注册成功，请务必先复制保存一次性恢复码", tone: "info" });
      } else {
        setNotice({ message: res.message, tone: "error" });
      }
    } finally {
      setBusy(false);
    }
  };

  const handleLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    try {
      const res = await loginCloudAccount({ email: email.trim(), password });
      if (res.ok && res.data) {
        setStatus(res.data);
        setPassword("");
        onDataChanged?.();
        setNotice({ message: res.message, tone: "info" });
      } else {
        setNotice({ message: res.message, tone: "error" });
      }
    } finally {
      setBusy(false);
    }
  };

  const handleRecover = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    try {
      const res = await recoverCloudPassword({
        email: email.trim(),
        recoveryCode: recoveryCode.trim(),
        newPassword,
      });
      if (res.ok) {
        if (res.data?.nextRecoveryCode) {
          setIssuedRecoveryCode(res.data.nextRecoveryCode);
        }
        setRecoveryCode("");
        setNewPassword("");
        setAuthTab("login");
        setNotice({ message: res.message, tone: "info" });
      } else {
        setNotice({ message: res.message, tone: "error" });
      }
    } finally {
      setBusy(false);
    }
  };

  const handleLogout = async () => {
    setBusy(true);
    try {
      const res = await logoutCloudAccount();
      if (res.ok && res.data) {
        setStatus(res.data);
        onDataChanged?.();
        setNotice({ message: res.message, tone: "info" });
      } else {
        setNotice({ message: res.message, tone: "error" });
      }
    } finally {
      setBusy(false);
    }
  };

  const handleClaimLocal = async () => {
    setBusy(true);
    try {
      const res = await claimLocalDataToCloud();
      if (res.ok && res.data) {
        setStatus(res.data);
        onDataChanged?.();
        setNotice({ message: res.message, tone: "info" });
      } else {
        setNotice({ message: res.message, tone: "error" });
      }
    } finally {
      setBusy(false);
    }
  };

  const handleSync = async (
    lane: "full_backup" | "progress_events",
    ignoreSensitiveWarnings = false
  ) => {
    setBusy(true);
    try {
      const res = await syncCloudNow({ lane, ignoreSensitiveWarnings });
      if (res.ok && res.data) {
        setSensitiveFindings(null);
        setNotice({ message: res.message, tone: "info" });
        await loadStatus(true);
      } else if (
        !res.ok &&
        res.data?.sensitiveWarnings &&
        res.data.sensitiveWarnings.length > 0
      ) {
        setSensitiveFindings(res.data.sensitiveWarnings);
      } else {
        setNotice({ message: res.message, tone: "error" });
        await loadStatus(true);
      }
    } finally {
      setBusy(false);
    }
  };

  const handleDeleteAccount = async () => {
    if (deleteConfirmText.trim() !== "注销") return;
    setBusy(true);
    try {
      const res = await deleteCloudAccount();
      if (res.ok && res.data) {
        setStatus(res.data);
        setDeleteConfirmOpen(false);
        setDeleteConfirmText("");
        onDataChanged?.();
        setNotice({ message: res.message, tone: "info" });
      } else {
        setNotice({ message: res.message, tone: "error" });
      }
    } finally {
      setBusy(false);
    }
  };

  const copyText = async (text: string, label: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setNotice({ message: `已复制${label}`, tone: "info" });
    } catch {
      setNotice({ message: `请手动选中并复制${label}`, tone: "info" });
    }
  };

  const session = status?.session ?? null;
  const quota = status?.quota ?? null;

  const fullPct =
    quota && quota.fullLimit
      ? Math.min(100, Math.round((quota.fullUsed / quota.fullLimit) * 100))
      : 0;
  const progressPct =
    quota && quota.progressLimit
      ? Math.min(100, Math.round((quota.progressUsed / quota.progressLimit) * 100))
      : 0;

  return (
    <div className="cloud-page">
      <header className="subpage-topbar">
        <button type="button" className="subpage-topbar__back" onClick={onBack}>
          <ChevronLeft size={18} strokeWidth={2} aria-hidden="true" />
          <span>个人中心</span>
        </button>
        <h1 className="subpage-topbar__title">云账号与同步</h1>
        <div className="subpage-topbar__right">
          <button
            type="button"
            className="subpage-topbar__action"
            onClick={() => setConfigModalOpen(true)}
          >
            <Server size={14} strokeWidth={2} aria-hidden="true" />
            <span>节点</span>
          </button>
        </div>
      </header>

      <FloatingNotice
        message={notice?.message ?? null}
        tone={notice?.tone ?? "info"}
        onClose={() => setNotice(null)}
      />

      {!status?.configured && (
        <div className="cloud-warning-strip">
          <strong>尚未配置云端 Core API 地址：</strong>
          当前已绑定 Appwrite 项目{" "}
          <code>{status?.runtimeConfig.appwriteProjectId || "未设置"}</code>，请点击右上角「节点」填入部署后的
          Core API / MCP 函数地址后启用同步。本机访客功能不受影响。
        </div>
      )}

      {!session ? (
        <section className="cloud-card" aria-label="云账号认证">
          <div className="cloud-segmented" role="tablist" aria-label="账号操作方式">
            <button
              type="button"
              role="tab"
              aria-selected={authTab === "login"}
              className={`cloud-segmented__item${authTab === "login" ? " is-active" : ""}`}
              onClick={() => setAuthTab("login")}
            >
              登录
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={authTab === "register"}
              className={`cloud-segmented__item${authTab === "register" ? " is-active" : ""}`}
              onClick={() => setAuthTab("register")}
            >
              邀请码注册
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={authTab === "recover"}
              className={`cloud-segmented__item${authTab === "recover" ? " is-active" : ""}`}
              onClick={() => setAuthTab("recover")}
            >
              恢复码重置
            </button>
          </div>

          {authTab === "login" && (
            <form className="cloud-form" onSubmit={(e) => void handleLogin(e)}>
              <div className="cloud-field">
                <label className="cloud-field__label" htmlFor="cloud-login-email">
                  云账号邮箱
                </label>
                <input
                  id="cloud-login-email"
                  type="email"
                  required
                  className="cloud-input"
                  placeholder="student@example.com"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                />
              </div>
              <div className="cloud-field">
                <label className="cloud-field__label" htmlFor="cloud-login-password">
                  密码
                </label>
                <input
                  id="cloud-login-password"
                  type="password"
                  required
                  minLength={8}
                  className="cloud-input"
                  placeholder="至少 8 位密码"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                />
              </div>
              <p className="cloud-card__subtitle">
                云账号与校园教务/学习通账号完全独立。退出或切换云账号不会影响本机校园会话。
              </p>
              <button type="submit" className="btn-primary" disabled={busy}>
                <Cloud size={15} strokeWidth={2} aria-hidden="true" />
                <span>{busy ? "登录中…" : "登录云账号"}</span>
              </button>
            </form>
          )}

          {authTab === "register" && (
            <form className="cloud-form" onSubmit={(e) => void handleRegister(e)}>
              <div className="cloud-field">
                <label className="cloud-field__label" htmlFor="cloud-reg-invite">
                  试点邀请码（与学校 {SCHOOL_MANIFEST.schoolId} 绑定）
                </label>
                <input
                  id="cloud-reg-invite"
                  type="text"
                  required
                  className="cloud-input"
                  placeholder="例如 WZBC-XXXX-XXXX"
                  value={inviteCode}
                  onChange={(e) => setInviteCode(e.target.value)}
                />
              </div>
              <div className="cloud-field">
                <label className="cloud-field__label" htmlFor="cloud-reg-email">
                  邮箱
                </label>
                <input
                  id="cloud-reg-email"
                  type="email"
                  required
                  className="cloud-input"
                  placeholder="用于登录与找回识别（无需发信验证）"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                />
              </div>
              <div className="cloud-field">
                <label className="cloud-field__label" htmlFor="cloud-reg-name">
                  昵称（可选）
                </label>
                <input
                  id="cloud-reg-name"
                  type="text"
                  maxLength={40}
                  className="cloud-input"
                  placeholder="展示昵称"
                  value={displayName}
                  onChange={(e) => setDisplayName(e.target.value)}
                />
              </div>
              <div className="cloud-field">
                <label className="cloud-field__label" htmlFor="cloud-reg-password">
                  密码（至少 8 位）
                </label>
                <input
                  id="cloud-reg-password"
                  type="password"
                  required
                  minLength={8}
                  className="cloud-input"
                  placeholder="请勿使用校园统一认证密码"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                />
              </div>
              <button type="submit" className="btn-primary" disabled={busy}>
                <KeyRound size={15} strokeWidth={2} aria-hidden="true" />
                <span>{busy ? "校验邀请码并注册…" : "使用邀请码注册"}</span>
              </button>
            </form>
          )}

          {authTab === "recover" && (
            <form className="cloud-form" onSubmit={(e) => void handleRecover(e)}>
              <div className="cloud-field">
                <label className="cloud-field__label" htmlFor="cloud-rec-email">
                  账号邮箱
                </label>
                <input
                  id="cloud-rec-email"
                  type="email"
                  required
                  className="cloud-input"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                />
              </div>
              <div className="cloud-field">
                <label className="cloud-field__label" htmlFor="cloud-rec-code">
                  注册时保存的一次性恢复码
                </label>
                <input
                  id="cloud-rec-code"
                  type="text"
                  required
                  className="cloud-input"
                  placeholder="REC-XXXX-XXXX-XXXX"
                  value={recoveryCode}
                  onChange={(e) => setRecoveryCode(e.target.value)}
                />
              </div>
              <div className="cloud-field">
                <label className="cloud-field__label" htmlFor="cloud-rec-pass">
                  新密码（至少 8 位）
                </label>
                <input
                  id="cloud-rec-pass"
                  type="password"
                  required
                  minLength={8}
                  className="cloud-input"
                  value={newPassword}
                  onChange={(e) => setNewPassword(e.target.value)}
                />
              </div>
              <button type="submit" className="btn-primary" disabled={busy}>
                <span>{busy ? "重置中…" : "通过恢复码重置密码"}</span>
              </button>
            </form>
          )}
        </section>
      ) : (
        <>
          <section className="cloud-card" aria-label="当前云账号信息">
            <div className="cloud-card__head">
              <div>
                <h2 className="cloud-card__title">
                  {session.displayName || session.email}
                </h2>
                <p className="cloud-card__subtitle tabular">
                  {session.email} · 学校 {session.schoolId} ·{" "}
                  {session.role === "admin" ? "管理员" : "试点用户"} · 本地 v
                  {status?.localCloudVersion ?? 0} / 云端 v
                  {status?.remoteCloudVersion ?? "—"}
                </p>
              </div>
              <button
                type="button"
                className="btn-ghost"
                disabled={busy}
                onClick={() => void loadStatus(true)}
              >
                <RefreshCw size={14} strokeWidth={2} aria-hidden="true" />
                <span>刷新</span>
              </button>
            </div>

            {status?.hasUnclaimedLocalData && (
              <div className="cloud-warning-strip">
                <strong>检测到本机访客空间有未归属数据：</strong>
                您可以将此前在访客模式导入的题库、倒计时与课表安全认领到当前云账号空间。
                <div className="cloud-actions" style={{ marginTop: 10 }}>
                  <button
                    type="button"
                    className="btn-secondary"
                    disabled={busy}
                    onClick={() => void handleClaimLocal()}
                  >
                    确认认领本机数据
                  </button>
                </div>
              </div>
            )}

            {quota && (
              <div className="cloud-quota-grid" aria-label="今日个人云同步额度">
                <div className="cloud-quota-item">
                  <div className="cloud-quota-item__row">
                    <span className="cloud-quota-item__label">综合同步 / 备份</span>
                    <span className="cloud-quota-item__value tabular">
                      {quota.fullUsed} / {quota.fullLimit ?? "不限"}
                    </span>
                  </div>
                  <div className="cloud-meter">
                    <div
                      className={`cloud-meter__fill${fullPct >= 100 ? " cloud-meter__fill--critical" : ""}`}
                      style={{ width: `${fullPct}%` }}
                    />
                  </div>
                </div>
                <div className="cloud-quota-item">
                  <div className="cloud-quota-item__row">
                    <span className="cloud-quota-item__label">学习进度小批量</span>
                    <span className="cloud-quota-item__value tabular">
                      {quota.progressUsed} / {quota.progressLimit ?? "不限"}
                    </span>
                  </div>
                  <div className="cloud-meter">
                    <div
                      className={`cloud-meter__fill${progressPct >= 100 ? " cloud-meter__fill--critical" : ""}`}
                      style={{ width: `${progressPct}%` }}
                    />
                  </div>
                </div>
              </div>
            )}

            {quota?.writePaused && (
              <div className="cloud-warning-strip">
                <strong>紧急停写保护已激活：</strong>
                云端当前暂停新增上传，所有学习记录安全保留在本地队列中，本地刷题不受影响。
              </div>
            )}

            <div className="cloud-actions">
              <button
                type="button"
                className="btn-primary"
                disabled={busy}
                onClick={() => void handleSync("full_backup", false)}
              >
                <Upload size={15} strokeWidth={2} aria-hidden="true" />
                <span>{busy ? "同步中…" : "立即综合同步"}</span>
              </button>
              <button
                type="button"
                className="btn-secondary"
                disabled={busy}
                onClick={() => void handleSync("progress_events", true)}
              >
                <span>仅上传学习进度</span>
              </button>
            </div>
          </section>

          <section className="cloud-card cloud-card--flush" aria-label="云服务管理入口">
            <button
              type="button"
              className="cloud-list-row"
              onClick={() => onOpenSubPage("backup-restore")}
            >
              <div className="cloud-list-row__body">
                <span className="cloud-list-row__title">云端备份与历史恢复点</span>
                <span className="cloud-list-row__meta tabular">
                  已保留 {status?.backups.length ?? 0} 个可校验恢复点
                </span>
              </div>
              <ChevronRight size={16} strokeWidth={2} aria-hidden="true" />
            </button>
            <button
              type="button"
              className="cloud-list-row"
              onClick={() => onOpenSubPage("sync-conflicts")}
            >
              <div className="cloud-list-row__body">
                <span className="cloud-list-row__title">三端同步冲突处理</span>
                <span className="cloud-list-row__meta tabular">
                  待处理冲突 {status?.openConflictCount ?? 0} 项
                </span>
              </div>
              <ChevronRight size={16} strokeWidth={2} aria-hidden="true" />
            </button>
            <button
              type="button"
              className="cloud-list-row"
              onClick={() => onOpenSubPage("mcp-access")}
            >
              <div className="cloud-list-row__body">
                <span className="cloud-list-row__title">AI 助手 MCP 只读授权</span>
                <span className="cloud-list-row__meta">
                  精细控制工具权限与一键立即撤销全部令牌
                </span>
              </div>
              <ChevronRight size={16} strokeWidth={2} aria-hidden="true" />
            </button>
            <button
              type="button"
              className="cloud-list-row"
              onClick={() => onOpenSubPage("sync-settings")}
            >
              <div className="cloud-list-row__body">
                <span className="cloud-list-row__title">同步范围与自动获取频率</span>
                <span className="cloud-list-row__meta">独立勾选可选校园数据项</span>
              </div>
              <ChevronRight size={16} strokeWidth={2} aria-hidden="true" />
            </button>
          </section>

          <div className="cloud-actions">
            <button
              type="button"
              className="btn-secondary"
              disabled={busy}
              onClick={() => void handleLogout()}
            >
              <LogOut size={15} strokeWidth={2} aria-hidden="true" />
              <span>退出云账号</span>
            </button>
            <button
              type="button"
              className="cloud-btn-critical"
              disabled={busy}
              onClick={() => setDeleteConfirmOpen(true)}
            >
              <Trash2 size={15} strokeWidth={2} aria-hidden="true" />
              <span>注销云账号</span>
            </button>
          </div>
        </>
      )}

      {/* 节点配置弹窗 */}
      <ModalSheet
        open={configModalOpen}
        onClose={() => setConfigModalOpen(false)}
        variant="dialog"
        ariaLabel="配置云服务节点"
      >
        <div className="cloud-modal-inner">
          <h2 className="cloud-modal-title">云服务节点配置</h2>
          <p className="cloud-modal-desc">
            外校 Fork 或自部署 Appwrite Cloud 时，可在此覆写节点与函数地址（留空则使用学校清单默认值）。
          </p>
          <div className="cloud-form">
            <div className="cloud-field">
              <label className="cloud-field__label" htmlFor="cfg-endpoint">
                Appwrite Endpoint
              </label>
              <input
                id="cfg-endpoint"
                type="url"
                className="cloud-input"
                value={cfgDraft.appwriteEndpoint}
                onChange={(e) =>
                  setCfgDraft((p) => ({ ...p, appwriteEndpoint: e.target.value }))
                }
              />
            </div>
            <div className="cloud-field">
              <label className="cloud-field__label" htmlFor="cfg-project">
                Appwrite Project ID
              </label>
              <input
                id="cfg-project"
                type="text"
                className="cloud-input"
                value={cfgDraft.appwriteProjectId}
                onChange={(e) =>
                  setCfgDraft((p) => ({ ...p, appwriteProjectId: e.target.value }))
                }
              />
            </div>
            <div className="cloud-field">
              <label className="cloud-field__label" htmlFor="cfg-core">
                Core API Function URL（Function 1）
              </label>
              <input
                id="cfg-core"
                type="url"
                className="cloud-input"
                placeholder="https://xxxx.appwrite.global"
                value={cfgDraft.coreApiUrl}
                onChange={(e) => setCfgDraft((p) => ({ ...p, coreApiUrl: e.target.value }))}
              />
            </div>
            <div className="cloud-field">
              <label className="cloud-field__label" htmlFor="cfg-mcp">
                MCP Server Function URL（Function 2）
              </label>
              <input
                id="cfg-mcp"
                type="url"
                className="cloud-input"
                placeholder="https://xxxx.appwrite.global"
                value={cfgDraft.mcpUrl}
                onChange={(e) => setCfgDraft((p) => ({ ...p, mcpUrl: e.target.value }))}
              />
            </div>
          </div>
          <div className="cloud-actions">
            <button
              type="button"
              className="btn-primary"
              disabled={busy}
              onClick={() => void handleSaveConfig()}
            >
              保存配置
            </button>
            <button
              type="button"
              className="btn-secondary"
              onClick={() => setConfigModalOpen(false)}
            >
              取消
            </button>
          </div>
        </div>
      </ModalSheet>

      {/* 一次性恢复码展示弹窗 */}
      <ModalSheet
        open={issuedRecoveryCode !== null}
        onClose={() => setIssuedRecoveryCode(null)}
        variant="dialog"
        ariaLabel="一次性恢复码"
      >
        <div className="cloud-modal-inner">
          <h2 className="cloud-modal-title">请妥善保存一次性恢复码</h2>
          <p className="cloud-modal-desc">
            当前试点阶段不启用邮件发信服务。此恢复码仅展示一次，服务端仅存哈希，忘记密码时需凭它重置。
          </p>
          <div className="cloud-recovery-code">{issuedRecoveryCode}</div>
          <div className="cloud-actions">
            <button
              type="button"
              className="btn-primary"
              onClick={() => {
                if (issuedRecoveryCode) void copyText(issuedRecoveryCode, "恢复码");
              }}
            >
              <Copy size={14} strokeWidth={2} aria-hidden="true" />
              <span>复制恢复码</span>
            </button>
            <button
              type="button"
              className="btn-secondary"
              onClick={() => setIssuedRecoveryCode(null)}
            >
              我已保存
            </button>
          </div>
        </div>
      </ModalSheet>

      {/* 上传前自由文本敏感信息提示弹窗 */}
      <ModalSheet
        open={sensitiveFindings !== null}
        onClose={() => setSensitiveFindings(null)}
        variant="dialog"
        ariaLabel="上传前敏感文本提醒"
      >
        <div className="cloud-modal-inner">
          <h2 className="cloud-modal-title">检测到疑似敏感自由文本</h2>
          <p className="cloud-modal-desc">
            您的题目、解析或笔记中疑似包含手机号、身份证号或密码备注。系统已排除所有校园凭证，但请确认是否仍需上传以下文本：
          </p>
          <div className="cloud-finding-list">
            {sensitiveFindings?.map((f, idx) => (
              <div key={`${f.entityId}-${idx}`} className="cloud-finding-item">
                <strong>{f.reason}</strong>（{f.entityType} · {f.field}）
                <div className="cloud-list-row__meta">{f.preview}</div>
              </div>
            ))}
          </div>
          <div className="cloud-actions">
            <button
              type="button"
              className="btn-primary"
              disabled={busy}
              onClick={() => void handleSync("full_backup", true)}
            >
              <ShieldAlert size={14} strokeWidth={2} aria-hidden="true" />
              <span>我已知晓，继续上传</span>
            </button>
            <button
              type="button"
              className="btn-secondary"
              onClick={() => setSensitiveFindings(null)}
            >
              取消并返回修改
            </button>
          </div>
        </div>
      </ModalSheet>

      {/* 注销账号二次确认 */}
      <ModalSheet
        open={deleteConfirmOpen}
        onClose={() => setDeleteConfirmOpen(false)}
        variant="dialog"
        ariaLabel="注销云账号确认"
      >
        <div className="cloud-modal-inner">
          <h2 className="cloud-modal-title">确认注销云账号？</h2>
          <p className="cloud-modal-desc">
            注销将立即撤销所有设备会话与 AI MCP 授权，并永久删除云端私人备份文件。本机已有数据与校园登录不受影响。请输入「注销」确认：
          </p>
          <input
            type="text"
            className="cloud-input"
            placeholder="请输入：注销"
            value={deleteConfirmText}
            onChange={(e) => setDeleteConfirmText(e.target.value)}
          />
          <div className="cloud-actions">
            <button
              type="button"
              className="cloud-btn-critical"
              disabled={busy || deleteConfirmText.trim() !== "注销"}
              onClick={() => void handleDeleteAccount()}
            >
              永久注销云账号
            </button>
            <button
              type="button"
              className="btn-secondary"
              onClick={() => setDeleteConfirmOpen(false)}
            >
              取消
            </button>
          </div>
        </div>
      </ModalSheet>
    </div>
  );
}
