import { useState } from "react";
import { AuthenticatorType } from "appwrite";
import { QRCodeSVG } from "qrcode.react";
import { browserAccount } from "../cloud/webAuth";
import type { AdminConnection } from "./types";

export function AdminMfaSetup({ connection, email, onEnabled, onExit }: {
  connection: AdminConnection;
  email: string;
  onEnabled: () => void;
  onExit: () => void;
}) {
  const [codes, setCodes] = useState<string[]>([]);
  const [saved, setSaved] = useState(false);
  const [binding, setBinding] = useState<{ uri: string; secret: string } | null>(null);
  const [verified, setVerified] = useState(false);
  const [otp, setOtp] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function advance() {
    if (busy) return;
    setBusy(true);
    setError("");
    const account = browserAccount(connection.endpoint, connection.projectId);
    const type = AuthenticatorType.Totp;
    try {
      const user = await account.get();
      if (user.email.toLowerCase() !== email.toLowerCase()) {
        setError("当前账号已切换，请刷新后重新登录。");
        return;
      }
      if (user.mfa) return onEnabled();
      if (!codes.length) {
        const factors = await account.listMFAFactors();
        const result = factors.recoveryCode
          ? await account.getMFARecoveryCodes()
          : await account.createMFARecoveryCodes();
        setCodes(result.recoveryCodes);
        return;
      }
      if (!saved) return;
      if (!binding && !verified) {
        const factors = await account.listMFAFactors();
        if (factors.totp) setVerified(true);
        else setBinding(await account.createMFAAuthenticator({ type }));
        return;
      }
      if (!verified) {
        await account.updateMFAAuthenticator({ type, otp });
        setVerified(true);
        setBinding(null);
        setOtp("");
      }
      const result = await account.updateMFA({ mfa: true });
      if (!result.mfa) throw new Error();
      onEnabled();
    } catch (e) {
      const status = (e as { code?: number }).code;
      setError(status === 429 ? "操作频繁，请稍后重试。" :
        status === 409 ? "已有绑定记录，请刷新后继续设置。" :
        binding && status && status < 500 ? "请检查手机时间，使用验证器中最新的 6 位动态码重试。" :
        "未能完成设置，请检查网络和登录状态后重试。");
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="admin-login admin-mfa">
      <h2 className="admin-login__title">开启双重验证</h2>
      <p className="admin-login__desc">{email}</p>
      <form className="cloud-form" onSubmit={event => { event.preventDefault(); void advance(); }}>
        {!codes.length ? (
          <p>管理员首次登录需要绑定验证器。先保存一次性恢复码，再使用手机验证器完成绑定。</p>
        ) : binding ? (
          <>
            <p>在验证器中添加账号，扫描下方二维码。请勿分享二维码或密钥。</p>
            <QRCodeSVG value={binding.uri} size={204} marginSize={4} style={{ alignSelf: "center" }} />
            <details><summary>无法扫码？手动输入密钥</summary><code>{binding.secret}</code></details>
            <label className="cloud-field">
              输入验证器中的 6 位动态码
              <input className="cloud-input" autoComplete="one-time-code" inputMode="numeric"
                required pattern="[0-9]{6}" maxLength={6} value={otp} onChange={e => setOtp(e.target.value)} />
            </label>
          </>
        ) : verified ? (
          <p>验证器已绑定，请确认开启双重验证。</p>
        ) : (
          <>
            <p>请将恢复码保存到密码管理器或安全的离线位置。无法使用验证器时，每个码可登录一次。</p>
            <div className="admin-mfa__codes">{codes.map(code => <code key={code}>{code}</code>)}</div>
            <label><input type="checkbox" required checked={saved} onChange={e => setSaved(e.target.checked)} /> 我已安全保存恢复码</label>
          </>
        )}
        {error && <div role="alert">{error}</div>}
        <button className="btn-primary" disabled={busy || (codes.length > 0 && !saved)}>
          {busy ? "正在处理…" : !codes.length ? "查看恢复码" : verified ? "开启双重验证" : binding ? "验证并开启" : "继续绑定验证器"}
        </button>
        <button type="button" className="cloud-link-button" disabled={busy} onClick={onExit}>退出登录</button>
      </form>
    </section>
  );
}
