import { useState } from "react";
import { browserAccount, signIn } from "../cloud/webAuth";
import { ChevronDown, Eye, EyeOff, ShieldCheck } from "lucide-react";
import { ContinueLogin, SecondFactor, useBrowserLogin } from "../cloud/SecondFactor";
import type { FloatingNoticeTone } from "../../shared/FloatingNotice";
import type { AdminConnection } from "./types";

interface AdminLoginCardProps {
  connection: AdminConnection;
  onConnectionChange: (next: AdminConnection) => void;
  onAuthenticated: (email: string) => void;
  onNotice: (message: string, tone: FloatingNoticeTone) => void;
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
  const [advancedOpen, setAdvancedOpen] = useState(
    () => !connection.coreApiUrl.trim()
  );
  const login = useBrowserLogin(true, connection.endpoint, connection.projectId, advancedOpen);
  const [submitting, setSubmitting] = useState(false);

  const handleLogin = async (otp?: string, recovery?: boolean) => {
    if (submitting) return;
    setSubmitting(true);
    try {
      const result = await signIn(browserAccount(connection.endpoint, connection.projectId), {
        email: login.existing || email, password, otp, recovery, resume: Boolean(login.existing),
      });
      setPassword("");
      if (result.code === "OK") onAuthenticated(result.user.email);
      else if (result.code === "MFA_REQUIRED") {
        login.setChallenge(true);
        if (otp) onNotice(result.message, "error");
      } else onNotice(result.message, "error");
    } catch {
      onNotice("请检查 Appwrite 服务地址和项目配置。", "error");
    } finally {
      setSubmitting(false);
    }
  };

  const cancel = async () => {
    setSubmitting(true);
    try {
      await login.reset();
      setPassword("");
    } catch {
      onNotice("退出失败，请检查网络后重试。", "error");
    } finally {
      setSubmitting(false);
    }
  };

  if (login.checking) return <p>正在检查登录状态…</p>;
  if (login.challenge || login.existing) {
    return <section className="admin-login">
      <h2 className="admin-login__title">{login.challenge ? "双重验证" : "管理员登录"}</h2>
      {login.challenge
        ? <SecondFactor busy={submitting} onVerify={handleLogin} onCancel={cancel} />
        : <ContinueLogin email={login.existing} busy={submitting} onContinue={() => void handleLogin()} onSwitch={cancel} />}
    </section>;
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
            首次登录后，请按提示绑定验证器。
          </p>
        </div>
      </div>

      <form className="cloud-form" onSubmit={(event) => { event.preventDefault(); void handleLogin(); }}>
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
