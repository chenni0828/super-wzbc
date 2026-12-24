import { useEffect, useState } from "react";

import { browserAccount, currentLogin } from "./webAuth";

export function useBrowserLogin(enabled: boolean, endpoint: string, project: string, editing = false) {
  const [existing, setExisting] = useState("");
  const [challenge, setChallenge] = useState(false);
  const [checking, setChecking] = useState(enabled);
  useEffect(() => {
    let active = true;
    setExisting("");
    setChallenge(false);
    if (!enabled || editing || !/^https?:\/\//.test(endpoint) || !project) {
      setChecking(false);
      return;
    }
    setChecking(true);
    void currentLogin(browserAccount(endpoint, project)).then(login => {
      if (!active) return;
      setExisting(login?.email ?? "");
      setChallenge(Boolean(login?.pending));
      setChecking(false);
    });
    return () => { active = false; };
  }, [enabled, endpoint, project, editing]);
  async function reset() {
    if (enabled) {
      try {
        await browserAccount(endpoint, project).deleteSession({ sessionId: "current" });
      } catch (error) {
        if ((error as { code?: number }).code !== 401) throw error;
      }
    }
    setExisting("");
    setChallenge(false);
  }
  return { existing, challenge, setChallenge, checking, reset };
}

export function ContinueLogin({ email, busy, onContinue, onSwitch }: {
  email: string; busy: boolean; onContinue: () => void; onSwitch: () => void;
}) {
  return <div className="cloud-form">
    <strong style={{ overflowWrap: "anywhere", textAlign: "center" }}>{email}</strong>
    <button type="button" disabled={busy} className="btn-primary" onClick={onContinue}>使用当前账号继续</button>
    <button type="button" disabled={busy} className="cloud-link-button" onClick={onSwitch}>退出并切换账号</button>
  </div>;
}

export function SecondFactor({ busy, onVerify, onCancel }: {
  busy: boolean;
  onVerify: (otp: string, recovery: boolean) => void;
  onCancel: () => void;
}) {
  const [recovery, setRecovery] = useState(false);
  const [code, setCode] = useState("");
  return (
    <form className="cloud-form" onSubmit={(event) => {
      event.preventDefault();
      if (code.trim() && !busy) onVerify(code.trim(), recovery);
    }}>
      <label className="cloud-field">
        <span className="cloud-field__label">{recovery ? "一次性恢复码" : "验证器中的 6 位动态码"}</span>
        <input className="cloud-input" required autoFocus autoComplete="one-time-code"
          inputMode={recovery ? "text" : "numeric"} autoCapitalize="none" spellCheck={false}
          pattern={recovery ? undefined : "[0-9]{6}"} maxLength={recovery ? 128 : 6}
          value={code} onChange={event => setCode(event.target.value)} />
      </label>
      <button className="btn-primary" disabled={busy}>{busy ? "正在验证…" : "验证并登录"}</button>
      <button className="cloud-link-button" type="button" disabled={busy}
        onClick={() => { setRecovery(!recovery); setCode(""); }}>
        {recovery ? "使用验证器动态码" : "改用一次性恢复码"}
      </button>
      <button className="cloud-link-button" type="button" disabled={busy} onClick={onCancel}>返回重新登录</button>
    </form>
  );
}
