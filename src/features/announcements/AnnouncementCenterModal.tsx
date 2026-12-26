import { useEffect, useState } from "react";
import {
  Bell,
  ChevronLeft,
  ChevronRight,
  CircleAlert,
  Loader2,
  RefreshCw,
  X,
} from "lucide-react";
import { SCHOOL_MANIFEST } from "../../platform/schoolConfig";
import { useViewportMode } from "../../platform/viewport";
import { EmptyStateCard } from "../../shared/EmptyStateCard";
import { ModalSheet } from "../../shared/ModalSheet";
import { registerBackLayer } from "../../shared/backStack";
import { AnnouncementContentView } from "./AnnouncementContentView";
import { formatBeijingDateTime, type PublicAnnouncement } from "./types";

interface AnnouncementCenterModalProps {
  open: boolean;
  items: PublicAnnouncement[];
  readIds: Readonly<Record<string, string>>;
  remindedIds: Readonly<Record<string, string>>;
  fetchedAt: string | null;
  loading: boolean;
  refreshing: boolean;
  error: string | null;
  onClose: () => void;
  onRefresh: () => void;
  onMarkRead: (id: string) => void;
  onMarkReminded: (ids: readonly string[]) => void;
}

/**
 * 公告中心弹层（列表与详情在同一 ModalSheet 内切换）：
 * - 手动打开列表看到重要公告标题后，将其记入 reminded，后续不再自动弹窗；
 * - 只有点击进入详情才标记该条 read；关闭、返回、点遮罩绝不标记已读；
 * - 详情态注册独立返回层，按返回键先回列表，再按返回才退出弹层。
 */
