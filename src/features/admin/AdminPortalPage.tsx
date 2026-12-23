import { useCallback, useEffect, useState } from "react";
import { Account, AuthenticationFactor } from "appwrite";
import {
  Copy,
  KeyRound,
  LogOut,
  Megaphone,
  RotateCcw,
  ShieldAlert,
  ShieldCheck,
  Trash2,
  Upload,
} from "lucide-react";
import { createAppwriteClient } from "../../lib/appwrite";
import type { ApiResponse } from "../../platform/contracts";
import { SCHOOL_MANIFEST } from "../../platform/schoolConfig";
import { EmptyStateCard } from "../../shared/EmptyStateCard";
import { FloatingNotice, type FloatingNoticeTone } from "../../shared/FloatingNotice";
import "../cloud/cloud.css";
import "../sync-center/syncCenter.css";
import "./admin.css";

type AdminTab = "invites" | "banks" | "announcements" | "policy";

interface InviteItem {
  codeHash: string;
  codePreview: string;
  schoolId: string;
  maxUses: number;
  usedCount: number;
  expiresAt: string;
  revoked: boolean;
  note: string;
}

interface QuotaPolicy {
  policyId: string;
  version: number;
  writePaused: boolean;
  normalFullDaily: number;
  normalProgressDaily: number;
  normalMcpDaily: number;
  adminBypassPersonalQuota: boolean;
  adminFollowGlobalBudget: boolean;
  backupRetentionCount: number;
  maxChunkBytes: number;
  budgetRatio: number;
  updatedBy: string;
  updatedAt: string;
}

interface GlobalUsageSummary {
  period: string;
  level: string;
  totals: {
    dbReads: number;
    dbWrites: number;
    storageBytes: number;
    bandwidthBytes: number;
    functionExecutions: number;
    functionGbHours: number;
  };
  ratios: Record<string, number>;
}

interface AuditLogItem {
  logId: string;
  operatorId: string;
  action: string;
  target: string;
  createdAt: string;
}

const RESOURCE_LABELS: ReadonlyArray<{ key: keyof GlobalUsageSummary["totals"]; label: string; unit: string }> = [
  { key: "dbReads", label: "数据库读取（50万/月）", unit: "次" },
  { key: "dbWrites", label: "数据库写入（25万/月）", unit: "次" },
  { key: "storageBytes", label: "Storage 容量（2 GB）", unit: "B" },
  { key: "bandwidthBytes", label: "API 流量（5 GB/月）", unit: "B" },
  { key: "functionExecutions", label: "函数执行（75万/月）", unit: "次" },
  { key: "functionGbHours", label: "函数计算量（100 GB-h）", unit: "GB-h" },
];

