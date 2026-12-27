import { AdminMfaSetup } from "./AdminMfaSetup";
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent,
} from "react";
import { Account } from "appwrite";
import { CircleAlert, Loader2, LogOut } from "lucide-react";
import { createAppwriteClient } from "../../lib/appwrite";
import type { ApiResponse } from "../../platform/contracts";
import { SCHOOL_MANIFEST } from "../../platform/schoolConfig";
import { EmptyStateCard } from "../../shared/EmptyStateCard";
import {
  FloatingNotice,
  type FloatingNoticeTone,
} from "../../shared/FloatingNotice";
import { InlineSyncProgress } from "../../shared/InlineSyncProgress";
import { copyTextToClipboard } from "../system/api";
import {
  AdminAnnouncementsPanel,
  type AnnouncementAdminView,
  type AnnouncementMutationInput,
} from "../announcements";
import { AdminBankPanel } from "./AdminBankPanel";
import { AdminInvitesPanel } from "./AdminInvitesPanel";
import { AdminLoginCard } from "./AdminLoginCard";
import { AdminPolicyPanel } from "./AdminPolicyPanel";
import { encodeOfficialBankPayload } from "./officialBankPayload";
import type {
  AdminActionOutcome,
  AdminConnection,
  AdminDiffOutcome,
  AdminTab,
  AuditLogItem,
  CatalogDiffPreview,
  CatalogItemView,
  CreateInviteInput,
  GlobalUsageSummary,
  InviteItem,
  PublishBankInput,
  QuotaPolicy,
  QuotaPolicyPatch,
} from "./types";
import "../cloud/cloud.css";
import "../sync-center/syncCenter.css";
import "./admin.css";

const TABS: ReadonlyArray<{ id: AdminTab; label: string }> = [
  { id: "invites", label: "邀请码" },
  { id: "banks", label: "官方题库" },
  { id: "announcements", label: "公告" },
  { id: "policy", label: "额度与用量" },
];

const TAB_ORDER: readonly AdminTab[] = TABS.map((item) => item.id);

