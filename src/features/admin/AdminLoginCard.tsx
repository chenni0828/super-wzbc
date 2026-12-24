import { useState, type FormEvent } from "react";
import { Account, AuthenticationFactor } from "appwrite";
import { ChevronDown, Eye, EyeOff, KeyRound, ShieldCheck } from "lucide-react";
import { createAppwriteClient } from "../../lib/appwrite";
import type { FloatingNoticeTone } from "../../shared/FloatingNotice";
import type { AdminConnection } from "./types";

interface AdminLoginCardProps {
  connection: AdminConnection;
  onConnectionChange: (next: AdminConnection) => void;
  onAuthenticated: (email: string) => void;
  onNotice: (message: string, tone: FloatingNoticeTone) => void;
}

function isMoreFactorsError(err: unknown): boolean {
  const type =
    typeof err === "object" && err !== null
      ? String((err as { type?: unknown }).type ?? "")
      : "";
  const message = err instanceof Error ? err.message : String(err);
  const lower = message.toLowerCase();
  return (
    type === "user_more_factors_required" ||
    lower.includes("more factors") ||
    lower.includes("mfa challenge")
  );
}

function describeAuthError(err: unknown): string {
  const code =
    typeof err === "object" && err !== null
      ? Number((err as { code?: unknown }).code)
      : Number.NaN;
  if (code === 401) return "邮箱或密码不正确";
  if (code === 429) return "尝试次数过多，请稍后再试";
  if (err instanceof TypeError) return "网络连接失败，请检查网络后重试";
  if (err instanceof Error) return err.message;
  return String(err);
}

