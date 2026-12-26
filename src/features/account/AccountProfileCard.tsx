import { User } from "lucide-react";
import { SCHOOL_MANIFEST } from "../../platform/schoolConfig";
import { formatStudentSubline } from "./formatUtils";
import type { AccountState } from "./types";
import "./account.css";

interface AccountProfileCardProps {
  portalState: AccountState;
  chaoxingState: AccountState;
  totalProviders: number;
}

function pickAvatarGlyph(name: string | null): string | null {
  const trimmed = name?.trim();
  if (!trimmed) return null;
  const chars = Array.from(trimmed);
  if (chars.length === 0) return null;
  // 中文姓名取末字，英文/数字标识取首字符
  const first = chars[0];
  if (/[\u4e00-\u9fa5]/.test(first) && chars.length >= 2) {
    return chars[chars.length - 1];
  }
  return first.toUpperCase();
}

export function AccountProfileCard({
  portalState,
  chaoxingState,
  totalProviders,
}: AccountProfileCardProps) {
  const hasPortalProfile = Boolean(
    portalState.displayName ||
      portalState.accountIdentifier ||
      portalState.className ||
      portalState.majorName
  );
  const hasChaoxingProfile = Boolean(
    chaoxingState.displayName || chaoxingState.accountIdentifier
  );

  const connectedCount = [portalState, chaoxingState].filter(
    (item) => item.status === "authenticated"
  ).length;

  const displayName = hasPortalProfile
    ? portalState.displayName ?? portalState.accountIdentifier ?? "智慧门户用户"
    : hasChaoxingProfile
      ? chaoxingState.displayName ?? chaoxingState.accountIdentifier ?? "学习通用户"
      : "未绑定校园账号";

  const studentId = hasPortalProfile ? portalState.accountIdentifier : null;
  const academicSubline = hasPortalProfile
    ? formatStudentSubline(portalState.className, portalState.majorName)
    : null;

  const sublineText = hasPortalProfile
    ? academicSubline ?? `已连接${SCHOOL_MANIFEST.schoolName}智慧门户`
    : hasChaoxingProfile
      ? "尚未授权智慧门户，授权后可手动刷新课表、考试与校园数据"
      : "授权智慧门户或学习通后可在本机获取校园数据";

  const avatarGlyph =
    hasPortalProfile || hasChaoxingProfile ? pickAvatarGlyph(displayName) : null;

  return (
    <section
      className="account-profile"
      aria-label="当前账号资料"
      data-testid="account-profile-card"
    >
      <div
        className={`account-profile__avatar${avatarGlyph ? " account-profile__avatar--active" : ""}`}
        aria-hidden="true"
      >
        {avatarGlyph ?? <User size={18} strokeWidth={1.8} />}
      </div>

      <div className="account-profile__body">
        <div className="account-profile__title-row">
          <span className="account-profile__name">{displayName}</span>
          {studentId && (
            <span className="account-profile__id tabular">{studentId}</span>
          )}
        </div>
        <p className="account-profile__subline">{sublineText}</p>
      </div>

      <span
        className={`account-profile__counter tabular${connectedCount === totalProviders ? " account-profile__counter--full" : ""}`}
      >
        已连 {connectedCount}/{totalProviders}
      </span>
    </section>
  );
}