export function AdminPortalPage() {
  const [connection, setConnection] = useState<AdminConnection>({
    endpoint:
      SCHOOL_MANIFEST.cloud.appwriteEndpoint || "https://sgp.cloud.appwrite.io/v1",
    projectId:
      SCHOOL_MANIFEST.cloud.appwriteProjectId || "6b2b3c4b000b0a7ae457",
    coreApiUrl: SCHOOL_MANIFEST.cloud.coreApiUrl || "",
  });

  const [setupEmail, setSetupEmail] = useState("");
  const [authenticated, setAuthenticated] = useState(false);
  const [adminEmail, setAdminEmail] = useState("");
  const [tab, setTab] = useState<AdminTab>("invites");
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(false);
  const section = tab;
  const [loadedSection, setLoadedSection] = useState<typeof section | null>(null);
  const requestId = useRef(0);
  const pendingJwt = useRef<Promise<string> | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [notice, setNotice] = useState<{
    message: string;
    tone: FloatingNoticeTone;
  } | null>(null);

  const [invites, setInvites] = useState<InviteItem[]>([]);
  const [generatedCodes, setGeneratedCodes] = useState<string[]>([]);
  const [policy, setPolicy] = useState<QuotaPolicy | null>(null);
  const [globalUsage, setGlobalUsage] = useState<GlobalUsageSummary | null>(null);
  const [auditLogs, setAuditLogs] = useState<AuditLogItem[]>([]);
  const [catalogItems, setCatalogItems] = useState<CatalogItemView[]>([]);
  const [announcements, setAnnouncements] = useState<AnnouncementAdminView[]>([]);
  const [announcementsTotal, setAnnouncementsTotal] = useState(0);
  const [announcementsNextCursor, setAnnouncementsNextCursor] = useState<string | null>(null);
  const [loadingMoreAnnouncements, setLoadingMoreAnnouncements] = useState(false);

  useEffect(() => {
    if (typeof document === "undefined") return;
    const previous = document.title;
    document.title = `${SCHOOL_MANIFEST.appName} 管理后台`;
    return () => {
      document.title = previous;
    };
  }, []);

  const adminFetch = useCallback(
    async <T,>(
      method: string,
      path: string,
      body?: unknown
    ): Promise<ApiResponse<T>> => {
      const base = connection.coreApiUrl.trim().replace(/\/+$/, "");
      if (!base) {
        return {
          ok: false,
          code: "VALIDATION_ERROR",
          message: "还没有填写后台接口地址，请展开「高级设置」补全",
          data: null,
        };
      }
      try {
        // 额度和审计同时加载时共享一次 JWT 请求，完成后不留存令牌。
        if (!pendingJwt.current) {
          const client = createAppwriteClient(connection.endpoint, connection.projectId);
          const pending = new Account(client).createJWT().then(result => result.jwt).finally(() => {
            if (pendingJwt.current === pending) pendingJwt.current = null;
          });
          pendingJwt.current = pending;
        }
        const jwt = await pendingJwt.current;
        const resp = await fetch(`${base}${path}`, {
          method,
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${jwt}`,
          },
          body: body !== undefined ? JSON.stringify(body) : undefined,
        });
        const json = (await resp.json().catch(() => null)) as ApiResponse<T> | null;
        return (
          json ?? {
            ok: false,
            code: "INTERNAL_ERROR",
            message: `服务器返回异常（HTTP ${resp.status}）`,
            data: null,
          }
        );
      } catch (err) {
        if ((err as { code?: number }).code === 401) {
          return { ok: false, code: "SESSION_EXPIRED", message: "请重新登录并完成验证", data: null };
        }
        return {
          ok: false,
          code: "INTERNAL_ERROR",
          message:
            err instanceof Error
              ? err.message
              : "请求失败，请检查网络后重试",
          data: null,
        };
      }
    },
    [connection]
  );

  const loadAdminData = useCallback(
    async (notifyOnError = true) => {
      const id = ++requestId.current;
      setLoading(true);
      try {
        const [invRes, polRes, audRes, catRes, annRes] = await Promise.all([
          section === "invites"
            ? adminFetch<InviteItem[]>("GET", `/admin/invites?schoolId=${SCHOOL_MANIFEST.schoolId}`) : null,
          section === "policy"
            ? adminFetch<{ active: QuotaPolicy; globalUsage: GlobalUsageSummary }>("GET", "/admin/policy") : null,
          section === "policy" ? adminFetch<AuditLogItem[]>("GET", "/admin/audit-logs") : null,
          section === "banks"
            ? adminFetch<CatalogItemView[]>(
                "GET",
                `/admin/catalog?schoolId=${SCHOOL_MANIFEST.schoolId}&kind=official_bank`
              )
            : null,
          section === "announcements"
            ? adminFetch<{
                schoolId: string;
                items: AnnouncementAdminView[];
                nextCursor: string | null;
                total: number;
              }>("GET", `/admin/announcements?schoolId=${SCHOOL_MANIFEST.schoolId}&limit=50`)
            : null,
        ]);
        if (id !== requestId.current) return;
        const results = [invRes, polRes, audRes, catRes, annRes];
        const accessBlocked = results.find(
          (res) =>
            res && !res.ok &&
            (res.code === "FORBIDDEN" ||
              res.code === "MFA_REQUIRED" ||
              res.code === "UNAUTHENTICATED" ||
              res.code === "SESSION_EXPIRED")
        );
        if (accessBlocked) {
          if (accessBlocked.code === "MFA_REQUIRED") setSetupEmail(adminEmail);
          setAuthenticated(false);
          setAdminEmail("");
          setInvites([]);
          setGeneratedCodes([]);
          setPolicy(null);
          setGlobalUsage(null);
          setAuditLogs([]);
          setCatalogItems([]);
          setAnnouncements([]);
          setAnnouncementsTotal(0);
          setAnnouncementsNextCursor(null);
          setLoadError(null);
          setLoadedSection(null);
          if (accessBlocked.code === "MFA_REQUIRED") {
            setNotice(null);
            return;
          }
          setNotice({
            message:
              accessBlocked.code === "FORBIDDEN"
                ? "当前账号没有管理员权限，请切换账号"
                : "登录已过期，请重新登录",
            tone: "error",
          });
          return;
        }
        if (invRes?.ok && invRes.data) setInvites(invRes.data);
        if (polRes?.ok && polRes.data) {
          setPolicy(polRes.data.active);
          setGlobalUsage(polRes.data.globalUsage);
        }
        if (audRes?.ok && audRes.data) setAuditLogs(audRes.data);
        if (catRes?.ok && catRes.data) setCatalogItems(catRes.data);
        if (annRes?.ok && annRes.data) {
          setAnnouncements(annRes.data.items);
          setAnnouncementsTotal(annRes.data.total);
          setAnnouncementsNextCursor(annRes.data.nextCursor);
        }
        const firstError = results.find(res => res && !res.ok)?.message ?? null;
        setLoadedSection(section);
        setLoadError(firstError);
        if (firstError && notifyOnError) {
          setNotice({ message: firstError, tone: "error" });
        }
      } finally {
        if (id === requestId.current) setLoading(false);
      }
    },
    [adminFetch, adminEmail, section]
  );

  useEffect(() => {
    if (!authenticated) return;
    void loadAdminData();
    return () => { requestId.current++; };
  }, [authenticated, loadAdminData]);

  const handleAuthenticated = (email: string) => {
    setSetupEmail("");
    setAdminEmail(email);
    setAuthenticated(true);
    setLoadedSection(null);
    setLoadError(null);
    setNotice({ message: "登录成功", tone: "info" });
  };

  const handleSignOut = async () => {
    requestId.current++;
    pendingJwt.current = null;
    try {
      const client = createAppwriteClient(
        connection.endpoint,
        connection.projectId
      );
      await new Account(client).deleteSession({ sessionId: "current" });
    } catch {
      void 0;
    }
    setSetupEmail("");
    setAuthenticated(false);
    setAdminEmail("");
    setInvites([]);
    setGeneratedCodes([]);
    setPolicy(null);
    setGlobalUsage(null);
    setAuditLogs([]);
    setCatalogItems([]);
    setAnnouncements([]);
    setAnnouncementsTotal(0);
    setAnnouncementsNextCursor(null);
    setLoadError(null);
    setLoadedSection(null);
    setTab("invites");
    setNotice({ message: "已退出登录", tone: "info" });
  };

  const handleCopy = useCallback(
    async (text: string, successMessage: string) => {
      const copied = await copyTextToClipboard(text);
      setNotice(
        copied
          ? { message: successMessage, tone: "info" }
          : { message: "复制失败，请手动选中后复制", tone: "error" }
      );
    },
    []
  );

  const handleCreateInvites = async (
    input: CreateInviteInput
  ): Promise<AdminActionOutcome> => {
    setBusy(true);
    try {
      const res = await adminFetch<{ codes: Array<{ code: string }> }>(
        "POST",
        "/admin/invites",
        {
          schoolId: SCHOOL_MANIFEST.schoolId,
          count: input.count,
          maxUses: input.maxUses,
          expiresInDays: input.expiresInDays,
          prefix: SCHOOL_MANIFEST.schoolId.slice(0, 4).toUpperCase(),
          note: input.note,
        }
      );
      if (res.ok && res.data) {
        setGeneratedCodes(res.data.codes.map((code) => code.code));
        setNotice({
          message: res.message || `已生成 ${input.count} 个邀请码`,
          tone: "info",
        });
        await loadAdminData(false);
        return { ok: true, message: res.message };
      }
      return {
        ok: false,
        message: res.message || "生成失败，请稍后重试",
      };
    } finally {
      setBusy(false);
    }
  };

  const handleRevokeInvite = async (
    codeHash: string
  ): Promise<AdminActionOutcome> => {
    setBusy(true);
    try {
      const res = await adminFetch("DELETE", `/admin/invites/${codeHash}`);
      if (res.ok) {
        setNotice({ message: res.message || "邀请码已作废", tone: "info" });
        await loadAdminData(false);
      }
      return {
        ok: res.ok,
        message: res.message || "作废失败，请稍后重试",
      };
    } finally {
      setBusy(false);
    }
  };

  const handleDiffOfficialBank = async (
    input: PublishBankInput,
    itemId: string
  ): Promise<AdminDiffOutcome> => {
    setBusy(true);
    try {
      const body: Record<string, unknown> = {
        schoolId: SCHOOL_MANIFEST.schoolId,
        title: input.title,
        summary: input.summary,
        externalUrl: input.externalUrl ?? null,
      };
      if (input.content) {
        try {
          body.payloadGzipBase64 = await encodeOfficialBankPayload(input.content);
        } catch (error) {
          return {
            ok: false,
            message:
              error instanceof Error
                ? error.message
                : "题库压缩失败，请检查浏览器兼容性后重试",
          };
        }
      }
      const res = await adminFetch<CatalogDiffPreview>(
        "POST",
        `/admin/catalog/${encodeURIComponent(itemId)}/diff`,
        body
      );
      if (res.ok && res.data) {
        return { ok: true, message: res.message || "已完成变更对比", data: res.data };
      }
      return {
        ok: false,
        message: res.message || "变更对比失败，请确认后台服务已更新至最新版本",
      };
    } finally {
      setBusy(false);
    }
  };

  const handlePublishOfficialBank = async (
    input: PublishBankInput,
    itemId?: string
  ): Promise<AdminActionOutcome> => {
    setBusy(true);
    try {
      const existing = itemId
        ? catalogItems.find((item) => item.itemId === itemId) ?? null
        : null;
      const body: Record<string, unknown> = {
        schoolId: SCHOOL_MANIFEST.schoolId,
        kind: "official_bank",
        title: input.title,
        summary: input.summary,
        active: existing ? existing.active : true,
        externalUrl: input.externalUrl ?? null,
      };
      if (itemId) body.itemId = itemId;
      if (input.content) {
        try {
          body.payloadGzipBase64 = await encodeOfficialBankPayload(input.content);
        } catch (error) {
          return {
            ok: false,
            message:
              error instanceof Error
                ? error.message
                : "题库压缩失败，请检查浏览器兼容性后重试",
          };
        }
      }
      const res = await adminFetch("POST", "/admin/catalog", body);
      if (res.ok) {
        setNotice({ message: res.message || "题库已保存", tone: "info" });
        await loadAdminData(false);
      }
      return {
        ok: res.ok,
        message: res.message || "保存失败，请稍后重试",
      };
    } finally {
      setBusy(false);
    }
  };

  const handleMutateAnnouncement = async (
    input: AnnouncementMutationInput
  ): Promise<ApiResponse<AnnouncementAdminView | null>> => {
    setBusy(true);
    try {
      const res = await adminFetch<AnnouncementAdminView | null>(
        "POST",
        "/admin/announcements",
        input
      );
      if (res.ok) {
        setNotice({ message: res.message || "公告已更新", tone: "info" });
        await loadAdminData(false);
      }
      return res;
    } finally {
      setBusy(false);
    }
  };

  const handleLoadMoreAnnouncements = async () => {
    if (!announcementsNextCursor || loadingMoreAnnouncements || busy) return;
    setLoadingMoreAnnouncements(true);
    try {
      const res = await adminFetch<{
        schoolId: string;
        items: AnnouncementAdminView[];
        nextCursor: string | null;
        total: number;
      }>(
        "GET",
        `/admin/announcements?schoolId=${SCHOOL_MANIFEST.schoolId}&limit=50&cursor=${encodeURIComponent(announcementsNextCursor)}`
      );
      if (res.ok && res.data) {
        setAnnouncements((prev) => {
          const seen = new Set(prev.map((item) => item.id));
          return [...prev, ...res.data!.items.filter((item) => !seen.has(item.id))];
        });
        setAnnouncementsTotal(res.data.total);
        setAnnouncementsNextCursor(res.data.nextCursor);
      } else {
        setNotice({ message: res.message || "加载更多公告失败", tone: "error" });
      }
    } finally {
      setLoadingMoreAnnouncements(false);
    }
  };

  const handleToggleCatalogActive = async (
    itemId: string,
    active: boolean
  ): Promise<AdminActionOutcome> => {
    setBusy(true);
    try {
      const res = await adminFetch(
        "POST",
        `/admin/catalog/${encodeURIComponent(itemId)}/active`,
        { active }
      );
      if (res.ok) {
        setNotice({
          message: res.message || (active ? "已重新上架" : "已下架"),
          tone: "info",
        });
        await loadAdminData(false);
        return { ok: true, message: res.message };
      }
      setNotice({
        message: res.message || "操作失败，请稍后重试",
        tone: "error",
      });
      return { ok: false, message: res.message || "操作失败，请稍后重试" };
    } finally {
      setBusy(false);
    }
  };

  const handleSavePolicy = async (
    patch: QuotaPolicyPatch
  ): Promise<AdminActionOutcome> => {
    setBusy(true);
    try {
      const res = await adminFetch<QuotaPolicy>("PUT", "/admin/policy", patch);
      if (res.ok && res.data) {
        setPolicy(res.data);
        const successMessage =
          patch.writePaused === true
            ? "已暂停所有上传"
            : patch.writePaused === false
              ? "已恢复上传"
              : "额度已保存";
        setNotice({ message: successMessage, tone: "info" });
        await loadAdminData(false);
        return { ok: true, message: successMessage };
      }
      return {
        ok: false,
        message: res.message || "保存失败，请稍后重试",
      };
    } finally {
      setBusy(false);
    }
  };

  const handleRollbackPolicy = async (): Promise<AdminActionOutcome> => {
    setBusy(true);
    try {
      const res = await adminFetch<QuotaPolicy>(
        "POST",
        "/admin/policy/rollback"
      );
      if (res.ok) {
        setNotice({ message: "已恢复到上一版额度", tone: "info" });
        await loadAdminData(false);
        return { ok: true, message: "已恢复到上一版额度" };
      }
      return {
        ok: false,
        message: res.message || "恢复失败，请稍后重试",
      };
    } finally {
      setBusy(false);
    }
  };

  const handleTabKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (busy) return;
    const currentIndex = TAB_ORDER.indexOf(tab);
    let nextIndex = -1;
    if (event.key === "ArrowRight") {
      nextIndex = (currentIndex + 1) % TAB_ORDER.length;
    } else if (event.key === "ArrowLeft") {
      nextIndex = (currentIndex - 1 + TAB_ORDER.length) % TAB_ORDER.length;
    } else if (event.key === "Home") {
      nextIndex = 0;
    } else if (event.key === "End") {
      nextIndex = TAB_ORDER.length - 1;
    }
    if (nextIndex < 0) return;
    event.preventDefault();
    const nextTab = TAB_ORDER[nextIndex];
    setTab(nextTab);
    if (typeof document !== "undefined") {
      document.getElementById(`admin-tab-${nextTab}`)?.focus();
    }
  };

  const hasData =
    section === "invites"
      ? invites.length > 0 || generatedCodes.length > 0
      : section === "banks"
        ? catalogItems.length > 0
        : section === "announcements"
          ? announcements.length > 0
          : policy !== null;
  const loadedOnce = loadedSection === section;
  const showInitialLoading = authenticated && !loadedOnce;
  const showLoadError = authenticated && loadedOnce && Boolean(loadError) && !hasData;

  return (
    <div className={`admin-shell${authenticated ? "" : " admin-shell--auth"}`}>
      <div
        className={`admin-container${
          authenticated ? "" : " admin-container--narrow"
        }`}
      >
        <header className="admin-header">
          <div className="admin-header__lead">
            <h1 className="admin-header__title">
              {SCHOOL_MANIFEST.appName} 管理后台
            </h1>
            <p className="admin-header__sub">
              {SCHOOL_MANIFEST.schoolName} · 仅管理员可进入
            </p>
          </div>
          <div className="admin-header__actions">
            {authenticated && adminEmail && (
              <span className="admin-header__who" title={adminEmail}>
                {adminEmail}
              </span>
            )}
            <a className="subpage-topbar__action admin-header__link" href="/">
              返回题库
            </a>
            {authenticated && (
              <button
                type="button"
                className="subpage-topbar__action"
                disabled={busy}
                onClick={() => void handleSignOut()}
              >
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

        {setupEmail ? (
          <AdminMfaSetup connection={connection} email={setupEmail}
            onEnabled={() => handleAuthenticated(setupEmail)} onExit={handleSignOut} />
        ) : !authenticated ? (
          <AdminLoginCard
            connection={connection}
            onConnectionChange={setConnection}
            onAuthenticated={handleAuthenticated}
            onNotice={(message, tone) => setNotice({ message, tone })}
          />
        ) : (
          <>
            <div
              className="admin-tabs"
              role="tablist"
              aria-label="管理模块"
              onKeyDown={handleTabKeyDown}
            >
              {TABS.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  role="tab"
                  id={`admin-tab-${item.id}`}
                  aria-selected={tab === item.id}
                  aria-controls={`admin-panel-${item.id}`}
                  tabIndex={tab === item.id ? 0 : -1}
                  className={`admin-tabs__item${
                    tab === item.id ? " is-active" : ""
                  }`}
                  disabled={busy}
                  onClick={() => setTab(item.id)}
                >
                  {item.label}
                </button>
              ))}
            </div>

            {showInitialLoading ? (
              <EmptyStateCard
                busy
                icon={
                  <Loader2
                    size={17}
                    strokeWidth={1.8}
                    className="admin-spin"
                    aria-hidden="true"
                  />
                }
                title="正在读取后台数据"
                description="稍等片刻…"
              />
            ) : showLoadError ? (
              <EmptyStateCard
                tone="error"
                role="alert"
                icon={<CircleAlert size={17} strokeWidth={1.8} />}
                title="读取后台数据失败"
                description={loadError ?? ""}
                actions={[
                  {
                    label: "重试",
                    onClick: () => void loadAdminData(),
                  },
                ]}
              />
            ) : (
              <>
                {loading && (
                  <InlineSyncProgress
                    message="正在刷新后台数据"
                    testId="admin-refresh-progress"
                  />
                )}
                {tab === "invites" && (
                  <AdminInvitesPanel
                    invites={invites}
                    generatedCodes={generatedCodes}
                    busy={busy || loading}
                    error={loadError}
                    onRetry={() => void loadAdminData()}
                    onCreate={handleCreateInvites}
                    onRevoke={handleRevokeInvite}
                    onCopy={(text, successMessage) =>
                      void handleCopy(text, successMessage)
                    }
                    onDismissCodes={() => setGeneratedCodes([])}
                  />
                )}
                {tab === "banks" && (
                  <AdminBankPanel
                    banks={catalogItems.filter((item) => item.kind === "official_bank")}
                    busy={busy || loading}
                    error={loadError}
                    onRetry={() => void loadAdminData()}
                    onDiff={handleDiffOfficialBank}
                    onPublish={handlePublishOfficialBank}
                    onToggleActive={handleToggleCatalogActive}
                  />
                )}
                {tab === "announcements" && (
                  <AdminAnnouncementsPanel
                    announcements={announcements}
                    total={announcementsTotal}
                    hasMore={Boolean(announcementsNextCursor)}
                    loadingMore={loadingMoreAnnouncements}
                    busy={busy || loading}
                    error={loadError}
                    onRetry={() => void loadAdminData()}
                    onLoadMore={() => void handleLoadMoreAnnouncements()}
                    onMutate={handleMutateAnnouncement}
                  />
                )}
                {tab === "policy" && (
                  <AdminPolicyPanel
                    policy={policy}
                    usage={globalUsage}
                    auditLogs={auditLogs}
                    busy={busy || loading}
                    error={loadError}
                    onRetry={() => void loadAdminData()}
                    onSavePolicy={handleSavePolicy}
                    onRollback={handleRollbackPolicy}
                  />
                )}
              </>
            )}
          </>
        )}
      </div>
    </div>
  );
}
