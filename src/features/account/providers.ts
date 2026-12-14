import type { AccountProviderDescriptor, AccountProviderId } from "./types";

/**
 * 外部账号源注册表。
 * 教务系统与电费服务均走温州商学院智慧门户（portal.wzbc.edu.cn）统一身份认证，
 * 因此合并为「智慧门户（教务 / 电费）」并独立展示两个子会话状态；学习通单独维护。
 */
export const ACCOUNT_PROVIDERS: readonly AccountProviderDescriptor[] = [
  {
    id: "portal",
    name: "智慧门户（教务 / 电费 / 座位）",
    scopeSummary: "统一身份认证，同步教务课表、期末考试、宿舍电费与图书馆固定座位",
    loginEntryUrl: "https://portal.wzbc.edu.cn/",
    authSteps: [
      "在独立 WebView 中打开智慧门户统一身份认证（支持学工号、微信/企业微信/钉钉）",
      "登录后自动引导建立教务系统（eas.wzbc.edu.cn）与校园服务（qd.wzbc.edu.cn，复用电费与图书馆座位）会话",
      "由后端通过 CookieManager 安全加密接管 Cookie Jar，应用不保存明文密码",
    ],
    defaultSubSessions: [
      { serviceId: "jwxt", label: "教务会话", host: "eas.wzbc.edu.cn" },
      { serviceId: "electricity", label: "电费 / 座位会话", host: "qd.wzbc.edu.cn" },
    ],
  },
  {
    id: "chaoxing",
    name: "学习通",
    scopeSummary: "通过学习通网页扫码或认证登录，同步临近待办与完整作业考试",
    loginEntryUrl:
      "https://passport2.chaoxing.com/login?fid=&newversion=true&refer=https%3A%2F%2Fwww.chaoxing.com%2F",
    authSteps: [
      "在独立 WebView 中打开学习通官方登录页，推荐使用学习通 App 扫码登录",
      "登录完成进入个人空间后，自动读取 .chaoxing.com 会话 Cookie",
      "凭证仅交由后端加密存储，不复刻前端加密或滑块验证",
    ],
    defaultSubSessions: [],
  },
];

export function getProviderDescriptor(
  providerId: AccountProviderId
): AccountProviderDescriptor | undefined {
  return ACCOUNT_PROVIDERS.find((item) => item.id === providerId);
}
