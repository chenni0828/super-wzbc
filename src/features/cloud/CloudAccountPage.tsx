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
  Server,
  ShieldAlert,
  Trash2,
} from "lucide-react";
import type { AccountSubPageId } from "../../app/navigation";
import { SCHOOL_MANIFEST } from "../../platform/schoolConfig";
import { useViewportMode } from "../../platform/viewport";
import { EmptyStateCard } from "../../shared/EmptyStateCard";
import { FloatingNotice, type FloatingNoticeTone } from "../../shared/FloatingNotice";
import { ModalSheet } from "../../shared/ModalSheet";
import { CloudSyncPanel } from "./CloudSyncPanel";
import {
  applyLoginReview,
  deleteCloudAccount,
  downloadOfficialBank,
  executeCloudRestore,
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
  onAnnouncements?: (status: CloudStatusOverview, manual?: boolean) => void;
  onOpenSync?: (tab: "cloud" | "logs") => void;
} & (
  | { webEntry: true; onBack?: never; onOpenSubPage?: never }
  | { webEntry?: false; onBack: () => void; onOpenSubPage: (page: AccountSubPageId) => void }
);

type AuthTabId = "login" | "register";

function CloudLink({ title, detail, onClick }: { title: string; detail?: string; onClick?: () => void }) {
  return (
    <button type="button" className="cloud-list-row cloud-management-row" disabled={!onClick} onClick={onClick}>
      <span className="cloud-management-row__title">{title}</span>
      {detail && <span className="cloud-management-row__status tabular">{detail}</span>}
      {onClick && <ChevronRight size={16} strokeWidth={2} aria-hidden="true" />}
    </button>
  );
}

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
  onAnnouncements,
  onOpenSync,
}: CloudAccountPageProps) {
  const viewport = useViewportMode();
  const [status, setStatus] = useState<CloudStatusOverview | null>(null);
  const [statusLoading, setStatusLoading] = useState(true);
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
  const [officialUpdateConfirm, setOfficialUpdateConfirm] = useState<{
    bank: OfficialBankView;
    existingId: string;
    existingName: string;
    targetId: string;
    storageKey: string;
    contentSha256: string;
    importText: string;
    count: number;
  } | null>(null);
  const statusRequestSeqRef = useRef(0);

  const applyStatus = useCallback((next: CloudStatusOverview) => {
    setStatus(next);
    setCatalogError(false);
  }, []);

  const updateLocal = (next: CloudStatusOverview) => {
    setStatus(current => current?.session && current.activeOwnerSpaceId === next.activeOwnerSpaceId
      ? { ...next, quota: current.quota, backups: current.backups, announcements: current.announcements,
          officialBanks: current.officialBanks, remoteCloudVersion: current.remoteCloudVersion }
      : next);
  };

  const loadStatus = useCallback(async () => {
    const seq = ++statusRequestSeqRef.current;
    setRefreshing(true);
    try {
      const res = await getCloudStatus(!webEntry);
      if (seq !== statusRequestSeqRef.current) return;
      if (res.ok && res.data) {
        applyStatus(res.data);
        setCfgDraft(res.data.runtimeConfig);
      } else {
        const local = await getCloudStatus(false);
        if (seq !== statusRequestSeqRef.current) return;
        if (local.ok && local.data) {
          setStatus(local.data);
          setCfgDraft(local.data.runtimeConfig);
        }
        setCatalogError(true);
        setNotice({ message: res.message, tone: "error" });
      }
    } finally {
      if (seq === statusRequestSeqRef.current) {
        setRefreshing(false);
        setStatusLoading(false);
      }
    }
  }, [applyStatus, webEntry]);

  useEffect(() => {
    let active = true;
    queueMicrotask(() => { if (active) void loadStatus(); });
    return () => {
      active = false;
      statusRequestSeqRef.current++;
    };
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
        onAnnouncements?.(res.data);
      } else {
        setNotice({ message: res.message, tone: "error" });
      }
    } finally {
      setBusy(false);
    }
  };

  const openLoginReview = async (guestOnly: boolean) => {
    setReviewBusy(true);
    try {
      const res = await prepareLoginReview(guestOnly);
      if (res.ok && res.data) {
        if (!guestOnly || res.data.items.length) setReviewPreview(res.data);
        else setNotice({ message: "本机没有可认领的访客数据", tone: "info" });
      } else {
        setNotice({ message: res.message, tone: "error" });
      }
    } finally {
      setReviewBusy(false);
    }
  };

  const handleRestoreLatest = async () => {
    const fileId = status?.backups[0]?.fileId;
    if (!fileId || busy) return;
    setBusy(true);
    try {
      const res = await executeCloudRestore(fileId, "latest");
      if (res.ok && res.data?.verifiedOk) {
        onDataChanged?.();
        const local = await getCloudStatus(false);
        if (local.ok && local.data) updateLocal(local.data);
        else await loadStatus();
      } else if (res.code === "VERSION_CONFLICT") {
        await loadStatus();
      }
      setNotice({ message: res.message, tone: res.ok ? "info" : "error" });
    } finally {
      setBusy(false);
    }
  };

  const handleApplyReview = async (decisions: LoginMergeDecision[]) => {
    if (!reviewPreview) return;
    setReviewBusy(true);
    try {
      const res = await applyLoginReview({
        token: reviewPreview.token,
        decisions,
      });
      if (res.ok && res.data) {
        if (reviewPreview.remoteFileId && reviewPreview.remoteHeadVersion !== status?.remoteCloudVersion) {
          await loadStatus();
        } else {
          updateLocal(res.data);
        }
        setReviewPreview(null);
        onDataChanged?.();
        setNotice({ message: res.message, tone: "info" });
      } else {
        setReviewPreview(null);
        if (res.code === "VERSION_CONFLICT" || res.code === "SESSION_EXPIRED") {
          await loadStatus();
        }
        const guidance = res.message.includes("重新核对")
          ? res.message
          : `${res.message}，本次核对已失效，请重新核对`;
        setNotice({ message: guidance, tone: "error" });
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
        onAnnouncements?.(res.data);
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
      await chooseLogout("keep_local");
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
      const importText = check.importText ?? download.data.content;
      if (existing) {
        setOfficialUpdateConfirm({
          bank,
          existingId: existing.id,
          existingName: existing.name,
          targetId: target,
          storageKey,
          contentSha256: bank.contentSha256,
          importText,
          count: check.count,
        });
        return;
      }
      await finalizeOfficialBankImport({
        bank,
        targetId: target,
        storageKey,
        contentSha256: bank.contentSha256,
        importText,
      });
    } catch (error) {
      setNotice({ message: error instanceof Error ? error.message : "导入失败，请重试", tone: "error" });
    } finally {
      setBusy(false);
    }
  };

  const finalizeOfficialBankImport = async (params: {
    bank: OfficialBankView;
    existingId?: string;
    targetId: string;
    storageKey: string;
    contentSha256: string;
    importText: string;
  }) => {
    const imported = await commitBankImport({
      bankId: params.existingId,
      officialBankId: params.targetId,
      newBankName: params.bank.title,
      description: params.bank.summary || undefined,
      rawText: params.importText,
      formatHint: "auto",
      duplicateStrategy: "official_update",
    });
    if (imported.ok && imported.data) {
      try { localStorage.setItem(params.storageKey, params.contentSha256); } catch { /* 版本缓存不可用 */ }
      setNotice({
        message: `官方题库已导入：新增 ${imported.data.insertedCount} 题，更新 ${imported.data.updatedCount} 题`,
        tone: "info",
      });
      onDataChanged?.();
      if (!onOpenBank) await loadStatus();
      onOpenBank?.(imported.data.bankId);
    } else {
      setNotice({ message: imported.message, tone: "error" });
    }
  };

  const handleConfirmOfficialBankUpdate = async () => {
    if (!officialUpdateConfirm) return;
    const target = officialUpdateConfirm;
    setBusy(true);
    try {
      await finalizeOfficialBankImport(target);
      setOfficialUpdateConfirm(null);
    } catch (error) {
      setNotice({ message: error instanceof Error ? error.message : "更新失败，请重试", tone: "error" });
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
        if (res.data.headVersion !== status?.localCloudVersion) onDataChanged?.();
        if (!res.data.skipped || res.data.headVersion !== status?.localCloudVersion) {
          await loadStatus();
        } else {
          const local = await getCloudStatus(false);
          if (local.ok && local.data) updateLocal(local.data);
        }
      } else if (
        !res.ok &&
        res.data?.sensitiveWarnings &&
        res.data.sensitiveWarnings.length > 0
      ) {
        setSensitiveFindings(res.data.sensitiveWarnings);
      } else {
        setNotice({ message: res.message, tone: "error" });
        if (res.code === "VERSION_CONFLICT") await loadStatus();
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
        onAnnouncements?.(res.data);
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
  const working = busy || reviewBusy || logoutBusy || logoutSyncing;
  const canSyncBeforeLogout = status?.session && status.syncPreferences.cloudSyncEnabled &&
    status.localCloudVersion > 0 && status.localCloudVersion === status.remoteCloudVersion &&
    status.openConflictCount === 0 && !catalogError;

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
            disabled={working || refreshing}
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
      ) : !session || !status ? (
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
          <CloudSyncPanel
            status={status}
            refreshing={refreshing}
            busy={working}
            error={catalogError}
            onRefresh={() => void loadStatus()}
            onSync={lane => void handleSync(lane, lane === "progress_events")}
            onRestore={() => void handleRestoreLatest()}
            onReview={() => void openLoginReview(false)}
            onSettings={() => onOpenSync?.("cloud")}
            onConflicts={() => onOpenSubPage?.("sync-conflicts")}
          />
          <fieldset className="cloud-card cloud-card--flush cloud-management" disabled={working || refreshing}
            aria-label="云服务管理">
            <CloudLink title="同步范围与自动同步"
              detail={status.syncPreferences.cloudSyncEnabled ? "已开启" : "已关闭"}
              onClick={() => onOpenSync?.("cloud")} />
            <CloudLink title="最近记录" onClick={() => onOpenSync?.("logs")} />
            <CloudLink title="本校公告"
              detail={catalogError ? "读取失败" : status.announcements.length ? `${status.announcements.length} 条` : "暂无公告"}
              onClick={status.announcements.length ? () => onAnnouncements?.(status, true) : undefined} />
            <CloudLink title="云端备份与恢复"
              detail={catalogError ? "状态待确认" : `${status.backups.length} 个恢复点`}
              onClick={() => onOpenSubPage?.("backup-restore")} />
            {status.openConflictCount > 0 &&
              <CloudLink title="同步冲突" detail={`${status.openConflictCount} 项`}
                onClick={() => onOpenSubPage?.("sync-conflicts")} />}
            {status.hasUnclaimedLocalData && <CloudLink title="认领本机访客数据" onClick={() => void openLoginReview(true)} />}
            {SCHOOL_MANIFEST.capabilities.mcp && <CloudLink title="AI MCP 授权" detail="暂未开放" />}
          </fieldset>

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
                    disabled={working || refreshing || !bank.fileId}
                    onClick={() => void handleImportOfficialBank(bank)}
                  >
                    下载并导入
                  </button>
                </div>
              ))}
            </section>
          )}

          <section className="cloud-card cloud-account-session-actions" aria-label="退出云账号">
            <div className="cloud-card__head">
              <div>
                <h2 className="cloud-card__title">退出当前云账号</h2>
                <p className="cloud-card__subtitle">
                  仅退出此设备的云账号登录，默认保留本机数据，不影响校园账号会话。
                </p>
              </div>
              <button
                type="button"
                className="btn-secondary cloud-action-btn"
                disabled={working || refreshing}
                onClick={() => void openLogout()}
              >
                <LogOut size={15} strokeWidth={2} aria-hidden="true" />
                <span>退出云账号</span>
              </button>
            </div>
          </section>

          <section className="cloud-card cloud-danger-zone" aria-label="永久注销云账号">
            <div className="cloud-card__head">
              <div>
                <h2 className="cloud-card__title cloud-danger-zone__title">永久注销云账号</h2>
                <p className="cloud-card__subtitle">
                  将立即撤销所有设备会话并永久删除云端备份，操作不可恢复。本机数据与校园登录不受影响。
                </p>
              </div>
              <button
                type="button"
                className="cloud-btn-critical cloud-action-btn"
                disabled={working || refreshing}
                onClick={() => {
                  setDeleteConfirmText("");
                  setDeleteConfirmOpen(true);
                }}
              >
                <Trash2 size={15} strokeWidth={2} aria-hidden="true" />
                <span>注销云账号</span>
              </button>
            </div>
          </section>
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
        onClose={() => { if (!busy) setConfigModalOpen(false); }}
        disableDismiss={busy}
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
          <div className="cloud-actions cloud-actions--end">
            <button
              type="button"
              className="btn-secondary"
              disabled={busy}
              onClick={() => setConfigModalOpen(false)}
            >
              取消
            </button>
            <button
              type="button"
              className="btn-primary"
              disabled={busy}
              onClick={() => void handleSaveConfig()}
            >
              {busy ? "保存中…" : "保存配置"}
            </button>
          </div>
        </div>
      </ModalSheet>

      {/* 上传前自由文本敏感信息提示弹窗 */}
      <ModalSheet
        open={sensitiveFindings !== null}
        onClose={() => { if (!busy) setSensitiveFindings(null); }}
        disableDismiss={busy}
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
          <div className="cloud-actions cloud-actions--end">
            <button
              type="button"
              className="btn-secondary"
              disabled={busy}
              onClick={() => setSensitiveFindings(null)}
            >
              取消并返回修改
            </button>
            <button
              type="button"
              className="btn-primary"
              disabled={busy}
              onClick={() => void handleSync("full_backup", true)}
            >
              <ShieldAlert size={14} strokeWidth={2} aria-hidden="true" />
              <span>{busy ? "正在上传…" : "我已知晓，继续上传"}</span>
            </button>
          </div>
        </div>
      </ModalSheet>

      {/* 官方题库更新确认 */}
      <ModalSheet
        open={officialUpdateConfirm !== null}
        onClose={() => { if (!busy) setOfficialUpdateConfirm(null); }}
        disableDismiss={busy}
        variant={viewport === "mobile" ? "sheet" : "dialog"}
        ariaLabel="更新官方题库确认"
      >
        {officialUpdateConfirm && (
          <div className="cloud-modal-inner">
            <h2 className="cloud-modal-title">更新原官方题库？</h2>
            <p className="cloud-modal-desc tabular">
              将更新原库「{officialUpdateConfirm.existingName}」，新版共 {officialUpdateConfirm.count} 题。
              同题选项、答案及解析会更新，已有笔记和学习进度将保留。
            </p>
            <div className="cloud-actions cloud-actions--end">
              <button
                type="button"
                className="btn-secondary"
                disabled={busy}
                onClick={() => setOfficialUpdateConfirm(null)}
              >
                取消
              </button>
              <button
                type="button"
                className="btn-primary"
                disabled={busy}
                onClick={() => void handleConfirmOfficialBankUpdate()}
              >
                {busy ? "正在更新…" : "确认更新"}
              </button>
            </div>
          </div>
        )}
      </ModalSheet>

      {/* 注销账号二次确认 */}
      <ModalSheet
        open={deleteConfirmOpen}
        onClose={() => {
          if (!busy) {
            setDeleteConfirmOpen(false);
            setDeleteConfirmText("");
          }
        }}
        disableDismiss={busy}
        variant={viewport === "mobile" ? "sheet" : "dialog"}
        ariaLabel="注销云账号确认"
      >
        <div className="cloud-modal-inner">
          <h2 className="cloud-modal-title">确认永久注销云账号？</h2>
          <p className="cloud-modal-desc">
            注销将立即撤销所有设备会话与 AI MCP 授权，并永久删除云端私人备份文件。本机已有数据与校园登录不受影响。请输入「注销」确认：
          </p>
          <input
            type="text"
            className="cloud-input"
            disabled={busy}
            placeholder="请输入：注销"
            value={deleteConfirmText}
            onChange={(e) => setDeleteConfirmText(e.target.value)}
          />
          <div className="cloud-actions cloud-actions--end">
            <button
              type="button"
              className="btn-secondary"
              disabled={busy}
              onClick={() => {
                setDeleteConfirmOpen(false);
                setDeleteConfirmText("");
              }}
            >
              取消
            </button>
            <button
              type="button"
              className="cloud-btn-critical"
              disabled={busy || deleteConfirmText.trim() !== "注销"}
              onClick={() => void handleDeleteAccount()}
            >
              {busy ? "正在注销…" : "永久注销云账号"}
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
        onSyncThenLogout={canSyncBeforeLogout ? () => void syncThenLogout() : undefined}
      />
    </div>
  );
}
