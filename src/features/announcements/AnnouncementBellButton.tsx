import { Bell } from "lucide-react";
import { useOptionalAnnouncements } from "./AnnouncementsProvider";

interface AnnouncementBellButtonProps {
  variant?: "header" | "floating";
  className?: string;
}

/**
 * 全员公告铃铛入口：
 * - 个人中心标题栏右侧使用 `header`；
 * - 网页未登录页右上角（表单外）使用 `floating`；
 * - 有未读公告时显示低干扰静态红点，全部已读后立即消失。
 */
export function AnnouncementBellButton({
  variant = "header",
  className = "",
}: AnnouncementBellButtonProps) {
  const ctx = useOptionalAnnouncements();
  if (!ctx) return null;

  const { unreadCount, openCenter } = ctx;
  const label =
    unreadCount > 0
      ? `查看本校公告（${unreadCount} 条未读）`
      : "查看本校公告";

  return (
    <button
      type="button"
      className={[
        "ann-bell-btn",
        variant === "floating" ? "ann-bell-btn--floating" : "ann-bell-btn--header",
        className,
      ]
        .filter(Boolean)
        .join(" ")}
      aria-label={label}
      title={label}
      data-unread-count={unreadCount}
      data-testid="announcement-bell-btn"
      onClick={openCenter}
    >
      <Bell size={18} strokeWidth={1.9} aria-hidden="true" />
      {unreadCount > 0 && (
        <span
          className="ann-bell-btn__dot"
          aria-hidden="true"
          data-testid="announcement-unread-dot"
        />
      )}
    </button>
  );
}
