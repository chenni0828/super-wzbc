import { useCallback, useEffect, useState } from "react";
import { Oauth2, type Models } from "appwrite";
import { ShieldCheck, ShieldOff } from "lucide-react";
import { SCHOOL_MANIFEST } from "../../platform/schoolConfig";
import { ensureOAuthWebSession } from "../../platform/webBackend";
import { FloatingNotice, type FloatingNoticeTone } from "../../shared/FloatingNotice";
import { createAppwriteClient } from "../../lib/appwrite";
import { CloudAccountPage } from "./CloudAccountPage";
import { getMcpGrants, updateMcpGrants } from "./api";
import "./cloud.css";
import "../admin/admin.css";

const SCOPE_LABELS: Record<string, { title: string; desc: string }> = {
  "study:read": {
    title: "题库复习计划与错题摘要（只读）",
    desc: "允许 AI 查询今日复习计划、薄弱章节与错题摘要",
  },
  "schedule:read": {
    title: "已同步课表副本（只读）",
    desc: "允许 AI 查询已上传云端的脱敏课表，不含教务凭证",
  },
  "exams:read": {
    title: "已同步考试安排（只读）",
    desc: "允许 AI 查询已同步的考试时间与地点",
  },
  "tasks:read": {
    title: "已同步学习通待办（只读）",
    desc: "允许 AI 查询待办标题与截止时间，永久排除登录链接",
  },
  "countdowns:read": {
    title: "个人倒计时（只读）",
    desc: "允许 AI 查询已保存的关键日期倒计时",
  },
};

const MCP_SCOPES = Object.keys(SCOPE_LABELS);
const IDENTITY_SCOPES = new Set(["openid", "email", "profile", "phone"]);