export function AnnouncementCenterModal({
  open,
  items,
  readIds,
  remindedIds,
  fetchedAt,
  loading,
  refreshing,
  error,
  onClose,
  onRefresh,
  onMarkRead,
  onMarkReminded,
}: AnnouncementCenterModalProps) {
  const viewport = useViewportMode();
  const [selectedId, setSelectedId] = useState<string | null>(null);

  useEffect(() => {
    if (!open) {
      setSelectedId(null);
    }
  }, [open]);

  const selectedItem =
    selectedId !== null ? items.find((item) => item.id === selectedId) ?? null : null;

  useEffect(() => {
    if (selectedId !== null && !selectedItem) {
      setSelectedId(null);
    }
  }, [selectedId, selectedItem]);

  // 手动打开列表实际展示重要公告标题后，记为已提醒（不标记已读）
  useEffect(() => {
    if (!open || selectedItem || items.length === 0) return;
    const unremindedImportant = items
      .filter((item) => item.important && !remindedIds[item.id])
      .map((item) => item.id);
    if (unremindedImportant.length > 0) {
      onMarkReminded(unremindedImportant);
    }
  }, [open, selectedItem, items, remindedIds, onMarkReminded]);

  // 详情页注册子返回层：不叠加第二个 ModalSheet，同时保证返回键先回列表再关弹窗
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

  const handleOpenDetail = (item: PublicAnnouncement) => {
    onMarkRead(item.id);
    setSelectedId(item.id);
  };

  const fetchedText = fetchedAt ? formatBeijingDateTime(fetchedAt) : "";
  const isInitialLoading = loading && !fetchedAt && !error && items.length === 0;
  const isHardError = Boolean(error) && items.length === 0;
  const isTrueEmpty = !isInitialLoading && !error && fetchedAt !== null && items.length === 0;

  return (
    <ModalSheet
      open={open}
      onClose={onClose}
      labelledBy="ann-center-title"
      variant={viewport === "mobile" ? "sheet" : "dialog"}
      panelClassName="ann-modal"
      panelTestId="announcement-center-modal"
    >
      <header className="shared-modal__head ann-modal__head">
        {selectedItem ? (
          <div className="ann-modal__nav-head">
            <button
              type="button"
              className="ann-modal__back-btn"
              onClick={() => setSelectedId(null)}
              data-testid="announcement-detail-back"
            >
              <ChevronLeft size={17} strokeWidth={2} aria-hidden="true" />
              <span>返回列表</span>
            </button>
            <h2 id="ann-center-title" className="ann-modal__sr-only">
              公告详情
            </h2>
          </div>
        ) : (
          <div className="shared-modal__head-text">
            <h2 id="ann-center-title" className="shared-modal__title ann-modal__title">
              <Bell size={17} strokeWidth={2} aria-hidden="true" />
              <span>本校公告</span>
            </h2>
            <p className="shared-modal__subtitle tabular">
              {SCHOOL_MANIFEST.schoolName}
              {fetchedText ? ` · 更新于 ${fetchedText}` : ""}
            </p>
          </div>
        )}

        <div className="ann-modal__head-actions">
          {!selectedItem && (
            <button
              type="button"
              className="ann-modal__icon-btn"
              aria-label="刷新公告"
              title="刷新公告"
              disabled={refreshing}
              aria-busy={refreshing}
              onClick={onRefresh}
              data-testid="announcement-refresh-btn"
            >
              <RefreshCw
                size={16}
                strokeWidth={2}
                className={refreshing ? "ann-spin" : undefined}
                aria-hidden="true"
              />
            </button>
          )}
          <button
            type="button"
            className="shared-modal__close"
            aria-label="关闭公告"
            onClick={onClose}
          >
            <X size={18} strokeWidth={2} aria-hidden="true" />
          </button>
        </div>
      </header>

      <div className="shared-modal__scroll ann-modal__body">
        {selectedItem ? (
          <AnnouncementContentView
            title={selectedItem.title}
            body={selectedItem.body}
            important={selectedItem.important}
            publishedAt={selectedItem.publishedAt}
            endsAt={selectedItem.endsAt}
          />
        ) : isInitialLoading ? (
          <EmptyStateCard
            busy
            tone="inset"
            icon={<Loader2 size={17} strokeWidth={1.9} className="ann-spin" />}
            title="正在读取公告"
            description="正在获取本校最新公告…"
            testId="announcement-loading-state"
          />
        ) : isHardError ? (
          <EmptyStateCard
            tone="error"
            role="alert"
            icon={<CircleAlert size={17} strokeWidth={1.9} />}
            title="公告读取失败"
            description={
              fetchedText
                ? `${error}（上次成功刷新：${fetchedText}）`
                : (error ?? "无法连接公告服务，请稍后重试")
            }
            actions={[
              {
                label: refreshing ? "重试中…" : "重试",
                onClick: onRefresh,
                disabled: refreshing,
                testId: "announcement-retry-btn",
              },
            ]}
            testId="announcement-error-state"
          />
        ) : isTrueEmpty ? (
          <EmptyStateCard
            tone="inset"
            icon={<Bell size={17} strokeWidth={1.8} />}
            title="暂无公告"
            description="本校当前没有展示中的公告。"
            actions={[
              {
                label: "刷新",
                variant: "ghost",
                onClick: onRefresh,
                disabled: refreshing,
              },
            ]}
            testId="announcement-empty-state"
          />
        ) : (
          <>
            {error && (
              <div className="ann-stale-banner" role="alert" data-testid="announcement-stale-banner">
                <div className="ann-stale-banner__text">
                  <strong>刷新失败</strong>
                  <span className="tabular">
                    {fetchedText ? `上次成功刷新于 ${fetchedText}，当前展示本机缓存` : "当前展示本机缓存"}
                  </span>
                </div>
                <button
                  type="button"
                  className="ann-stale-banner__retry"
                  disabled={refreshing}
                  onClick={onRefresh}
                >
                  重试
                </button>
              </div>
            )}

            <ul className="ann-list" aria-label="公告列表">
              {items.map((item) => {
                const isRead = Boolean(readIds[item.id]);
                const timeText = formatBeijingDateTime(item.publishedAt);
                return (
                  <li key={item.id} className="ann-list__li">
                    <button
                      type="button"
                      className={`ann-list__item${isRead ? " is-read" : " is-unread"}`}
                      onClick={() => handleOpenDetail(item)}
                      data-testid={`announcement-item-${item.id}`}
                    >
                      <span
                        className={`ann-list__dot${isRead ? " is-hidden" : ""}`}
                        aria-hidden="true"
                      />
                      <span className="ann-list__content">
                        <span className="ann-list__top">
                          {item.important && (
                            <span className="ann-badge ann-badge--important">重要</span>
                          )}
                          <span className="ann-list__title">{item.title}</span>
                        </span>
                        <span className="ann-list__meta tabular">
                          {timeText}
                          {!isRead ? " · 未读" : " · 已读"}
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
          </>
        )}
      </div>
    </ModalSheet>
  );
}
