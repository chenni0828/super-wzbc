import { useId, useState } from "react";
import { AlertTriangle, ChevronDown, ChevronRight, ChevronUp } from "lucide-react";

export type HomeUrgentKind = "library-seat" | "electricity" | "tasks" | "account";

export interface HomeUrgentItem {
  id: string;
  kind: HomeUrgentKind;
  priority: number;
  title: string;
  detail: string;
  onAction: () => void;
}

interface HomeUrgentStripProps {
  items: readonly HomeUrgentItem[];
}

/**
 * 首页顶部条件紧急提醒条（遵循 §2.7）：
 * - 无紧急事项时不渲染，保持首页安静；
 * - 最多展示 1 条主条（白底 + 3px 红色左条），其余默认折叠为「另有 N 项」，按需展开。
 */
export function HomeUrgentStrip({ items }: HomeUrgentStripProps) {
  const [expanded, setExpanded] = useState(false);
  const moreId = useId();

  if (items.length === 0) {
    return null;
  }

  const [primary, ...rest] = items;
  const moreLabel = `另有 ${rest.length} 项`;

  return (
    <section
      className="home-urgent-strip"
      aria-label="紧急事项提醒"
      data-testid="home-urgent-strip"
    >
      <div className="home-urgent-strip__bar">
        <button
          type="button"
          className="home-urgent-strip__primary"
          onClick={primary.onAction}
          data-testid={`home-urgent-item-${primary.kind}`}
        >
          <span className="home-urgent-strip__icon" aria-hidden="true">
            <AlertTriangle size={16} strokeWidth={2.1} />
          </span>
          <span className="home-urgent-strip__text">
            <strong className="home-urgent-strip__title">{primary.title}</strong>
            <span className="home-urgent-strip__detail tabular">
              {primary.detail}
            </span>
          </span>
          <ChevronRight
            size={16}
            strokeWidth={2}
            className="home-urgent-strip__chevron"
            aria-hidden="true"
          />
        </button>

        {rest.length > 0 && (
          <button
            type="button"
            className="home-urgent-strip__toggle tabular"
            aria-expanded={expanded}
            aria-controls={moreId}
            onClick={() => setExpanded((prev) => !prev)}
            data-testid="home-urgent-more-toggle"
          >
            <span className="home-urgent-strip__toggle-label">
              <span aria-hidden="true" className="home-urgent-strip__toggle-width">
                {moreLabel}
              </span>
              <span>{expanded ? "收起" : moreLabel}</span>
            </span>
            {expanded ? (
              <ChevronUp size={13} strokeWidth={2} aria-hidden="true" />
            ) : (
              <ChevronDown size={13} strokeWidth={2} aria-hidden="true" />
            )}
          </button>
        )}
      </div>

      {rest.length > 0 && (
        <div
          id={moreId}
          className="home-urgent-strip__more"
          hidden={!expanded}
          data-testid={expanded ? "home-urgent-more-list" : undefined}
        >
          {rest.map((item) => (
            <button
              key={item.id}
              type="button"
              className="home-urgent-strip__chip"
              onClick={item.onAction}
              data-testid={`home-urgent-item-${item.kind}`}
            >
              <span>{item.title}</span>
              <ChevronRight size={13} strokeWidth={2} aria-hidden="true" />
            </button>
          ))}
        </div>
      )}
    </section>
  );
}
