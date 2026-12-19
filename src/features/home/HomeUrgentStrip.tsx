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

/** 紧急事项始终排成一行，优先展示最紧急的一项。 */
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
        title={primary.detail}
        aria-label={[primary.title, primary.detail].filter(Boolean).join("，")}
        data-testid={`home-urgent-item-${primary.kind}`}
      >
        <AlertTriangle className="home-urgent-strip__icon" size={16} strokeWidth={2} aria-hidden="true" />
        <strong className="home-urgent-strip__title">{primary.title}</strong>
        {primary.detail && <span className="home-urgent-strip__detail tabular">{primary.detail}</span>}
        <ChevronRight size={15} aria-hidden="true" />
      </button>
      {rest.map((item) => (
        <button
          key={item.id}
          type="button"
          className="home-urgent-strip__chip"
          onClick={item.onAction}
          title={item.detail}
          aria-label={[item.title, item.detail].filter(Boolean).join("，")}
          data-testid={`home-urgent-item-${item.kind}`}
        >
          <span>{item.title}</span>
          <ChevronRight size={15} aria-hidden="true" />
        </button>
      ))}
    </section>
  );
}