export function AdminLoginCard({
  connection,
  onConnectionChange,
  onAuthenticated,
  onNotice,
}: AdminLoginCardProps) {
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [mfaChallengeId, setMfaChallengeId] = useState<string | null>(null);
  const [otp, setOtp] = useState("");
  const [advancedOpen, setAdvancedOpen] = useState(
    () => !connection.coreApiUrl.trim()
  );
  const [submitting, setSubmitting] = useState(false);

  const startMfaChallenge = async (account: Account) => {
    const challenge = await account.createMfaChallenge({
      factor: AuthenticationFactor.Totp,
    });
    setMfaChallengeId(challenge.$id);
    setOtp("");
    onNotice("请输入验证器上的 6 位动态码", "info");
  };

  const handleLogin = async (event: FormEvent) => {
    event.preventDefault();
    if (submitting) return;
    setSubmitting(true);
    const client = createAppwriteClient(connection.endpoint, connection.projectId);
    const account = new Account(client);
    let sessionCreated = false;
    try {
      try {
        await account.createEmailPasswordSession({
          email: email.trim(),
          password,
        });
        sessionCreated = true;
      } catch (err) {
        if (isMoreFactorsError(err)) {
          sessionCreated = true;
          await startMfaChallenge(account);
          return;
        }
        throw err;
      }
      try {
        await account.get();
      } catch (err) {
        if (isMoreFactorsError(err)) {
          await startMfaChallenge(account);
          return;
        }
        throw err;
      }
      setPassword("");
      onAuthenticated(email.trim());
    } catch (err) {
      if (sessionCreated) {
        await account.deleteSession({ sessionId: "current" }).catch(() => undefined);
      }
      onNotice(`登录失败：${describeAuthError(err)}`, "error");
    } finally {
      setSubmitting(false);
    }
  };

  const handleVerifyMfa = async (event: FormEvent) => {
    event.preventDefault();
    if (!mfaChallengeId || submitting) return;
    setSubmitting(true);
    try {
      const client = createAppwriteClient(connection.endpoint, connection.projectId);
      await new Account(client).updateMfaChallenge({
        challengeId: mfaChallengeId,
        otp: otp.trim(),
      });
      setMfaChallengeId(null);
      setOtp("");
      setPassword("");
      onAuthenticated(email.trim());
    } catch (err) {
      const code =
        typeof err === "object" && err !== null
          ? Number((err as { code?: unknown }).code)
          : Number.NaN;
      onNotice(
        code === 401
          ? "动态码不正确或已过期，请重新输入"
          : `验证失败：${describeAuthError(err)}`,
        "error"
      );
    } finally {
      setSubmitting(false);
    }
  };

  const handleCancelMfa = async () => {
    if (submitting) return;
    setSubmitting(true);
    try {
      const client = createAppwriteClient(connection.endpoint, connection.projectId);
      await new Account(client).deleteSession({ sessionId: "current" });
    } catch {
      void 0;
    } finally {
      setSubmitting(false);
      setMfaChallengeId(null);
      setOtp("");
      setPassword("");
    }
  };

  if (mfaChallengeId) {
    return (
      <section className="admin-login" aria-label="输入动态码">
        <div className="admin-login__head">
          <span className="admin-login__badge" aria-hidden="true">
            <KeyRound size={18} strokeWidth={1.9} />
          </span>
          <div>
            <h2 className="admin-login__title">输入动态码</h2>
            <p className="admin-login__desc">
              打开手机上的验证器，输入当前的 6 位数字。
            </p>
          </div>
        </div>

        <form className="cloud-form" onSubmit={(event) => void handleVerifyMfa(event)}>
          <div className="cloud-field">
            <label className="cloud-field__label" htmlFor="adm-otp">
              6 位动态码
            </label>
            <input
              id="adm-otp"
              className="cloud-input admin-otp-input tabular"
              inputMode="numeric"
              autoComplete="one-time-code"
              maxLength={6}
              placeholder="000000"
              required
              value={otp}
              onChange={(event) =>
                setOtp(event.target.value.replace(/\D/g, "").slice(0, 6))
              }
            />
          </div>
          <button
            type="submit"
            className="btn-primary admin-login__submit"
            disabled={submitting}
          >
            <ShieldCheck size={15} strokeWidth={2} aria-hidden="true" />
            <span>{submitting ? "正在验证…" : "验证并进入"}</span>
          </button>
          <button
            type="button"
            className="btn-ghost admin-login__back"
            disabled={submitting}
            onClick={() => void handleCancelMfa()}
          >
            返回重新登录
          </button>
        </form>
      </section>
    );
  }

  return (
    <section className="admin-login" aria-label="管理员登录">
      <div className="admin-login__head">
        <span className="admin-login__badge" aria-hidden="true">
          <ShieldCheck size={18} strokeWidth={1.9} />
        </span>
        <div>
          <h2 className="admin-login__title">管理员登录</h2>
          <p className="admin-login__desc">
            用管理员邮箱登录，随后输入验证器动态码。
          </p>
        </div>
      </div>

      <form className="cloud-form" onSubmit={(event) => void handleLogin(event)}>
        <div className="cloud-field">
          <label className="cloud-field__label" htmlFor="adm-email">
            邮箱
          </label>
          <input
            id="adm-email"
            type="email"
            autoComplete="username"
            className="cloud-input"
            placeholder="admin@example.com"
            required
            value={email}
            onChange={(event) => setEmail(event.target.value)}
          />
        </div>
        <div className="cloud-field">
          <label className="cloud-field__label" htmlFor="adm-pwd">
            密码
          </label>
          <div className="cloud-password-control">
            <input
              id="adm-pwd"
              type={showPassword ? "text" : "password"}
              autoComplete="current-password"
              className="cloud-input cloud-password-control__input"
              placeholder="请输入密码"
              required
              value={password}
              onChange={(event) => setPassword(event.target.value)}
            />
            <button
              type="button"
              className="cloud-password-control__toggle"
              aria-label={showPassword ? "隐藏密码" : "显示密码"}
              title={showPassword ? "隐藏密码" : "显示密码"}
              onClick={() => setShowPassword((visible) => !visible)}
            >
              {showPassword ? (
                <EyeOff size={16} strokeWidth={1.9} aria-hidden="true" />
              ) : (
                <Eye size={16} strokeWidth={1.9} aria-hidden="true" />
              )}
            </button>
          </div>
        </div>
        <button
          type="submit"
          className="btn-primary admin-login__submit"
          disabled={submitting}
        >
          <ShieldCheck size={15} strokeWidth={2} aria-hidden="true" />
          <span>{submitting ? "正在登录…" : "登录"}</span>
        </button>
      </form>

      <div className="admin-advanced">
        <button
          type="button"
          className="admin-advanced__toggle"
          aria-expanded={advancedOpen}
          onClick={() => setAdvancedOpen((open) => !open)}
        >
          <span>高级设置</span>
          <ChevronDown
            size={16}
            strokeWidth={1.9}
            className="admin-advanced__chevron"
            aria-hidden="true"
          />
        </button>
        {advancedOpen && (
          <div className="admin-advanced__body">
            <p className="admin-advanced__hint">
              连接地址由部署时填写，一般不用改。
            </p>
            <div className="cloud-field">
              <label className="cloud-field__label" htmlFor="adm-ep">
                云服务地址
              </label>
              <input
                id="adm-ep"
                className="cloud-input admin-mono-input"
                spellCheck={false}
                autoComplete="off"
                placeholder="https://sgp.cloud.appwrite.io/v1"
                value={connection.endpoint}
                onChange={(event) =>
                  onConnectionChange({ ...connection, endpoint: event.target.value })
                }
              />
            </div>
            <div className="cloud-field">
              <label className="cloud-field__label" htmlFor="adm-pid">
                项目编号
              </label>
              <input
                id="adm-pid"
                className="cloud-input admin-mono-input"
                spellCheck={false}
                autoComplete="off"
                value={connection.projectId}
                onChange={(event) =>
                  onConnectionChange({
                    ...connection,
                    projectId: event.target.value,
                  })
                }
              />
            </div>
            <div className="cloud-field">
              <label className="cloud-field__label" htmlFor="adm-api">
                后台接口地址
              </label>
              <input
                id="adm-api"
                className="cloud-input admin-mono-input"
                spellCheck={false}
                autoComplete="off"
                placeholder="https://xxxx.appwrite.run"
                value={connection.coreApiUrl}
                onChange={(event) =>
                  onConnectionChange({
                    ...connection,
                    coreApiUrl: event.target.value,
                  })
                }
              />
            </div>
          </div>
        )}
      </div>

      <p className="admin-login__foot">
        仅限已授权的管理员账号，所有操作都会记入操作日志。
      </p>
    </section>
  );
}
