import { useEffect, useLayoutEffect, useState } from "react";
import { Bell, ChevronLeft, ChevronRight, X } from "lucide-react";
import { SCHOOL_MANIFEST } from "../../platform/schoolConfig";
import { useViewportMode } from "../../platform/viewport";
import { ModalSheet } from "../../shared/ModalSheet";
import { registerBackLayer } from "../../shared/backStack";
import { AnnouncementContentView } from "./AnnouncementContentView";
import {
  formatAnnouncementRelativeTime,
  formatBeijingDateTime,
  type PublicAnnouncement,
} from "./types";

interface AnnouncementReminderModalProps {
  items: PublicAnnouncement[] | null;
  readIds: Readonly<Record<string, string>>;
  nowMs?: number;
  onTitlesDisplayed: (ids: readonly string[]) => void;
  onOpenDetail: (id: string) => void;
  onClose: () => void;
}

/**
 * 重要公告合并提醒弹窗：
 * - 多条未提醒重要公告合并为一个弹窗，列表态仅显示标题与元信息，不展开正文；
 * - 仅在标题列表实际渲染后才记录 reminded；
 * - 点击某条标题在同一 ModalSheet 内切换详情并只将该条标为 read；
 * - 关闭、返回、点遮罩均不把未打开的公告标为已读。
 */
export function AnnouncementReminderModal({
  items,
  readIds,
  nowMs,
  onTitlesDisplayed,
  onOpenDetail,
  onClose,
}: AnnouncementReminderModalProps) {
  const viewport = useViewportMode();
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const open = Boolean(items && items.length > 0);

  useEffect(() => {
    if (!open) {
      setSelectedId(null);
    }
  }, [open]);

  // 只有弹窗实际渲染并提交标题 DOM 后，才同步记录已提醒（消除高负载下异步 effect 竞态）
  useLayoutEffect(() => {
    if (!items || items.length === 0) return;
    onTitlesDisplayed(items.map((item) => item.id));
  }, [items, onTitlesDisplayed]);

  const selectedItem =
    selectedId !== null && items
      ? items.find((item) => item.id === selectedId) ?? null
      : null;

  useEffect(() => {
    if (!open || !selectedItem) return;
    const layer = registerBackLayer(() => setSelectedId(null), () => true, 1);
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && layer.isTop()) {
        event.preventDefault();
        event.stopPropagation();
        setSelectedId(null);
      }
    };
    window.addEventListener("keydown", handleKeyDown, true);
    return () => {
      window.removeEventListener("keydown", handleKeyDown, true);
      layer.unregister();
    };
  }, [open, selectedItem]);

  if (!items || items.length === 0) {
    return null;
  }

  const handleSelect = (item: PublicAnnouncement) => {
    onOpenDetail(item.id);
    setSelectedId(item.id);
  };

  const unreadCount = items.reduce((acc, item) => acc + (readIds[item.id] ? 0 : 1), 0);

  return (
    <ModalSheet
      open={open}
      onClose={onClose}
      labelledBy="ann-reminder-title"
      variant={viewport === "mobile" ? "sheet" : "dialog"}
      panelClassName="ann-modal ann-modal--reminder"
      panelTestId="announcement-reminder-modal"
    >
      <div className="ann-modal__grabber" aria-hidden="true" />

      <header className="shared-modal__head ann-modal__head">
        {selectedItem ? (
          <div className="ann-modal__nav-head">
            <button
              type="button"
              className="ann-modal__back-btn"
              onClick={() => setSelectedId(null)}
              data-testid="announcement-reminder-back"
            >
              <ChevronLeft size={17} strokeWidth={2} aria-hidden="true" />
              <span>返回列表</span>
            </button>
            <h2 id="ann-reminder-title" className="ann-modal__sr-only">
              重要公告详情
            </h2>
          </div>
        ) : (
          <div className="shared-modal__head-text">
            <h2 id="ann-reminder-title" className="shared-modal__title ann-modal__title">
              <Bell size={17} strokeWidth={2} aria-hidden="true" />
              <span>重要公告</span>
              {unreadCount > 0 && (
                <span className="ann-modal__unread-pill tabular">
                  {unreadCount} 条
                </span>
              )}
            </h2>
            <p className="shared-modal__subtitle ann-modal__subtitle tabular">
              <span>{SCHOOL_MANIFEST.schoolName}</span>
              <span>· 点击标题查看正文</span>
            </p>
          </div>
        )}

        <button
          type="button"
          className="shared-modal__close ann-modal__close-btn"
          aria-label="关闭重要公告提醒"
          onClick={onClose}
        >
          <X size={18} strokeWidth={2} aria-hidden="true" />
        </button>
      </header>

      <div className="shared-modal__scroll ann-modal__body">
        {selectedItem ? (
          <AnnouncementContentView
            title={selectedItem.title}
            body={selectedItem.body}
            important={selectedItem.important}
            publishedAt={selectedItem.publishedAt}
            endsAt={selectedItem.endsAt}
            nowMs={nowMs}
          />
        ) : (
          <ul className="ann-list" aria-label="重要公告标题列表">
            {items.map((item) => {
              const isRead = Boolean(readIds[item.id]);
              const timeText = formatAnnouncementRelativeTime(item.publishedAt, nowMs);
              const fullTime = formatBeijingDateTime(item.publishedAt, {
                includeYear: true,
              });
              return (
                <li key={item.id} className="ann-list__li">
                  <button
                    type="button"
                    className={`ann-list__item is-important${isRead ? " is-read" : " is-unread"}`}
                    onClick={() => handleSelect(item)}
                    data-testid={`announcement-reminder-item-${item.id}`}
                  >
                    <span className="ann-list__content">
                      <span className="ann-list__top">
                        {!isRead && (
                          <span
                            className="ann-list__dot"
                            aria-hidden="true"
                          />
                        )}
                        <span className="ann-badge ann-badge--important">重要</span>
                        <span className="ann-list__title">{item.title}</span>
                      </span>
                      <span className="ann-list__meta">
                        <span
                          className="ann-list__time tabular"
                          title={fullTime ? `${fullTime}（北京时间）` : undefined}
                        >
                          {timeText}
                        </span>
                        <span className={isRead ? "ann-list__status is-read" : "ann-list__status"}>
                          {isRead ? "已读" : "点击查看"}
                        </span>
                      </span>
                    </span>
                    <ChevronRight
                      size={16}
                      strokeWidth={1.9}
                      className="ann-list__chevron"
                      aria-hidden="true"
                    />
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </div>

      <div className="ann-modal__foot">
        {selectedItem ? (
          <button
            type="button"
            className="btn-secondary ann-modal__foot-btn"
            onClick={() => setSelectedId(null)}
          >
            返回标题列表
          </button>
        ) : (
          <button
            type="button"
            className="btn-secondary ann-modal__foot-btn"
            onClick={onClose}
          >
            稍后查看
          </button>
        )}
      </div>
    </ModalSheet>
  );
}
