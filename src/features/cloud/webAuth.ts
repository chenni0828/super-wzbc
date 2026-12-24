import { Account, AuthenticationFactor } from "appwrite";
import { createAppwriteClient } from "../../lib/appwrite";
import type { CloudLoginInput } from "./api";

export function browserAccount(endpoint: string, project: string) {
  return new Account(createAppwriteClient(endpoint, project));
}

function requiresFactor(error: unknown) {
  return (error as { type?: string })?.type === "user_more_factors_required";
}

export async function currentLogin(account: Account) {
  try {
    return { email: (await account.get()).email, pending: false };
  } catch (error) {
    return requiresFactor(error) ? { email: "", pending: true } : null;
  }
}

export async function signIn(account: Account, input: CloudLoginInput) {
  const email = input.email.trim().toLowerCase();
  try {
    if (!input.resume && !input.otp) {
      try {
        await account.createEmailPasswordSession({ email, password: input.password });
      } catch (error) {
        const type = (error as { type?: string }).type;
        if (!requiresFactor(error) && type !== "user_session_already_exists" &&
            !String(error).includes("when a session is active")) throw error;
        if (!requiresFactor(error)) {
          return { code: "SESSION_EXPIRED", message: "已有登录会话，请刷新页面后继续或切换账号。" } as const;
        }
      }
    }
    if (input.otp) {
      const challenge = await account.createMFAChallenge({
        factor: input.recovery ? AuthenticationFactor.Recoverycode : AuthenticationFactor.Totp,
      });
      await account.updateMFAChallenge({ challengeId: challenge.$id, otp: input.otp.trim() });
    }
    const user = await account.get();
    if (email && user.email.toLowerCase() !== email) {
      return { code: "SESSION_EXPIRED", message: "登录账号已切换，请刷新后重试。" } as const;
    }
    return { code: "OK", user } as const;
  } catch (error) {
    const status = (error as { code?: number }).code;
    if (status === 429) return { code: "VALIDATION_ERROR", message: "尝试次数过多，请稍后重试。" } as const;
    if (requiresFactor(error) || input.otp) {
      return { code: "MFA_REQUIRED", message: input.otp
        ? "验证未完成，请检查验证码或返回重新登录。" : "请输入验证器动态码或恢复码。" } as const;
    }
    return { code: "UNAUTHENTICATED", message: status === 401
      ? "邮箱或密码不正确，请重试。" : "无法完成登录，请检查网络和云服务配置。" } as const;
  }
}
