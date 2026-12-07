import type { ApiResponse } from "../../platform/contracts";
import { invokeBackend } from "../../platform/tauriBridge";
import { ACCOUNT_PROVIDERS } from "./providers";
import type {
  AccountState,
  LogoutAccountInput,
  WebViewLoginInput,
} from "./types";

export function createDefaultAccountState(providerId: string): AccountState {
  const descriptor = ACCOUNT_PROVIDERS.find((item) => item.id === providerId);
  return {
    providerId,
    status: "unauthenticated",
    accountIdentifier: null,
    displayName: null,
    className: null,
    majorName: null,
    lastVerifiedAt: null,
    statusDetail: null,
    subSessions: (descriptor?.defaultSubSessions ?? []).map((sub) => ({
      serviceId: sub.serviceId,
      label: sub.label,
      host: sub.host,
      status: "unauthenticated",
      detail: null,
    })),
  };
}

function createDefaultUnauthenticatedStates(): AccountState[] {
  return ACCOUNT_PROVIDERS.map((provider) =>
    createDefaultAccountState(provider.id)
  );
}

export function listAccountStates(): Promise<ApiResponse<AccountState[]>> {
  return invokeBackend<AccountState[]>("account_list_states", undefined, () => ({
    ok: true,
    code: "EMPTY",
    message: "账号会话尚未接入后端，当前均为未登录状态",
    data: createDefaultUnauthenticatedStates(),
  }));
}

export function startWebViewLogin(
  input: WebViewLoginInput
): Promise<ApiResponse<AccountState>> {
  return invokeBackend<AccountState>("account_login", { input }, () => ({
    ok: false,
    code: "NOT_IMPLEMENTED",
    message: `平台 ${input.providerId} 的 WebView 授权登录接口已预留，待接入后端会话接管`,
    data: null,
  }));
}

export function logoutAccount(
  input: LogoutAccountInput
): Promise<ApiResponse<AccountState>> {
  return invokeBackend<AccountState>("account_logout", { input }, () => ({
    ok: false,
    code: "NOT_IMPLEMENTED",
    message: `平台 ${input.providerId} 的退出与会话清理接口已预留，待接入会话存储`,
    data: null,
  }));
}

export function checkAccountSession(
  providerId: string
): Promise<ApiResponse<AccountState>> {
  return invokeBackend<AccountState>(
    "account_check_session",
    { providerId },
    () => ({
      ok: false,
      code: "NOT_IMPLEMENTED",
      message: `平台 ${providerId} 的会话校验接口已预留，待接入实际接口检测`,
      data: null,
    })
  );
}