export function OAuthConsentPage() {
  const params =
    typeof window !== "undefined" ? new URLSearchParams(window.location.search) : new URLSearchParams();
  const grantId = params.get("grant_id") || params.get("grantId") || "";
  const [grant, setGrant] = useState<Models.Oauth2Grant | null>(null);
  const [selected, setSelected] = useState<Record<string, boolean>>({});
  const [busy, setBusy] = useState(false);
  const [authPhase, setAuthPhase] = useState<"checking" | "unauthenticated" | "ready" | "error">(
    grantId ? "checking" : "ready"
  );
  const [loading, setLoading] = useState(Boolean(grantId));
  const [notice, setNotice] = useState<{ message: string; tone: FloatingNoticeTone } | null>(
    grantId ? null : { message: "授权请求缺少 grant_id，请从 AI 客户端重新发起授权", tone: "error" }
  );

  const initConsent = useCallback(async () => {
    if (!grantId) return;
    setAuthPhase("checking");
    setLoading(true);
    setNotice(null);
    const session = await ensureOAuthWebSession();
    if (!session.ok) {
      setLoading(false);
      if (session.reason === "unauthenticated") {
        setAuthPhase("unauthenticated");
        return;
      }
      setAuthPhase("error");
      setNotice({
        message: session.message || "暂时无法校验云账号登录状态，请稍后重试",
        tone: "error",
      });
      return;
    }
    setAuthPhase("ready");
    try {
      const oauth2 = new Oauth2(createAppwriteClient());
      const result = await oauth2.getGrant({ grantId });
      setGrant(result);
      const initial: Record<string, boolean> = {};
      for (const scope of MCP_SCOPES) {
        initial[scope] = result.scopes.includes(scope);
      }
      setSelected(initial);
    } catch (error) {
      setNotice({
        message: `读取授权请求失败：${error instanceof Error ? error.message : String(error)}`,
        tone: "error",
      });
    } finally {
      setLoading(false);
    }
  }, [grantId]);

  useEffect(() => {
    if (!grantId) return;
    void initConsent();
    const onWebLogin = () => {
      void initConsent();
    };
    window.addEventListener("web-login", onWebLogin);
    return () => {
      window.removeEventListener("web-login", onWebLogin);
    };
  }, [grantId, initConsent]);

  const handleApprove = async () => {
    if (!grant) return;
    setBusy(true);
    let prevGrant: {
      allowStudy: boolean;
      allowSchedule: boolean;
      allowExams: boolean;
      allowTasks: boolean;
      allowCountdowns: boolean;
    } | null = null;
    let grantUpdated = false;
    try {
      const requestedMcpScopes = grant.scopes.filter((scope) => MCP_SCOPES.includes(scope));
      const identityScopes = grant.scopes.filter((scope) => IDENTITY_SCOPES.has(scope));
      const unsupportedScopes = grant.scopes.filter(
        (scope) => !MCP_SCOPES.includes(scope) && !IDENTITY_SCOPES.has(scope)
      );
      if (unsupportedScopes.length > 0) {
        setNotice({
          message: `授权请求包含本页面不支持的权限：${unsupportedScopes.join("、")}，请拒绝后联系管理员核对 MCP 配置`,
          tone: "error",
        });
        return;
      }
      const approvedMcpScopes = requestedMcpScopes.filter((scope) => selected[scope]);
      if (approvedMcpScopes.length === 0) {
        setNotice({
          message: "请至少保留一项 MCP 只读权限；如不希望授权，请点击“拒绝授权”",
          tone: "error",
        });
        return;
      }
      const prevRes = await getMcpGrants();
      if (prevRes.ok && prevRes.data) {
        prevGrant = {
          allowStudy: prevRes.data.allowStudy,
          allowSchedule: prevRes.data.allowSchedule,
          allowExams: prevRes.data.allowExams,
          allowTasks: prevRes.data.allowTasks,
          allowCountdowns: prevRes.data.allowCountdowns,
        };
      }
      const res = await updateMcpGrants({
        ...(selected["study:read"] ? { allowStudy: true } : {}),
        ...(selected["schedule:read"] ? { allowSchedule: true } : {}),
        ...(selected["exams:read"] ? { allowExams: true } : {}),
        ...(selected["tasks:read"] ? { allowTasks: true } : {}),
        ...(selected["countdowns:read"] ? { allowCountdowns: true } : {}),
      });
      if (!res.ok) {
        setNotice({ message: res.message, tone: "error" });
        return;
      }
      grantUpdated = true;
      const approvedScope = [...identityScopes, ...approvedMcpScopes].join(" ");
      const approved = await new Oauth2(createAppwriteClient()).approve({
        grantId: grant.$id,
        scope: approvedScope,
      });
      window.location.assign(approved.redirectUrl);
    } catch (error) {
      let rollbackNote = "";
      if (grantUpdated && prevGrant) {
        const rb = await updateMcpGrants(prevGrant).catch(() => null);
        rollbackNote = rb?.ok ? "（已自动回滚 MCP 权限开关）" : "（回滚权限开关失败，请在个人中心核对 MCP 授权）";
      }
      setNotice({
        message: `确认授权失败：${error instanceof Error ? error.message : String(error)}${rollbackNote}`,
        tone: "error",
      });
    } finally {
      setBusy(false);
    }
  };

  const handleDeny = async () => {
    if (!grant) return;
    setBusy(true);
    try {
      const rejected = await new Oauth2(createAppwriteClient()).reject({
        grantId: grant.$id,
      });
      window.location.assign(rejected.redirectUrl);
    } catch (error) {
      setNotice({
        message: `拒绝授权失败：${error instanceof Error ? error.message : String(error)}`,
        tone: "error",
      });
    } finally {
      setBusy(false);
    }
  };

  const requestedMcpScopes = grant
    ? grant.scopes.filter((scope) => MCP_SCOPES.includes(scope))
    : [];

  return (
    <div className="admin-shell">
      <div className="admin-container" style={{ maxWidth: 560 }}>
        <header className="admin-header">
          <div>
            <h1 className="admin-header__title">AI 助手 MCP 只读授权确认</h1>
            <p className="admin-header__sub">
              {SCHOOL_MANIFEST.appName}（{SCHOOL_MANIFEST.schoolName}）
              {grant ? ` · 客户端：${grant.appId}` : ""}
            </p>
          </div>
        </header>

        <FloatingNotice
          message={notice?.message ?? null}
          tone={notice?.tone ?? "info"}
          onClose={() => setNotice(null)}
        />

        <section className="cloud-card">
          {authPhase === "unauthenticated" ? (
            <>
              <p className="cloud-card__subtitle">
                请先登录您的 {SCHOOL_MANIFEST.appName} 云账号，登录成功后将自动继续本次 AI MCP 授权确认。
              </p>
              <CloudAccountPage webEntry />
            </>
          ) : authPhase === "error" ? (
            <div className="cloud-actions">
              <button
                type="button"
                className="btn-secondary"
                onClick={() => void initConsent()}
              >
                重新验证登录状态
              </button>
            </div>
          ) : loading ? (
            <p className="cloud-card__subtitle">
              {authPhase === "checking" ? "正在验证云账号登录状态…" : "正在读取 Appwrite 授权请求…"}
            </p>
          ) : !grant ? (
            <p className="cloud-card__subtitle">当前授权请求无效或已过期，请返回 AI 客户端重新授权。</p>
          ) : (
            <>
              <p className="cloud-card__subtitle">
                第三方 AI 客户端请求只读访问以下数据。校园类权限可在本次请求范围内逐项确认；授权后可随时在“个人中心 → AI MCP 授权”立即撤销。
              </p>

              <div className="cloud-warning-strip">
                <strong>安全边界：</strong>
                授权不包含教务/学习通登录态、密码、Cookie、房间号、充值流水或修改权限。回调地址仅由 Appwrite 授权服务器返回，页面不会信任 URL 中的任意跳转地址。
              </div>

              <div className="cloud-list-row">
                <div className="cloud-list-row__body">
                  <span className="cloud-list-row__title">授权目标资源</span>
                  <span className="cloud-list-row__meta">
                    {grant.resources.length > 0 ? grant.resources.join("、") : "未指定资源（Appwrite 将拒绝签发访问令牌）"}
                  </span>
                </div>
              </div>

              <div className="cloud-card cloud-card--flush">
                {requestedMcpScopes.length === 0 ? (
                  <div className="cloud-list-row">
                    <div className="cloud-list-row__body">
                      <span className="cloud-list-row__title">没有请求 SuperWZBC MCP 只读权限</span>
                      <span className="cloud-list-row__meta">请检查客户端请求的 scope 是否匹配 MCP 服务配置</span>
                    </div>
                  </div>
                ) : (
                  requestedMcpScopes.map((scopeKey) => {
                    const meta = SCOPE_LABELS[scopeKey];
                    return (
                      <div key={scopeKey} className="cloud-list-row">
                        <div className="cloud-list-row__body">
                          <span className="cloud-list-row__title">{meta.title}</span>
                          <span className="cloud-list-row__meta">{meta.desc}</span>
                        </div>
                        <button
                          type="button"
                          role="switch"
                          aria-checked={Boolean(selected[scopeKey])}
                          aria-label={meta.title}
                          className="sync-switch"
                          disabled={busy}
                          onClick={() =>
                            setSelected((prev) => ({ ...prev, [scopeKey]: !prev[scopeKey] }))
                          }
                        >
                          <span className="sync-switch__thumb" />
                        </button>
                      </div>
                    );
                  })
                )}
              </div>

              <div className="cloud-actions">
                <button
                  type="button"
                  className="btn-primary"
                  disabled={
                    busy ||
                    requestedMcpScopes.length === 0 ||
                    !requestedMcpScopes.some((scope) => selected[scope])
                  }
                  onClick={() => void handleApprove()}
                >
                  <ShieldCheck size={15} strokeWidth={2} aria-hidden="true" />
                  <span>{busy ? "提交中…" : "确认只读授权"}</span>
                </button>
                <button
                  type="button"
                  className="btn-secondary"
                  disabled={busy}
                  onClick={() => void handleDeny()}
                >
                  <ShieldOff size={15} strokeWidth={2} aria-hidden="true" />
                  <span>拒绝</span>
                </button>
              </div>
            </>
          )}
        </section>
      </div>
    </div>
  );
}
