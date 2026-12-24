import { ContinueLogin, SecondFactor, useBrowserLogin } from "./SecondFactor";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  ChevronLeft,
  ChevronRight,
  Cloud,
  Eye,
  EyeOff,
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
import { useViewportMode } from "../../platform/viewport";
import { EmptyStateCard } from "../../shared/EmptyStateCard";
import { FloatingNotice, type FloatingNoticeTone } from "../../shared/FloatingNotice";
import { ModalSheet } from "../../shared/ModalSheet";
import {
  readMemorySnapshot,
  writeMemorySnapshot,
} from "../../shared/snapshotCache";
import {
  applyLoginReview,
  deleteCloudAccount,
  downloadOfficialBank,
  getCloudStatus,
  loginCloudAccount,
  logoutCloudAccount,
  prepareLoginReview,
  prepareLogout,
  registerCloudAccount,
  saveCloudRuntimeConfig,
  syncCloudNow,
  type CloudLogoutPreview,
  type CloudRuntimeConfig,
  type CloudStatusOverview,
  type LoginMergeDecision,
  type LoginReviewPreview,
  type OfficialBankView,
  type SensitiveScanFinding,
} from "./api";
import { LoginReviewDialog, LogoutDialog } from "./CloudDataReview";
import { commitBankImport, listQuestionBanks } from "../question-bank/api";
import { checkOfficialBank } from "../../../cloud/shared/officialBank";
import "./cloud.css";
import appIcon from "../../../src-tauri/icons/128x128.png";

type CloudAccountPageProps = {
  onOpenBank?: (bankId: string) => void;
  onDataChanged?: () => void;
} & (
  | { webEntry: true; onBack?: never; onOpenSubPage?: never }
  | { webEntry?: false; onBack: () => void; onOpenSubPage: (page: AccountSubPageId) => void }
);

type AuthTabId = "login" | "register";

const CLOUD_STATUS_SNAPSHOT_KEY = "cloud-account-status";

function CloudPasswordInput({
  id,
  value,
  onChange,
  placeholder,
  autoComplete,
}: {
  id: string;
  value: string;
  onChange: (value: string) => void;
  placeholder: string;
  autoComplete: string;
}) {
  const [visible, setVisible] = useState(false);
  return (
    <div className="cloud-password-control">
      <input
        id={id}
        type={visible ? "text" : "password"}
        required
        minLength={8}
        autoComplete={autoComplete}
        className="cloud-input cloud-password-control__input"
        placeholder={placeholder}
        value={value}
        onChange={(e) => onChange(e.target.value)}
      />
      <button
        type="button"
        className="cloud-password-control__toggle"
        aria-label={visible ? "隐藏密码" : "显示密码"}
        title={visible ? "隐藏密码" : "显示密码"}
        onClick={() => setVisible((prev) => !prev)}
      >
        {visible ? (
          <EyeOff size={16} strokeWidth={1.9} aria-hidden="true" />
        ) : (
          <Eye size={16} strokeWidth={1.9} aria-hidden="true" />
        )}
      </button>
    </div>
  );
}

