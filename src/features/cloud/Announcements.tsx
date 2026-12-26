import { useCallback, useEffect, useRef, useState } from "react";
import { Bell, X } from "lucide-react";
import { SCHOOL_MANIFEST } from "../../platform/schoolConfig";
import { useViewportMode } from "../../platform/viewport";
import { ModalSheet } from "../../shared/ModalSheet";
import { hasActiveModalLayers, onModalStackEmpty } from "../../shared/backStack";
import { checkStartupAnnouncements, type CloudAnnouncementView, type CloudStatusOverview } from "./api";

type News = Pick<CloudStatusOverview, "session" | "announcements">;
type Reading = { key: string; items: CloudAnnouncementView[] };

function readVersions(key: string): Record<string, string> {
  try {
    const saved = JSON.parse(window.localStorage.getItem(key) ?? "{}");
    if (saved && typeof saved === "object") return saved;
  } catch {
    // 存储不可用时仍允许阅读。
  }
  return {};
}

export function announcementList(status: News, manual = false): Reading | null {
  const { session, announcements } = status;
  if (!session || session.schoolId !== SCHOOL_MANIFEST.schoolId || !announcements.length) return null;
  const key = "cloud.announcements." + JSON.stringify([session.schoolId, session.userId]);
  const seen = readVersions(key);
  const items = manual ? announcements : announcements.filter(a => seen[a.itemId] !== a.updatedAt);
  return items.length ? { key, items } : null;
}

export function rememberAnnouncements({ key, items }: Reading) {
  const updates = Object.fromEntries(items.map(a => [a.itemId, a.updatedAt]));
  try {
    window.localStorage.setItem(key, JSON.stringify({ ...readVersions(key), ...updates }));
  } catch {
    // 关闭弹窗不依赖本机存储写入成功。
  }
}

export function useAnnouncements(updateOpen: boolean) {
  const [pending, setPending] = useState<Reading | null>(null);
  const [active, setActive] = useState<Reading | null>(null);
  const revision = useRef(0);
  const show = useCallback((status: News, manual = false) => {
    revision.current++;
    setActive(null);
    setPending(announcementList(status, manual));
  }, []);

  useEffect(() => {
    if (!SCHOOL_MANIFEST.capabilities.cloudSync) return;
    let cancelled = false;
    const current = revision.current;
    // React 开发模式下首次挂载后可能立即卸载，等本轮挂载稳定再检查一次。
    queueMicrotask(() => {
      if (cancelled || current !== revision.current) return;
      void checkStartupAnnouncements().then(result => {
        if (!cancelled && current === revision.current && result.ok && result.data) show(result.data);
      }).catch(() => undefined);
    });
    return () => { cancelled = true; };
  }, [show]);

  useEffect(() => {
    if (!pending || updateOpen) return;
    const display = () => {
      setActive(pending);
      setPending(null);
    };
    if (hasActiveModalLayers()) return onModalStackEmpty(display);
    display();
  }, [pending, updateOpen]);

  const close = () => {
    if (active) rememberAnnouncements(active);
    setActive(null);
  };
  return { active, show, close };
}

export function AnnouncementDialog({ reading, onClose }: { reading: Reading | null; onClose: () => void }) {
  const viewport = useViewportMode();
  if (!reading) return null;
  return (
    <ModalSheet open onClose={onClose} labelledBy="cloud-news-title"
      variant={viewport === "mobile" ? "sheet" : "dialog"} panelClassName="cloud-news">
      <header className="shared-modal__head">
        <div className="shared-modal__head-text">
          <h2 className="shared-modal__title" id="cloud-news-title">
            <Bell size={17} aria-hidden="true" /> 本校公告
          </h2>
          <p className="shared-modal__subtitle">{SCHOOL_MANIFEST.schoolName} · {reading.items.length} 条</p>
        </div>
        <button type="button" className="shared-modal__close" aria-label="关闭公告" onClick={onClose}>
          <X size={18} aria-hidden="true" />
        </button>
      </header>
      <div className="shared-modal__scroll">
        {reading.items.map(item => (
          <article key={item.itemId} className="cloud-news__item">
            <h3>{item.title}</h3>
            <time dateTime={item.updatedAt} className="tabular">
              {new Date(item.updatedAt).toLocaleString("zh-CN", {
                timeZone: "Asia/Shanghai", dateStyle: "medium", timeStyle: "short",
              })}
            </time>
            <p>{item.summary}</p>
          </article>
        ))}
      </div>
      <button type="button" className="btn-primary" onClick={onClose}>我知道了</button>
    </ModalSheet>
  );
}
