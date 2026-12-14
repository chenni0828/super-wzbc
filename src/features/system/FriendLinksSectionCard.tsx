import { useEffect, useRef, useState } from "react";
import { ExternalLink } from "lucide-react";
import {
  FloatingNotice,
  type FloatingNoticeTone,
} from "../../shared/FloatingNotice";
import { listFriendLinks, openFriendLink } from "./api";
import type { SystemNoticePayload } from "./DataAndLogsSectionCard";
import type { FriendLinkItem } from "./types";
import "./system.css";

interface FriendLinksSectionCardProps {
  /** 可选外部传入链接列表，便于静态预览或测试校验 */
  linksOverride?: FriendLinkItem[];
  /** 可选由宿主页面统一承接顶部悬浮通知，避免同一页面多处浮层重叠 */
  onNotify?: (notice: SystemNoticePayload | null) => void;
}

export function FriendLinksSectionCard({
  linksOverride,
  onNotify,
}: FriendLinksSectionCardProps) {
  const [links, setLinks] = useState<FriendLinkItem[]>(linksOverride ?? []);
  const [openingId, setOpeningId] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [feedbackTone, setFeedbackTone] = useState<FloatingNoticeTone>("info");
  const mountedRef = useRef(true);
  const onNotifyRef = useRef(onNotify);
  onNotifyRef.current = onNotify;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (linksOverride !== undefined) {
      setLinks(linksOverride);
      return;
    }
    let active = true;
    void listFriendLinks().then((res) => {
      if (!active || !res.ok || !res.data) return;
      setLinks(res.data);
    });
    return () => {
      active = false;
    };
  }, [linksOverride]);

  if (links.length === 0) {
    return null;
  }

  const handleOpen = async (item: FriendLinkItem) => {
    if (openingId) return;
    setOpeningId(item.id);
    try {
      const res = await openFriendLink(item);
      if (!mountedRef.current) return;
      if (!res.ok) {
        const message = res.message || `打开 ${item.name} 失败`;
        if (onNotifyRef.current) {
          onNotifyRef.current({ message, tone: "error" });
        } else {
          setFeedbackTone("error");
          setFeedback(message);
        }
      }
    } finally {
      if (mountedRef.current) {
        setOpeningId(null);
      }
    }
  };

  return (
    <div className="system-card" data-testid="friend-links-section-card">
      <div className="system-card__head">
        <h3 className="system-card__title">友情链接</h3>
        <p className="system-card__desc">作者的其他开源与工具项目</p>
      </div>

      <div className="friend-links-list" role="list">
        {links.map((item) => (
          <button
            key={item.id}
            type="button"
            role="listitem"
            className="friend-link-row"
            data-testid={`friend-link-${item.id}`}
            disabled={openingId === item.id}
            onClick={() => void handleOpen(item)}
          >
            <span className="friend-link-row__info">
              <span className="friend-link-row__title-line">
                <span className="friend-link-row__name">{item.name}</span>
                {item.tag && (
                  <span className="friend-link-row__tag">{item.tag}</span>
                )}
              </span>
              <span className="friend-link-row__desc">{item.description}</span>
            </span>
            <ExternalLink
              size={15}
              strokeWidth={1.9}
              className="friend-link-row__icon"
              aria-hidden="true"
            />
          </button>
        ))}
      </div>

      {!onNotify && (
        <FloatingNotice
          message={feedback}
          tone={feedbackTone}
          onClose={() => setFeedback(null)}
        />
      )}
    </div>
  );
}
