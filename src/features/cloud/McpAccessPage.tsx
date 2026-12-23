import { useCallback, useEffect, useState } from "react";
import { ChevronLeft, Copy, RefreshCw, ShieldOff } from "lucide-react";
import { EmptyStateCard } from "../../shared/EmptyStateCard";
import { FloatingNotice, type FloatingNoticeTone } from "../../shared/FloatingNotice";
import {
  getCloudStatus,
  getMcpGrants,
  updateMcpGrants,
  type CloudStatusOverview,
  type McpGrantView,
} from "./api";
import "./cloud.css";

interface McpAccessPageProps {
  onBack: () => void;
}

export function McpAccessPage({ onBack }: McpAccessPageProps) {
  const [status, setStatus] = useState<CloudStatusOverview | null>(null);
  const [grant, setGrant] = useState<McpGrantView | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ message: string; tone: FloatingNoticeTone } | null>(
    null
  );

  const load = useCallback(async () => {
    setBusy(true);
    try {
      const [sRes, gRes] = await Promise.all([getCloudStatus(false), getMcpGrants()]);
      if (sRes.ok && sRes.data) setStatus(sRes.data);
      if (gRes.ok && gRes.data) {
        setGrant(gRes.data);
      } else if (!gRes.ok && gRes.code !== "UNAUTHENTICATED") {
        setNotice({ message: gRes.message, tone: "error" });
      }
    } finally {
      setBusy(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const handleToggle = async (
    field: "allowStudy" | "allowSchedule" | "allowExams" | "allowTasks" | "allowCountdowns"
  ) => {
    if (!grant) return;
    setBusy(true);
    try {
      const res = await updateMcpGrants({ [field]: !grant[field] });
      if (res.ok && res.data) {
        setGrant(res.data);
        setNotice({ message: res.message, tone: "info" });
      } else {
        setNotice({ message: res.message, tone: "error" });
      }
    } finally {
      setBusy(false);
    }
  };

  const handleRevokeAll = async () => {
    setBusy(true);
    try {
      const res = await updateMcpGrants({ revokeAllTokensNow: true });
      if (res.ok && res.data) {
        setGrant(res.data);
        setNotice({ message: res.message, tone: "info" });
      } else {
        setNotice({ message: res.message, tone: "error" });
      }
    } finally {
      setBusy(false);
    }
  };

  const mcpEndpoint =
    status?.runtimeConfig.mcpUrl?.trim() || "https://<your-mcp-function>.appwrite.global/mcp";
  const clientConfigSnippet = JSON.stringify(
    {
      mcpServers: {
        superwzbc: {
          url: mcpEndpoint,
        },
      },
    },
    null,
    2
  );

  const copyText = async (text: string, label: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setNotice({ message: `已复制${label}`, tone: "info" });
    } catch {
      setNotice({ message: `请手动选中并复制${label}`, tone: "info" });
    }
  };

  return (
    <div className="cloud-page">
      <header className="subpage-topbar">
        <button type="button" className="subpage-topbar__back" onClick={onBack}>
          <ChevronLeft size={18} strokeWidth={2} aria-hidden="true" />
          <span>返回</span>
        </button>
        <h1 className="subpage-topbar__title">AI 助手 MCP 授权</h1>
        <div className="subpage-topbar__right">
          <button
            type="button"
            className="subpage-topbar__action"
            disabled={busy}
            onClick={() => void load()}
          >
            <RefreshCw size={14} strokeWidth={2} aria-hidden="true" />
            <span>刷新</span>
          </button>
        </div>
      </header>

      <FloatingNotice
        message={notice?.message ?? null}
        tone={notice?.tone ?? "info"}
        onClose={() => setNotice(null)}
      />

      {!grant ? (
        <EmptyStateCard
          icon={<ShieldOff size={18} strokeWidth={1.9} />}
          title="登录后管理 AI MCP 授权"
          description="MCP 服务采用只读 OAuth 2.1 授权。请先在「云账号与同步」登录账号，再按需开启具体工具开关。"
        />
      ) : (
        <>
          <section className="cloud-card">
            <h2 className="cloud-card__title">只读 MCP 接入地址（OAuth 2.1）</h2>
            <p className="cloud-card__subtitle">
              支持 Claude Desktop、Cursor、Windsurf、Antigravity 等兼容 MCP 的 AI 客户端接入。开启云同步不会自动开启校园类 MCP 工具，所有工具均严禁读取校园密码、Cookie 或登录态。
            </p>
            <div className="cloud-code-box">{clientConfigSnippet}</div>
            <div className="cloud-actions">
              <button
                type="button"
                className="btn-secondary"
                onClick={() => void copyText(mcpEndpoint, "MCP 端点地址")}
              >
                <Copy size={14} strokeWidth={2} aria-hidden="true" />
                <span>复制端点 URL</span>
              </button>
              <button
                type="button"
                className="btn-secondary"
                onClick={() => void copyText(clientConfigSnippet, "客户端 JSON 配置")}
              >
                <Copy size={14} strokeWidth={2} aria-hidden="true" />
                <span>复制配置片段</span>
              </button>
            </div>
          </section>

          <section className="cloud-card cloud-card--flush" aria-label="MCP 工具细粒度权限开关">
            <div className="cloud-list-row">
              <div className="cloud-list-row__body">
                <span className="cloud-list-row__title">题库复习与错题分析（3 项工具）</span>
                <span className="cloud-list-row__meta">
                  get_review_plan / get_weak_topics / get_wrong_questions
                </span>
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={grant.allowStudy}
                aria-label="允许 AI 读取题库复习与错题摘要"
                className="sync-switch"
                disabled={busy}
                onClick={() => void handleToggle("allowStudy")}
              >
                <span className="sync-switch__thumb" />
              </button>
            </div>

            <div className="cloud-list-row">
              <div className="cloud-list-row__body">
                <span className="cloud-list-row__title">已同步课表（默认关闭）</span>
                <span className="cloud-list-row__meta">get_schedule · 仅返回已授权同步副本</span>
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={grant.allowSchedule}
                aria-label="允许 AI 读取已同步课表"
                className="sync-switch"
                disabled={busy}
                onClick={() => void handleToggle("allowSchedule")}
              >
                <span className="sync-switch__thumb" />
              </button>
            </div>

            <div className="cloud-list-row">
              <div className="cloud-list-row__body">
                <span className="cloud-list-row__title">已同步考试安排（默认关闭）</span>
                <span className="cloud-list-row__meta">get_exam_schedule</span>
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={grant.allowExams}
                aria-label="允许 AI 读取已同步考试安排"
                className="sync-switch"
                disabled={busy}
                onClick={() => void handleToggle("allowExams")}
              >
                <span className="sync-switch__thumb" />
              </button>
            </div>

            <div className="cloud-list-row">
              <div className="cloud-list-row__body">
                <span className="cloud-list-row__title">已同步学习通待办（默认关闭）</span>
                <span className="cloud-list-row__meta">get_pending_tasks · 不含登录链接</span>
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={grant.allowTasks}
                aria-label="允许 AI 读取已同步待办"
                className="sync-switch"
                disabled={busy}
                onClick={() => void handleToggle("allowTasks")}
              >
                <span className="sync-switch__thumb" />
              </button>
            </div>

            <div className="cloud-list-row">
              <div className="cloud-list-row__body">
                <span className="cloud-list-row__title">个人倒计时（默认关闭）</span>
                <span className="cloud-list-row__meta">get_countdowns</span>
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={grant.allowCountdowns}
                aria-label="允许 AI 读取倒计时"
                className="sync-switch"
                disabled={busy}
                onClick={() => void handleToggle("allowCountdowns")}
              >
                <span className="sync-switch__thumb" />
              </button>
            </div>
          </section>

          <section className="cloud-card">
            <div>
              <h2 className="cloud-card__title">令牌即时撤销</h2>
              <p className="cloud-card__subtitle tabular">
                当前生效基线：{grant.revokedBefore.replace("T", " ").slice(0, 19)} UTC ·
                点击下方按钮后，此前签发的全部 AI 访问令牌将在下一次调用时立刻失效。
              </p>
            </div>
            <div className="cloud-actions">
              <button
                type="button"
                className="cloud-btn-critical"
                disabled={busy}
                onClick={() => void handleRevokeAll()}
              >
                <ShieldOff size={15} strokeWidth={2} aria-hidden="true" />
                <span>一键立即撤销全部 AI 访问令牌</span>
              </button>
            </div>
          </section>
        </>
      )}
    </div>
  );
}