export function CloudAccountPage({
  webEntry,
  onOpenBank,
  onBack,
  onOpenSubPage,
  onDataChanged,
}: CloudAccountPageProps) {
  const viewport = useViewportMode();
  const [status, setStatus] = useState<CloudStatusOverview | null>(() =>
    readMemorySnapshot<CloudStatusOverview>(CLOUD_STATUS_SNAPSHOT_KEY)
  );
  const [statusLoading, setStatusLoading] = useState(
    () => readMemorySnapshot<CloudStatusOverview>(CLOUD_STATUS_SNAPSHOT_KEY) === null
  );
  const [refreshing, setRefreshing] = useState(false);
  const [authTab, setAuthTab] = useState<AuthTabId>("login");
  const [busy, setBusy] = useState(false);
  const [catalogError, setCatalogError] = useState(false);
  const [notice, setNotice] = useState<{ message: string; tone: FloatingNoticeTone } | null>(
    null
  );
  const [reviewPreview, setReviewPreview] = useState<LoginReviewPreview | null>(null);
  const [reviewBusy, setReviewBusy] = useState(false);
  const [logoutPreview, setLogoutPreview] = useState<CloudLogoutPreview | null>(null);
  const [logoutBusy, setLogoutBusy] = useState(false);
  const [logoutSyncing, setLogoutSyncing] = useState(false);
  const reviewCheckedRef = useRef(false);

  // 表单字段
  const [email, setEmail] = useState("");
  const [loginPassword, setLoginPassword] = useState("");
  const [registerPassword, setRegisterPassword] = useState("");
  const [confirmRegisterPassword, setConfirmRegisterPassword] = useState("");
  const [inviteCode, setInviteCode] = useState("");
  const [displayName, setDisplayName] = useState("");

  // 弹窗态
  const [configModalOpen, setConfigModalOpen] = useState(false);
  const [forgotPasswordOpen, setForgotPasswordOpen] = useState(false);
  const [cfgDraft, setCfgDraft] = useState<CloudRuntimeConfig>({
    appwriteEndpoint: SCHOOL_MANIFEST.cloud.appwriteEndpoint || "https://sgp.cloud.appwrite.io/v1",
    appwriteProjectId: SCHOOL_MANIFEST.cloud.appwriteProjectId || "",
    coreApiUrl: SCHOOL_MANIFEST.cloud.coreApiUrl || "",
    mcpUrl: SCHOOL_MANIFEST.cloud.mcpUrl || "",
    webAppUrl: SCHOOL_MANIFEST.cloud.webAppUrl || "",
  });
  const login = useBrowserLogin(Boolean(webEntry && !statusLoading),
    status?.runtimeConfig.appwriteEndpoint ?? "", status?.runtimeConfig.appwriteProjectId ?? "");
  const [sensitiveFindings, setSensitiveFindings] = useState<SensitiveScanFinding[] | null>(
    null
  );
  const [deleteConfirmOpen, setDeleteConfirmOpen] = useState(false);
  const [deleteConfirmText, setDeleteConfirmText] = useState("");
  const statusRequestSeqRef = useRef(0);

  const applyStatus = useCallback((next: CloudStatusOverview) => {
    writeMemorySnapshot(CLOUD_STATUS_SNAPSHOT_KEY, next);
    setStatus(next);
  }, []);

  const loadStatus = useCallback(async (refreshRemote = true) => {
    const requestSeq = statusRequestSeqRef.current + 1;
    statusRequestSeqRef.current = requestSeq;
    setRefreshing(true);
    try {
      const res = await getCloudStatus(refreshRemote);
      if (requestSeq !== statusRequestSeqRef.current) return;
      setCatalogError(!res.ok);
      if (res.ok && res.data) {
        applyStatus(res.data);
        setCfgDraft(res.data.runtimeConfig);
      } else if (!res.ok) {
        setNotice({ message: res.message, tone: "error" });
      }
    } finally {
      if (requestSeq === statusRequestSeqRef.current) {
        setRefreshing(false);
        setStatusLoading(false);
      }
    }
  }, [applyStatus]);

  useEffect(() => {
    void loadStatus(true);
  }, [loadStatus]);

  const handleSaveConfig = async () => {
    setBusy(true);
    try {
      const res = await saveCloudRuntimeConfig(cfgDraft);
      if (res.ok && res.data) {
        applyStatus(res.data);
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
    if (registerPassword !== confirmRegisterPassword) {
      setNotice({ message: "两次输入的密码不一致", tone: "error" });
      return;
    }
    setBusy(true);
    try {
      const res = await registerCloudAccount({
        inviteCode: inviteCode.trim(),
        email: email.trim(),
        password: registerPassword,
        displayName: displayName.trim() || undefined,
      });
      if (res.ok && res.data) {
        setRegisterPassword("");
        setConfirmRegisterPassword("");
        setAuthTab("login");
        setNotice({ message: "注册成功，请登录云账号", tone: "info" });
      } else {
        setNotice({ message: res.message, tone: "error" });
      }
    } finally {
      setBusy(false);
    }
  };

  const cancelLogin = async () => {
    setBusy(true);
    try {
      await login.reset();
      setLoginPassword("");
      setNotice(null);
    } catch {
      setNotice({ message: "退出失败，请检查网络后重试。", tone: "error" });
    } finally {
      setBusy(false);
    }
  };

  const handleLogin = async (otp?: string, recovery?: boolean) => {
    setBusy(true);
    try {
      const res = await loginCloudAccount({
        email: login.existing || email.trim(), password: loginPassword,
        resume: Boolean(login.existing), otp, recovery,
      });
      if (res.code === "MFA_REQUIRED") {
        login.setChallenge(true);
        if (webEntry) setLoginPassword("");
        setNotice(otp ? { message: res.message, tone: "error" } : null);
        return;
      }
      if (res.ok && res.data) {
        applyStatus(res.data);
        login.setChallenge(false);
        setLoginPassword("");
        onDataChanged?.();
        setNotice({ message: res.message, tone: "info" });
        reviewCheckedRef.current = true;
        void openLoginReview();
      } else {
        setNotice({ message: res.message, tone: "error" });
      }
    } finally {
      setBusy(false);
    }
  };

  const openLoginReview = async () => {
    setReviewBusy(true);
    try {
      const res = await prepareLoginReview();
      if (res.ok && res.data && res.data.items.length > 0) {
        setReviewPreview(res.data);
      } else if (!res.ok && res.code !== "NOT_IMPLEMENTED") {
        setNotice({ message: res.message, tone: "error" });
      }
    } finally {
      setReviewBusy(false);
    }
  };

  useEffect(() => {
    if (webEntry || statusLoading || !status?.session || reviewCheckedRef.current) return;
    reviewCheckedRef.current = true;
    void openLoginReview();
  }, [webEntry, statusLoading, status?.session]);

  const handleApplyReview = async (decisions: LoginMergeDecision[]) => {
    if (!reviewPreview) return;
    setReviewBusy(true);
    try {
      const res = await applyLoginReview({
        token: reviewPreview.token,
        decisions,
      });
      if (res.ok && res.data) {
        applyStatus(res.data);
        setReviewPreview(null);
        onDataChanged?.();
        setNotice({ message: res.message, tone: "info" });
      } else {
        setNotice({ message: res.message, tone: "error" });
      }
    } finally {
      setReviewBusy(false);
    }
  };

  const openLogout = async () => {
    setLogoutBusy(true);
    try {
      const res = await prepareLogout();
      if (res.ok && res.data) {
        setLogoutPreview(res.data);
      } else {
        setNotice({ message: res.message, tone: "error" });
      }
    } finally {
      setLogoutBusy(false);
    }
  };

  const chooseLogout = async (choice: "keep_local" | "follow_account") => {
    setLogoutBusy(true);
    try {
      const res = await logoutCloudAccount({ choice });
      if (res.ok && res.data) {
        applyStatus(res.data);
        setLogoutPreview(null);
        setReviewPreview(null);
        onDataChanged?.();
        setNotice({ message: res.message, tone: "info" });
      } else {
        setNotice({ message: res.message, tone: "error" });
      }
    } finally {
      setLogoutBusy(false);
    }
  };

  const syncThenLogout = async () => {
    setLogoutSyncing(true);
    try {
      const syncRes = await syncCloudNow({ lane: "full_backup" });
      if (!syncRes.ok) {
        setNotice({ message: syncRes.message, tone: "error" });
        return;
      }
      await chooseLogout("follow_account");
    } finally {
      setLogoutSyncing(false);
    }
  };

  const handleImportOfficialBank = async (bank: OfficialBankView) => {
    if (!bank.fileId) {
      setNotice({ message: "官方题库尚未绑定可下载文件", tone: "error" });
      return;
    }
    setBusy(true);
    try {
      const banks = await listQuestionBanks();
      if (!banks.ok || !banks.data) {
        setNotice({ message: banks.message, tone: "error" });
        return;
      }
      const origin = [SCHOOL_MANIFEST.schoolId, bank.itemId].join("/");
      const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(origin));
      const prefix = "official_" + Array.from(new Uint8Array(hash).slice(0, 12), b => b.toString(16).padStart(2, "0")).join("") + "_";
      const existing = banks.data.find(b => b.id.startsWith(prefix));
      const target = existing?.id ?? prefix + crypto.randomUUID();
      const storageKey = "bank-version:" + target;
      if (existing && bank.contentSha256 && localStorage.getItem(storageKey) === bank.contentSha256) {
        onOpenBank?.(existing.id);
        return;
      }
      const download = await downloadOfficialBank(bank.itemId, bank.fileId);
      if (!download.ok || !download.data) {
        setNotice({ message: download.message, tone: "error" });
        return;
      }
      if (
        !bank.contentSha256 ||
        !download.data.contentSha256 ||
        bank.contentSha256 !== download.data.contentSha256
      ) {
        setNotice({
          message: "官方题库内容校验失败（SHA-256 与目录不一致），已取消导入",
          tone: "error",
        });
        return;
      }
      const check = checkOfficialBank(download.data.content);
      if (check.error) {
        setNotice({ message: check.error, tone: "error" });
        return;
      }
      if (existing && !window.confirm("将更新原库「" + existing.name + "」，新版共 " + check.count + " 题。同题选项、答案及解析将更新，笔记和学习进度保留。继续吗？")) return;
      const imported = await commitBankImport({
        bankId: existing?.id,
        officialBankId: target,
        newBankName: bank.title,
        description: bank.summary || undefined,
        rawText: check.importText ?? download.data.content,
        formatHint: "auto",
        duplicateStrategy: "official_update",
      });
      if (imported.ok && imported.data) {
        try { localStorage.setItem(storageKey, bank.contentSha256); } catch { /* 版本缓存不可用 */ }
        setNotice({
          message: `官方题库已导入：新增 ${imported.data.insertedCount} 题，更新 ${imported.data.updatedCount} 题`,
          tone: "info",
        });
        onDataChanged?.();
        onOpenBank?.(imported.data.bankId);
      } else {
        setNotice({ message: imported.message, tone: "error" });
      }
    } catch (error) {
      setNotice({ message: error instanceof Error ? error.message : "导入失败，请重试", tone: "error" });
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
        applyStatus(res.data);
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

  const session = webEntry ? null : status?.session ?? null;
  const quota = status?.quota ?? null;
  const paused = quota?.writePaused || quota?.globalLevel === "block";
  const fullDisabled = paused || quota?.globalLevel === "throttle" || (quota?.fullLimit != null && quota.fullUsed >= quota.fullLimit);
  const progressDisabled = paused || (quota?.progressLimit != null && quota.progressUsed >= quota.progressLimit);
  const accountDisplayName = session?.displayName?.trim() ?? "";
  const hasDistinctDisplayName =
    accountDisplayName.length > 0 && accountDisplayName !== session?.email;

  const fullPct =
    quota && quota.fullLimit
      ? Math.min(100, Math.round((quota.fullUsed / quota.fullLimit) * 100))
      : 0;
  const progressPct =
    quota && quota.progressLimit
      ? Math.min(100, Math.round((quota.progressUsed / quota.progressLimit) * 100))
      : 0;

  return (
    <div className={webEntry ? "cloud-page web-auth" : "cloud-page"}>
      {!webEntry && <header className="subpage-topbar">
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
      </header>}

      <FloatingNotice
        message={notice?.message ?? null}
        tone={notice?.tone ?? "info"}
        autoDismissMs={3600}
        onClose={() => setNotice(null)}
      />

      {!webEntry && !statusLoading && !status?.configured && (
        <div className="cloud-warning-strip">
          <strong>尚未配置云端 Core API 地址：</strong>
          当前已绑定 Appwrite 项目{" "}
          <code>{status?.runtimeConfig.appwriteProjectId || "未设置"}</code>，请点击右上角「节点」填入部署后的
          Core API / MCP 函数地址后启用同步。本机访客功能不受影响。
        </div>
      )}

      {statusLoading || login.checking ? (
        <section className="cloud-card" aria-label="云服务加载状态">
          <EmptyStateCard
            busy
            icon={<Cloud size={17} strokeWidth={1.8} />}
            title="正在读取云服务状态"
            description="正在核对云账号、额度与同步状态"
          />
        </section>
      ) : !session ? (
        <section className="cloud-card" aria-label="云账号认证">
          {webEntry ? (
            <header className="web-auth__heading">
              <img src={appIcon} width="54" height="54" alt="" />
              <h1>{login.challenge ? "双重验证" : authTab === "login" ? "登录" : "注册"} {SCHOOL_MANIFEST.appName}</h1>
              <p>{login.challenge ? "完成验证后即可登录。" : login.existing ? "已在此浏览器登录云账号。" : authTab === "login"
                ? "请使用云账号登录，教务和学习通账号无法直接使用。"
                : `请使用${SCHOOL_MANIFEST.schoolName}的邀请码创建云账号。`}</p>
            </header>
          ) : !login.challenge && <div className="cloud-segmented" role="tablist" aria-label="账号操作方式">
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
              注册
            </button>
          </div>}

          {login.challenge ? (
            <SecondFactor busy={busy} onVerify={handleLogin} onCancel={cancelLogin} />
          ) : login.existing ? (
            <ContinueLogin email={login.existing} busy={busy} onContinue={() => void handleLogin()} onSwitch={cancelLogin} />
          ) : authTab === "login" && (
            <form className="cloud-form" onSubmit={(e) => { e.preventDefault(); void handleLogin(); }}>
              <div className="cloud-field">
                <label className="cloud-field__label" htmlFor="cloud-login-email">
                  云账号邮箱
                </label>
                <input
                  id="cloud-login-email"
                  autoComplete="username"
                  type="email"
                  required
                  className="cloud-input"
                  placeholder="student@example.com"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                />
              </div>
              <div className="cloud-field">
                <div className="cloud-login-label">
                  <label className="cloud-field__label" htmlFor="cloud-login-password">密码</label>
                  {webEntry && <button type="button" className="cloud-link-button"
                    onClick={() => setForgotPasswordOpen(true)}>忘记密码？</button>}
                </div>
                <CloudPasswordInput
                  id="cloud-login-password"
                  placeholder={webEntry ? "请输入云账号密码" : "至少 8 位密码"}
                  autoComplete="current-password"
                  value={loginPassword}
                  onChange={setLoginPassword}
                />
              </div>
              {!webEntry && <p className="cloud-card__subtitle">
                云账号与校园教务/学习通账号完全独立。退出或切换云账号不会影响本机校园会话。
              </p>}
              <button type="submit" className="btn-primary" disabled={busy}>
                {!webEntry && <Cloud size={15} strokeWidth={2} aria-hidden="true" />}
                <span>{busy ? "登录中…" : webEntry ? "登录" : "登录云账号"}</span>
              </button>
              {!webEntry && <div className="cloud-login-aux">
                <button
                  type="button"
                  className="cloud-link-button"
                  onClick={() => setForgotPasswordOpen(true)}
                >
                  忘记密码
                </button>
              </div>}
            </form>
          )}

          {!login.challenge && !login.existing && authTab === "register" && (
            <form className="cloud-form" onSubmit={(e) => void handleRegister(e)}>
              <div className="cloud-field">
                <label className="cloud-field__label" htmlFor="cloud-reg-email">
                  邮箱
                </label>
                <input
                  id="cloud-reg-email"
                  type="email"
                  required
                  className="cloud-input"
                  autoComplete="email"
                  placeholder="请输入常用邮箱"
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
                <CloudPasswordInput
                  id="cloud-reg-password"
                  placeholder="请勿使用校园统一认证密码"
                  autoComplete="new-password"
                  value={registerPassword}
                  onChange={setRegisterPassword}
                />
              </div>
              <div className="cloud-field">
                <label className="cloud-field__label" htmlFor="cloud-reg-password-confirm">
                  确认密码
                </label>
                <CloudPasswordInput
                  id="cloud-reg-password-confirm"
                  placeholder="请再次输入密码"
                  autoComplete="new-password"
                  value={confirmRegisterPassword}
                  onChange={setConfirmRegisterPassword}
                />
              </div>
              <div className="cloud-field">
                <label className="cloud-field__label" htmlFor="cloud-reg-invite">
                  邀请码{!webEntry && `（与学校 ${SCHOOL_MANIFEST.schoolId} 绑定）`}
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
              <button type="submit" className="btn-primary" disabled={busy}>
                <KeyRound size={15} strokeWidth={2} aria-hidden="true" />
                <span>{busy ? "注册中…" : "注册"}</span>
              </button>
            </form>
          )}
          {webEntry && !login.challenge && !login.existing && (
            <div className="web-auth__switch">
              {authTab === "login" ? "还没有云账号？" : "已有云账号？"}
              <button type="button" className="cloud-link-button" disabled={busy}
                onClick={() => {
                  setNotice(null);
                  setAuthTab(authTab === "login" ? "register" : "login");
                }}>
                {authTab === "login" ? "使用邀请码注册" : "返回登录"}
              </button>
            </div>
          )}
        </section>
      ) : (
        <>
          <section className="cloud-card" aria-label="当前云账号信息">
            <div className="cloud-card__head">
              <div className="cloud-account-summary">
                <div className="cloud-account-title-row">
                  <h2 className="cloud-card__title cloud-account-title">
                    {hasDistinctDisplayName ? accountDisplayName : session.email}
                  </h2>
                  {session.role === "admin" && (
                    <span className="cloud-account-role">管理员</span>
                  )}
                </div>
                {hasDistinctDisplayName && (
                  <p className="cloud-card__subtitle">{session.email}</p>
                )}
              </div>
              <button
                type="button"
                className="btn-ghost cloud-refresh-btn"
                disabled={busy || refreshing}
                aria-busy={refreshing}
                onClick={() => void loadStatus(true)}
              >
                <RefreshCw
                  size={14}
                  strokeWidth={2}
                  className={refreshing ? "cloud-refresh-spin" : undefined}
                  aria-hidden="true"
                />
                <span>{refreshing ? "刷新中…" : "刷新"}</span>
              </button>
            </div>

            {status?.hasUnclaimedLocalData && (
              <div className="cloud-warning-strip">
                <strong>检测到本机访客空间有未归属数据：</strong>
                这些数据目前不会显示在当前云账号空间。点击“核对并认领”查看数量与差异后，再决定哪些迁移。
                <div className="cloud-actions" style={{ marginTop: 10 }}>
                  <button
                    type="button"
                    className="btn-secondary"
                    disabled={busy || reviewBusy}
                    onClick={() => void openLoginReview()}
                  >
                    核对并认领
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
                      style={{ transform: `scaleX(${fullPct / 100})` }}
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
                      style={{ transform: `scaleX(${progressPct / 100})` }}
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
                disabled={busy || fullDisabled}
                onClick={() => void handleSync("full_backup", false)}
              >
                <Upload size={15} strokeWidth={2} aria-hidden="true" />
                <span>{fullDisabled ? "综合同步暂不可用" : "立即综合同步"}</span>
              </button>
              <button
                type="button"
                className="btn-secondary"
                disabled={busy || progressDisabled}
                onClick={() => void handleSync("progress_events", true)}
              >
                <span>仅上传学习进度</span>
              </button>
            </div>
          </section>

          {catalogError && <div className="cloud-warning-strip" role="status">
            公告和题库更新失败，当前内容可能已过期。
            <button className="btn-secondary" disabled={refreshing || busy} onClick={() => void loadStatus(true)}>重试</button>
          </div>}
          {(status?.announcements.length ?? 0) > 0 && (
            <section className="cloud-card" aria-label="云端公告">
              <div className="cloud-card__head">
                <div>
                  <h2 className="cloud-card__title">云端公告</h2>
                  <p className="cloud-card__subtitle">由管理员发布的最新提示</p>
                </div>
              </div>
              {status?.announcements.map((announcement) => (
                <div key={announcement.itemId} className="cloud-list-row">
                  <div className="cloud-list-row__body">
                    <span className="cloud-list-row__title">{announcement.title}</span>
                    <time className="cloud-list-row__meta" dateTime={announcement.updatedAt}>
                      {new Date(announcement.updatedAt).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai", hour12: false })} 更新
                    </time>
                    <span className="cloud-list-row__meta" style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{announcement.summary}</span>
                  </div>
                </div>
              ))}
            </section>
          )}

          {status?.officialBanks.length === 0 && !catalogError && !refreshing && <p className="cloud-card">本校暂未发布官方题库</p>}
          {(status?.officialBanks.length ?? 0) > 0 && (
            <section className="cloud-card cloud-card--flush" aria-label="官方题库">
              <div className="cloud-card">
                <h2 className="cloud-card__title">官方题库</h2>
                <p className="cloud-card__subtitle">
                首次下载将导入本机，后续版本在原库更新。
                </p>
              </div>
              {status?.officialBanks.map((bank) => (
                <div key={bank.itemId} className="cloud-list-row">
                  <div className="cloud-list-row__body">
                    <span className="cloud-list-row__title">{bank.title}</span>
                    <span className="cloud-list-row__meta">{bank.summary}</span>
                  </div>
                  <button
                    type="button"
                    className="btn-secondary"
                    disabled={busy || !bank.fileId}
                    onClick={() => void handleImportOfficialBank(bank)}
                  >
                    下载并导入
                  </button>
                </div>
              ))}
            </section>
          )}

          <section className="cloud-card cloud-card--flush" aria-label="云服务管理入口">
            <button
              type="button"
              className="cloud-list-row cloud-management-row"
              onClick={() => onOpenSubPage?.("backup-restore")}
            >
              <span className="cloud-management-row__title">云端备份与恢复</span>
              <span className="cloud-management-row__status tabular">
                {status?.backups.length ?? 0} 个恢复点
              </span>
              <ChevronRight size={16} strokeWidth={2} aria-hidden="true" />
            </button>
            <button
              type="button"
              className="cloud-list-row cloud-management-row"
              onClick={() => onOpenSubPage?.("sync-conflicts")}
            >
              <span className="cloud-management-row__title">同步冲突</span>
              <span className="cloud-management-row__status tabular">
                {status?.openConflictCount ?? 0} 项
              </span>
              <ChevronRight size={16} strokeWidth={2} aria-hidden="true" />
            </button>
            {SCHOOL_MANIFEST.capabilities.mcp && (
              <button
                type="button"
                className="cloud-list-row cloud-management-row"
                onClick={() => setNotice({ message: "暂未开放", tone: "info" })}
              >
                <span className="cloud-management-row__title">AI MCP 授权</span>
                <ChevronRight size={16} strokeWidth={2} aria-hidden="true" />
              </button>
            )}
          </section>

          <div className="cloud-actions">
            <button
              type="button"
              className="btn-secondary"
              disabled={busy}
              onClick={() => void openLogout()}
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

      {webEntry && (
        <button type="button" className="cloud-link-button web-auth__settings"
          onClick={() => setConfigModalOpen(true)}>
          <Server size={14} aria-hidden="true" />
          {status?.configured === false ? "请先配置云服务节点" : "云服务节点设置"}
        </button>
      )}
      <ModalSheet
        open={forgotPasswordOpen}
        onClose={() => setForgotPasswordOpen(false)}
        variant={viewport === "mobile" ? "sheet" : "dialog"}
        ariaLabel="忘记密码"
      >
        <div className="cloud-modal-inner">
          <h2 className="cloud-modal-title">忘记密码</h2>
          <p className="cloud-modal-desc">该功能暂未实现，请联系管理员进行找回。</p>
          <div className="cloud-actions cloud-actions--end">
            <button
              type="button"
              className="btn-primary"
              onClick={() => setForgotPasswordOpen(false)}
            >
              我知道了
            </button>
          </div>
        </div>
      </ModalSheet>

      {/* 节点配置弹窗 */}
      <ModalSheet
        open={configModalOpen}
        onClose={() => setConfigModalOpen(false)}
        variant={viewport === "mobile" ? "sheet" : "dialog"}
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

      {/* 上传前自由文本敏感信息提示弹窗 */}
      <ModalSheet
        open={sensitiveFindings !== null}
        onClose={() => setSensitiveFindings(null)}
        variant={viewport === "mobile" ? "sheet" : "dialog"}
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
        variant={viewport === "mobile" ? "sheet" : "dialog"}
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
      <LoginReviewDialog
        preview={reviewPreview}
        busy={reviewBusy}
        onClose={() => setReviewPreview(null)}
        onApply={(decisions) => void handleApplyReview(decisions)}
      />
      <LogoutDialog
        preview={logoutPreview}
        busy={logoutBusy}
        syncing={logoutSyncing}
        onClose={() => {
          if (!logoutBusy && !logoutSyncing) setLogoutPreview(null);
        }}
        onChoose={(choice) => void chooseLogout(choice)}
        onSyncThenLogout={() => void syncThenLogout()}
      />
    </div>
  );
}
