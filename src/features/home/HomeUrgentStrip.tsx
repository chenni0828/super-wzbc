import { AlertTriangle, ChevronRight } from "lucide-react";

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
 * 首页顶部条件紧急提醒条：
 * - 无紧急事项时完全不渲染，保持首页安静；
 * - 存在 1 条时以单行信号色横幅展示，存在多条时主条置顶 + 其余项以紧凑可点击胶囊跟排。
 */
export function HomeUrgentStrip({ items }: HomeUrgentStripProps) {
  if (items.length === 0) {
    return null;
  }

  const [primary, ...rest] = items;

  return (
    <section
      className="home-urgent-strip"
      aria-label="紧急事项提醒"
      data-testid="home-urgent-strip"
    >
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
        <div className="home-urgent-strip__more">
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