export function AdminPortalPage() {
  const [endpoint, setEndpoint] = useState(
    SCHOOL_MANIFEST.cloud.appwriteEndpoint || "https://sgp.cloud.appwrite.io/v1"
  );
  const [projectId, setProjectId] = useState(
    SCHOOL_MANIFEST.cloud.appwriteProjectId || "6b2b3c4b000b0a7ae457"
  );
  const [coreApiUrl, setCoreApiUrl] = useState(SCHOOL_MANIFEST.cloud.coreApiUrl || "");

  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [mfaChallengeId, setMfaChallengeId] = useState<string | null>(null);
  const [mfaOtp, setMfaOtp] = useState("");
  const [authenticated, setAuthenticated] = useState(false);

  const [tab, setTab] = useState<AdminTab>("invites");
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ message: string; tone: FloatingNoticeTone } | null>(
    null
  );

  // Invite tab state
  const [invites, setInvites] = useState<InviteItem[]>([]);
  const [inviteCount, setInviteCount] = useState(5);
  const [inviteMaxUses, setInviteMaxUses] = useState(1);
  const [inviteDays, setInviteDays] = useState(30);
  const [inviteNote, setInviteNote] = useState("pilot-batch");
  const [generatedCodes, setGeneratedCodes] = useState<string[]>([]);

  // Official bank tab state
  const [bankTitle, setBankTitle] = useState("");
  const [bankSummary, setBankSummary] = useState("");
  const [bankJsonl, setBankJsonl] = useState("");

  // Announcement tab state
  const [annTitle, setAnnTitle] = useState("");
  const [annSummary, setAnnSummary] = useState("");
  const [annActive, setAnnActive] = useState(true);

  // Policy & audit tab state
  const [policy, setPolicy] = useState<QuotaPolicy | null>(null);
  const [globalUsage, setGlobalUsage] = useState<GlobalUsageSummary | null>(null);
  const [auditLogs, setAuditLogs] = useState<AuditLogItem[]>([]);

  const adminFetch = useCallback(
    async <T,>(method: string, path: string, body?: unknown): Promise<ApiResponse<T>> => {
      const base = coreApiUrl.trim().replace(/\/+$/, "");
      if (!base) {
        return {
          ok: false,
          code: "VALIDATION_ERROR",
          message: "请先填入 Core API Function URL",
          data: null,
        };
      }
      try {
        const client = createAppwriteClient(endpoint, projectId);
        const jwt = await new Account(client).createJWT();
        const resp = await fetch(`${base}${path}`, {
          method,
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${jwt.jwt}`,
          },
          body: body !== undefined ? JSON.stringify(body) : undefined,
        });
        const json = (await resp.json().catch(() => null)) as ApiResponse<T> | null;
        return (
          json ?? {
            ok: false,
            code: "INTERNAL_ERROR",
            message: `HTTP ${resp.status}`,
            data: null,
          }
        );
      } catch (err) {
        return {
          ok: false,
          code: "INTERNAL_ERROR",
          message: err instanceof Error ? err.message : String(err),
          data: null,
        };
      }
    },
    [coreApiUrl, endpoint, projectId]
  );

  const loadAdminData = useCallback(async () => {
    setBusy(true);
    try {
      const [invRes, polRes, audRes] = await Promise.all([
        adminFetch<InviteItem[]>("GET", `/admin/invites?schoolId=${SCHOOL_MANIFEST.schoolId}`),
        adminFetch<{ active: QuotaPolicy; globalUsage: GlobalUsageSummary }>(
          "GET",
          "/admin/policy"
        ),
        adminFetch<AuditLogItem[]>("GET", "/admin/audit-logs"),
      ]);
      if (invRes.ok && invRes.data) setInvites(invRes.data);
      if (polRes.ok && polRes.data) {
        setPolicy(polRes.data.active);
        setGlobalUsage(polRes.data.globalUsage);
      } else if (!polRes.ok) {
        setNotice({ message: polRes.message, tone: "error" });
      }
      if (audRes.ok && audRes.data) setAuditLogs(audRes.data);
    } finally {
      setBusy(false);
    }
  }, [adminFetch]);

  useEffect(() => {
    if (authenticated) {
      void loadAdminData();
    }
  }, [authenticated, loadAdminData]);

  const handleAdminLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    try {
      const client = createAppwriteClient(endpoint, projectId);
      const account = new Account(client);
      await account.createEmailPasswordSession({ email: email.trim(), password });
      try {
        await account.get();
        setAuthenticated(true);
        setNotice({ message: "管理员认证通过", tone: "info" });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (msg.toLowerCase().includes("mfa") || msg.toLowerCase().includes("more factors")) {
          const challenge = await account.createMfaChallenge({
            factor: AuthenticationFactor.Totp,
          });
          setMfaChallengeId(challenge.$id);
          setNotice({ message: "请输入 TOTP 验证器 6 位动态码完成双因素认证", tone: "info" });
        } else {
          throw err;
        }
      }
    } catch (err) {
      setNotice({
        message: `登录失败：${err instanceof Error ? err.message : String(err)}`,
        tone: "error",
      });
    } finally {
      setBusy(false);
    }
  };

  const handleVerifyMfa = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!mfaChallengeId) return;
    setBusy(true);
    try {
      const client = createAppwriteClient(endpoint, projectId);
      await new Account(client).updateMfaChallenge({
        challengeId: mfaChallengeId,
        otp: mfaOtp.trim(),
      });
      setMfaChallengeId(null);
      setMfaOtp("");
      setAuthenticated(true);
      setNotice({ message: "TOTP MFA 验证通过", tone: "info" });
    } catch (err) {
      setNotice({
        message: `MFA 校验失败：${err instanceof Error ? err.message : String(err)}`,
        tone: "error",
      });
    } finally {
      setBusy(false);
    }
  };

  const handleCreateInvites = async () => {
    setBusy(true);
    try {
      const res = await adminFetch<{ codes: Array<{ code: string }> }>(
        "POST",
        "/admin/invites",
        {
          schoolId: SCHOOL_MANIFEST.schoolId,
          count: inviteCount,
          maxUses: inviteMaxUses,
          expiresInDays: inviteDays,
          prefix: SCHOOL_MANIFEST.schoolId.slice(0, 4).toUpperCase(),
          note: inviteNote,
        }
      );
      if (res.ok && res.data) {
        setGeneratedCodes(res.data.codes.map((c) => c.code));
        setNotice({ message: res.message, tone: "info" });
        await loadAdminData();
      } else {
        setNotice({ message: res.message, tone: "error" });
      }
    } finally {
      setBusy(false);
    }
  };

  const handleRevokeInvite = async (codeHash: string) => {
    setBusy(true);
    try {
      const res = await adminFetch("DELETE", `/admin/invites/${codeHash}`);
      setNotice({ message: res.message, tone: res.ok ? "info" : "error" });
      await loadAdminData();
    } finally {
      setBusy(false);
    }
  };

  const handlePublishOfficialBank = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    try {
      const bytes = new TextEncoder().encode(bankJsonl.trim());
      let b64 = "";
      for (let i = 0; i < bytes.length; i++) b64 += String.fromCharCode(bytes[i]);
      const res = await adminFetch("POST", "/admin/catalog", {
        schoolId: SCHOOL_MANIFEST.schoolId,
        kind: "official_bank",
        title: bankTitle.trim(),
        summary: bankSummary.trim(),
        active: true,
        payloadGzipBase64: btoa(b64),
      });
      setNotice({ message: res.message, tone: res.ok ? "info" : "error" });
      if (res.ok) {
        setBankTitle("");
        setBankSummary("");
        setBankJsonl("");
        await loadAdminData();
      }
    } finally {
      setBusy(false);
    }
  };

  const handlePublishAnnouncement = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    try {
      const res = await adminFetch("POST", "/admin/catalog", {
        schoolId: SCHOOL_MANIFEST.schoolId,
        kind: "announcement",
        title: annTitle.trim(),
        summary: annSummary.trim(),
        active: annActive,
      });
      setNotice({ message: res.message, tone: res.ok ? "info" : "error" });
      if (res.ok) {
        setAnnTitle("");
        setAnnSummary("");
        await loadAdminData();
      }
    } finally {
      setBusy(false);
    }
  };

  const handleSavePolicy = async (patch: Partial<QuotaPolicy>) => {
    setBusy(true);
    try {
      const res = await adminFetch<QuotaPolicy>("PUT", "/admin/policy", patch);
      if (res.ok && res.data) {
        setPolicy(res.data);
        setNotice({ message: res.message, tone: "info" });
        await loadAdminData();
      } else {
        setNotice({ message: res.message, tone: "error" });
      }
    } finally {
      setBusy(false);
    }
  };

  const handleRollbackPolicy = async () => {
    setBusy(true);
    try {
      const res = await adminFetch<QuotaPolicy>("POST", "/admin/policy/rollback");
      setNotice({ message: res.message, tone: res.ok ? "info" : "error" });
      await loadAdminData();
    } finally {
      setBusy(false);
    }
  };

  const handleSignOut = async () => {
    try {
      const client = createAppwriteClient(endpoint, projectId);
      await new Account(client).deleteSession({ sessionId: "current" });
    } catch {
      // ignore
    }
    setAuthenticated(false);
  };

  return (
    <div className="admin-shell">
      <div className="admin-container">
        <header className="admin-header">
          <div>
            <h1 className="admin-header__title">
              {SCHOOL_MANIFEST.appName} 管理后台（/admin）
            </h1>
            <p className="admin-header__sub">
              唯一 admins Team + TOTP MFA 强鉴权 · 学校隔离域：{SCHOOL_MANIFEST.schoolId}
            </p>
          </div>
          <div className="cloud-actions">
            <a href="/" className="btn-secondary" style={{ textDecoration: "none" }}>
              返回网页题库
            </a>
            {authenticated && (
              <button type="button" className="btn-ghost" onClick={() => void handleSignOut()}>
                <LogOut size={14} strokeWidth={2} aria-hidden="true" />
                <span>退出</span>
              </button>
            )}
          </div>
        </header>

        <FloatingNotice
          message={notice?.message ?? null}
          tone={notice?.tone ?? "info"}
          onClose={() => setNotice(null)}
        />

        {!authenticated ? (
          <section className="cloud-card" aria-label="管理员认证">
            <h2 className="cloud-card__title">管理员安全登录</h2>
            <p className="cloud-card__subtitle">
              仅加入 Appwrite <code>admins</code> 团队且开启 TOTP 双因素认证的管理员可写入配置。
            </p>
            <div className="admin-grid-3">
              <div className="cloud-field">
                <label className="cloud-field__label" htmlFor="adm-ep">
                  Appwrite Endpoint
                </label>
                <input
                  id="adm-ep"
                  className="cloud-input"
                  value={endpoint}
                  onChange={(e) => setEndpoint(e.target.value)}
                />
              </div>
              <div className="cloud-field">
                <label className="cloud-field__label" htmlFor="adm-pid">
                  Project ID
                </label>
                <input
                  id="adm-pid"
                  className="cloud-input"
                  value={projectId}
                  onChange={(e) => setProjectId(e.target.value)}
                />
              </div>
              <div className="cloud-field">
                <label className="cloud-field__label" htmlFor="adm-api">
                  Core API URL
                </label>
                <input
                  id="adm-api"
                  className="cloud-input"
                  placeholder="https://xxxx.appwrite.global"
                  value={coreApiUrl}
                  onChange={(e) => setCoreApiUrl(e.target.value)}
                />
              </div>
            </div>

            {mfaChallengeId ? (
              <form className="cloud-form" onSubmit={(e) => void handleVerifyMfa(e)}>
                <div className="cloud-field">
                  <label className="cloud-field__label" htmlFor="adm-otp">
                    TOTP 6 位动态验证码
                  </label>
                  <input
                    id="adm-otp"
                    className="cloud-input"
                    required
                    value={mfaOtp}
                    onChange={(e) => setMfaOtp(e.target.value)}
                  />
                </div>
                <button type="submit" className="btn-primary" disabled={busy}>
                  <ShieldCheck size={15} strokeWidth={2} aria-hidden="true" />
                  <span>验证并进入后台</span>
                </button>
              </form>
            ) : (
              <form className="cloud-form" onSubmit={(e) => void handleAdminLogin(e)}>
                <div className="admin-grid-2">
                  <div className="cloud-field">
                    <label className="cloud-field__label" htmlFor="adm-email">
                      管理员邮箱
                    </label>
                    <input
                      id="adm-email"
                      type="email"
                      required
                      className="cloud-input"
                      value={email}
                      onChange={(e) => setEmail(e.target.value)}
                    />
                  </div>
                  <div className="cloud-field">
                    <label className="cloud-field__label" htmlFor="adm-pwd">
                      密码
                    </label>
                    <input
                      id="adm-pwd"
                      type="password"
                      required
                      className="cloud-input"
                      value={password}
                      onChange={(e) => setPassword(e.target.value)}
                    />
                  </div>
                </div>
                <button type="submit" className="btn-primary" disabled={busy}>
                  <ShieldCheck size={15} strokeWidth={2} aria-hidden="true" />
                  <span>{busy ? "校验中…" : "登录管理后台"}</span>
                </button>
              </form>
            )}
          </section>
        ) : (
          <>
            <div className="admin-tabs" role="tablist" aria-label="管理模块">
              <button
                type="button"
                role="tab"
                aria-selected={tab === "invites"}
                className={`admin-tabs__item${tab === "invites" ? " is-active" : ""}`}
                onClick={() => setTab("invites")}
              >
                邀请码管理
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={tab === "banks"}
                className={`admin-tabs__item${tab === "banks" ? " is-active" : ""}`}
                onClick={() => setTab("banks")}
              >
                官方云题库
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={tab === "announcements"}
                className={`admin-tabs__item${tab === "announcements" ? " is-active" : ""}`}
                onClick={() => setTab("announcements")}
              >
                全局公告
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={tab === "policy"}
                className={`admin-tabs__item${tab === "policy" ? " is-active" : ""}`}
                onClick={() => setTab("policy")}
              >
                额度与熔断
              </button>
            </div>

            {tab === "invites" && (
              <section className="cloud-page">
                <div className="cloud-card">
                  <h2 className="cloud-card__title">批量签发试点邀请码</h2>
                  <div className="admin-grid-3">
                    <div className="cloud-field">
                      <label className="cloud-field__label" htmlFor="inv-cnt">
                        生成数量（1–50）
                      </label>
                      <input
                        id="inv-cnt"
                        type="number"
                        min={1}
                        max={50}
                        className="cloud-input"
                        value={inviteCount}
                        onChange={(e) => setInviteCount(Number(e.target.value))}
                      />
                    </div>
                    <div className="cloud-field">
                      <label className="cloud-field__label" htmlFor="inv-uses">
                        单码可用次数
                      </label>
                      <input
                        id="inv-uses"
                        type="number"
                        min={1}
                        max={100}
                        className="cloud-input"
                        value={inviteMaxUses}
                        onChange={(e) => setInviteMaxUses(Number(e.target.value))}
                      />
                    </div>
                    <div className="cloud-field">
                      <label className="cloud-field__label" htmlFor="inv-days">
                        有效天数
                      </label>
                      <input
                        id="inv-days"
                        type="number"
                        min={1}
                        max={365}
                        className="cloud-input"
                        value={inviteDays}
                        onChange={(e) => setInviteDays(Number(e.target.value))}
                      />
                    </div>
                  </div>
                  <div className="cloud-field">
                    <label className="cloud-field__label" htmlFor="inv-note">
                      批次备注
                    </label>
                    <input
                      id="inv-note"
                      className="cloud-input"
                      value={inviteNote}
                      onChange={(e) => setInviteNote(e.target.value)}
                    />
                  </div>
                  <div className="cloud-actions">
                    <button
                      type="button"
                      className="btn-primary"
                      disabled={busy}
                      onClick={() => void handleCreateInvites()}
                    >
                      <KeyRound size={15} strokeWidth={2} aria-hidden="true" />
                      <span>生成邀请码</span>
                    </button>
                  </div>
                  {generatedCodes.length > 0 && (
                    <div className="cloud-code-box">
                      {generatedCodes.join("\n")}
                      <div style={{ marginTop: 8 }}>
                        <button
                          type="button"
                          className="btn-secondary"
                          onClick={() => {
                            void navigator.clipboard.writeText(generatedCodes.join("\n"));
                            setNotice({ message: "已复制全部新邀请码", tone: "info" });
                          }}
                        >
                          <Copy size={14} strokeWidth={2} aria-hidden="true" />
                          <span>一键复制明文</span>
                        </button>
                      </div>
                    </div>
                  )}
                </div>

                {invites.length === 0 ? (
                  <EmptyStateCard
                    title="暂无邀请码记录"
                    description="签发邀请码后，云端仅保存 SHA-256 哈希与脱敏预览。"
                  />
                ) : (
                  <div className="cloud-card cloud-card--flush">
                    {invites.map((inv) => (
                      <div key={inv.codeHash} className="cloud-list-row">
                        <div className="cloud-list-row__body">
                          <span className="cloud-list-row__title tabular">
                            {inv.codePreview} · 已用 {inv.usedCount}/{inv.maxUses}
                            {inv.revoked ? "（已作废）" : ""}
                          </span>
                          <span className="cloud-list-row__meta tabular">
                            备注：{inv.note || "—"} · 过期：{inv.expiresAt.slice(0, 10)}
                          </span>
                        </div>
                        {!inv.revoked && (
                          <button
                            type="button"
                            className="btn-ghost"
                            disabled={busy}
                            onClick={() => void handleRevokeInvite(inv.codeHash)}
                          >
                            <Trash2 size={14} strokeWidth={2} aria-hidden="true" />
                            <span>作废</span>
                          </button>
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </section>
            )}

            {tab === "banks" && (
              <form className="cloud-card" onSubmit={(e) => void handlePublishOfficialBank(e)}>
                <h2 className="cloud-card__title">发布官方云题库</h2>
                <div className="cloud-field">
                  <label className="cloud-field__label" htmlFor="ob-title">
                    题库标题
                  </label>
                  <input
                    id="ob-title"
                    required
                    className="cloud-input"
                    value={bankTitle}
                    onChange={(e) => setBankTitle(e.target.value)}
                  />
                </div>
                <div className="cloud-field">
                  <label className="cloud-field__label" htmlFor="ob-sum">
                    简介说明
                  </label>
                  <input
                    id="ob-sum"
                    className="cloud-input"
                    value={bankSummary}
                    onChange={(e) => setBankSummary(e.target.value)}
                  />
                </div>
                <div className="cloud-field">
                  <label className="cloud-field__label" htmlFor="ob-jsonl">
                    标准 JSON / JSONL 题库内容
                  </label>
                  <textarea
                    id="ob-jsonl"
                    required
                    className="admin-textarea"
                    placeholder='{"t":"single","q":"...","o":["A","B"],"a":"A"}'
                    value={bankJsonl}
                    onChange={(e) => setBankJsonl(e.target.value)}
                  />
                </div>
                <button type="submit" className="btn-primary" disabled={busy}>
                  <Upload size={15} strokeWidth={2} aria-hidden="true" />
                  <span>发布到本校官方目录</span>
                </button>
              </form>
            )}

            {tab === "announcements" && (
              <form className="cloud-card" onSubmit={(e) => void handlePublishAnnouncement(e)}>
                <h2 className="cloud-card__title">发布 / 撤回全局公告</h2>
                <div className="cloud-field">
                  <label className="cloud-field__label" htmlFor="ann-title">
                    公告标题
                  </label>
                  <input
                    id="ann-title"
                    required
                    className="cloud-input"
                    value={annTitle}
                    onChange={(e) => setAnnTitle(e.target.value)}
                  />
                </div>
                <div className="cloud-field">
                  <label className="cloud-field__label" htmlFor="ann-sum">
                    公告正文摘要
                  </label>
                  <textarea
                    id="ann-sum"
                    required
                    className="admin-textarea"
                    value={annSummary}
                    onChange={(e) => setAnnSummary(e.target.value)}
                  />
                </div>
                <label className="cloud-card__subtitle" style={{ display: "flex", gap: 8 }}>
                  <input
                    type="checkbox"
                    checked={annActive}
                    onChange={(e) => setAnnActive(e.target.checked)}
                  />
                  <span>立即生效（取消勾选即撤回）</span>
                </label>
                <button type="submit" className="btn-primary" disabled={busy}>
                  <Megaphone size={15} strokeWidth={2} aria-hidden="true" />
                  <span>提交公告</span>
                </button>
              </form>
            )}

            {tab === "policy" && policy && (
              <section className="cloud-page">
                {globalUsage && (
                  <div className="cloud-card">
                    <div className="cloud-card__head">
                      <div>
                        <h2 className="cloud-card__title">
                          全站 6 项资源实时水位（周期 {globalUsage.period}）
                        </h2>
                        <p className="cloud-card__subtitle">
                          当前状态：{globalUsage.level.toUpperCase()}（80% 预警 · 95% 限流 · 100% 熔断，默认按平台额度{" "}
                          {Math.round(policy.budgetRatio * 100)}% 设安全预算）
                        </p>
                      </div>
                    </div>
                    <div className="admin-grid-3">
                      {RESOURCE_LABELS.map((item) => {
                        const rawVal = globalUsage.totals[item.key] ?? 0;
                        const pct = Math.min(
                          100,
                          Math.round((globalUsage.ratios[item.key] ?? 0) * 100)
                        );
                        return (
                          <div key={item.key} className="admin-metric">
                            <div className="admin-metric__row">
                              <span className="admin-metric__label">{item.label}</span>
                              <span className="admin-metric__value tabular">{pct}%</span>
                            </div>
                            <div className="cloud-meter">
                              <div
                                className={`cloud-meter__fill${pct >= 80 ? " cloud-meter__fill--critical" : ""}`}
                                style={{ width: `${pct}%` }}
                              />
                            </div>
                            <span className="cloud-list-row__meta tabular">
                              已用：{rawVal.toLocaleString()} {item.unit}
                            </span>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                )}

                <div className="cloud-card">
                  <div className="cloud-card__head">
                    <div>
                      <h2 className="cloud-card__title tabular">
                        额度与紧急停写策略（当前 v{policy.version}）
                      </h2>
                      <p className="cloud-card__subtitle">
                        紧急停写开启后所有上传立即暂停（管理员亦不可绕过），客户端保留本地队列。
                      </p>
                    </div>
                    <button
                      type="button"
                      className="btn-secondary"
                      disabled={busy}
                      onClick={() => void handleRollbackPolicy()}
                    >
                      <RotateCcw size={14} strokeWidth={2} aria-hidden="true" />
                      <span>回滚上一版</span>
                    </button>
                  </div>

                  <div className="admin-grid-3">
                    <div className="cloud-field">
                      <label className="cloud-field__label" htmlFor="pol-full">
                        普通账号每日完整同步次数
                      </label>
                      <input
                        id="pol-full"
                        type="number"
                        min={0}
                        max={50}
                        className="cloud-input"
                        value={policy.normalFullDaily}
                        onChange={(e) =>
                          setPolicy({ ...policy, normalFullDaily: Number(e.target.value) })
                        }
                      />
                    </div>
                    <div className="cloud-field">
                      <label className="cloud-field__label" htmlFor="pol-prog">
                        普通账号每日学习进度次数
                      </label>
                      <input
                        id="pol-prog"
                        type="number"
                        min={0}
                        max={100}
                        className="cloud-input"
                        value={policy.normalProgressDaily}
                        onChange={(e) =>
                          setPolicy({ ...policy, normalProgressDaily: Number(e.target.value) })
                        }
                      />
                    </div>
                    <div className="cloud-field">
                      <label className="cloud-field__label" htmlFor="pol-ret">
                        历史恢复点保留个数（1–3）
                      </label>
                      <input
                        id="pol-ret"
                        type="number"
                        min={1}
                        max={3}
                        className="cloud-input"
                        value={policy.backupRetentionCount}
                        onChange={(e) =>
                          setPolicy({ ...policy, backupRetentionCount: Number(e.target.value) })
                        }
                      />
                    </div>
                  </div>

                  <div className="cloud-actions">
                    <button
                      type="button"
                      className="btn-primary"
                      disabled={busy}
                      onClick={() =>
                        void handleSavePolicy({
                          normalFullDaily: policy.normalFullDaily,
                          normalProgressDaily: policy.normalProgressDaily,
                          backupRetentionCount: policy.backupRetentionCount,
                        })
                      }
                    >
                      保存额度策略
                    </button>
                    <button
                      type="button"
                      className="cloud-btn-critical"
                      disabled={busy}
                      onClick={() => void handleSavePolicy({ writePaused: !policy.writePaused })}
                    >
                      <ShieldAlert size={15} strokeWidth={2} aria-hidden="true" />
                      <span>{policy.writePaused ? "解除紧急停写" : "立即开启紧急停写"}</span>
                    </button>
                  </div>
                </div>

                {auditLogs.length > 0 && (
                  <div className="cloud-card cloud-card--flush">
                    <div className="cloud-list-row">
                      <h2 className="cloud-card__title">最近管理审计日志</h2>
                    </div>
                    {auditLogs.slice(0, 20).map((log) => (
                      <div key={log.logId} className="cloud-list-row">
                        <div className="cloud-list-row__body">
                          <span className="cloud-list-row__title">
                            {log.action} · {log.target}
                          </span>
                          <span className="cloud-list-row__meta tabular">
                            操作人：{log.operatorId} · {log.createdAt.replace("T", " ").slice(0, 19)}
                          </span>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </section>
            )}
          </>
        )}
      </div>
    </div>
  );
}
