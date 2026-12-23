import { useState } from "react";
import { ShieldCheck, ShieldOff } from "lucide-react";
import { SCHOOL_MANIFEST } from "../../platform/schoolConfig";
import { FloatingNotice, type FloatingNoticeTone } from "../../shared/FloatingNotice";
import { updateMcpGrants } from "./api";
import "./cloud.css";
import "../admin/admin.css";

const SCOPE_LABELS: Record<string, { title: string; desc: string }> = {
  "mcp:study.read": {
    title: "题库复习计划与错题摘要（只读）",
    desc: "允许 AI 查询今日复习计划、薄弱章节与错题摘要",
  },
  "mcp:schedule.read": {
    title: "已同步课表副本（只读）",
    desc: "允许 AI 查询已上传云端的脱敏课表，不含教务凭证",
  },
  "mcp:exams.read": {
    title: "已同步考试安排（只读）",
    desc: "允许 AI 查询已同步的考试时间与地点",
  },
  "mcp:tasks.read": {
    title: "已同步学习通待办（只读）",
    desc: "允许 AI 查询待办标题与截止时间，永久排除登录链接",
  },
  "mcp:countdowns.read": {
    title: "个人倒计时（只读）",
    desc: "允许 AI 查询已保存的关键日期倒计时",
  },
};

export function OAuthConsentPage() {
  const params =
    typeof window !== "undefined" ? new URLSearchParams(window.location.search) : new URLSearchParams();
  const clientId = params.get("client_id") || "AI MCP Client";
  const redirectUri = params.get("redirect_uri") || "";
  const state = params.get("state") || "";
  const requestedScopes = (params.get("scope") || "mcp:study.read")
    .split(/[\s,]+/)
    .map((s) => s.trim())
    .filter(Boolean);

  const [selected, setSelected] = useState<Record<string, boolean>>(() => ({
    "mcp:study.read": requestedScopes.includes("mcp:study.read") || requestedScopes.length === 0,
    "mcp:schedule.read": false,
    "mcp:exams.read": false,
    "mcp:tasks.read": false,
    "mcp:countdowns.read": false,
  }));
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ message: string; tone: FloatingNoticeTone } | null>(
    null
  );

  const handleApprove = async () => {
    setBusy(true);
    try {
      const res = await updateMcpGrants({
        allowStudy: Boolean(selected["mcp:study.read"]),
        allowSchedule: Boolean(selected["mcp:schedule.read"]),
        allowExams: Boolean(selected["mcp:exams.read"]),
        allowTasks: Boolean(selected["mcp:tasks.read"]),
        allowCountdowns: Boolean(selected["mcp:countdowns.read"]),
      });
      if (!res.ok) {
        setNotice({ message: res.message, tone: "error" });
        return;
      }
      if (redirectUri) {
        const target = new URL(redirectUri);
        target.searchParams.set("consent", "approved");
        if (state) target.searchParams.set("state", state);
        window.location.assign(target.toString());
        return;
      }
      setNotice({ message: "已确认只读 MCP 授权，可返回 AI 客户端继续使用", tone: "info" });
    } finally {
      setBusy(false);
    }
  };

  const handleDeny = () => {
    if (redirectUri) {
      const target = new URL(redirectUri);
      target.searchParams.set("error", "access_denied");
      if (state) target.searchParams.set("state", state);
      window.location.assign(target.toString());
      return;
    }
    setNotice({ message: "已拒绝本次 AI 授权请求", tone: "info" });
  };

  return (
    <div className="admin-shell">
      <div className="admin-container" style={{ maxWidth: 560 }}>
        <header className="admin-header">
          <div>
            <h1 className="admin-header__title">AI 助手 MCP 只读授权确认</h1>
            <p className="admin-header__sub">
              {SCHOOL_MANIFEST.appName}（{SCHOOL_MANIFEST.schoolName}）· 客户端：{clientId}
            </p>
          </div>
        </header>

        <FloatingNotice
          message={notice?.message ?? null}
          tone={notice?.tone ?? "info"}
          onClose={() => setNotice(null)}
        />

        <section className="cloud-card">
          <p className="cloud-card__subtitle">
            第三方 AI 客户端请求只读访问您的部分学习与校园数据。校园类权限默认关闭，您可独立勾选；授权后可随时在「个人中心 → AI MCP 授权」一键立即撤销。
          </p>

          <div className="cloud-warning-strip">
            <strong>安全边界声明：</strong>
            本次授权绝不包含教务/学习通登录态、密码、Cookie、房间号、充值流水或任何修改/写入权限。
          </div>

          <div className="cloud-card cloud-card--flush">
            {Object.entries(SCOPE_LABELS).map(([scopeKey, meta]) => (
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
                  onClick={() =>
                    setSelected((prev) => ({ ...prev, [scopeKey]: !prev[scopeKey] }))
                  }
                >
                  <span className="sync-switch__thumb" />
                </button>
              </div>
            ))}
          </div>

          <div className="cloud-actions">
            <button
              type="button"
              className="btn-primary"
              disabled={busy}
              onClick={() => void handleApprove()}
            >
              <ShieldCheck size={15} strokeWidth={2} aria-hidden="true" />
              <span>{busy ? "提交中…" : "确认只读授权"}</span>
            </button>
            <button
              type="button"
              className="btn-secondary"
              disabled={busy}
              onClick={handleDeny}
            >
              <ShieldOff size={15} strokeWidth={2} aria-hidden="true" />
              <span>拒绝</span>
            </button>
          </div>
        </section>
      </div>
    </div>
  );
}
