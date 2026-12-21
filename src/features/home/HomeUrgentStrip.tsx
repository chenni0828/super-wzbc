import {
  AlertTriangle,
  Armchair,
  ChevronRight,
  Clock,
  KeyRound,
  Zap,
} from "lucide-react";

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

function renderSecondaryIcon(kind: HomeUrgentKind) {
  switch (kind) {
    case "account":
      return (
        <KeyRound
          className="home-urgent-strip__chip-icon"
          size={14}
          strokeWidth={1.9}
          aria-hidden="true"
        />
      );
    case "electricity":
      return (
        <Zap
          className="home-urgent-strip__chip-icon"
          size={14}
          strokeWidth={1.9}
          aria-hidden="true"
        />
      );
    case "library-seat":
      return (
        <Armchair
          className="home-urgent-strip__chip-icon"
          size={14}
          strokeWidth={1.9}
          aria-hidden="true"
        />
      );
    case "tasks":
      return (
        <Clock
          className="home-urgent-strip__chip-icon"
          size={14}
          strokeWidth={1.9}
          aria-hidden="true"
        />
      );
  }
}

/** 紧急事项始终排成一行，优先展示最紧急的一项；其余事项采用同源表面与语境图标保持视觉统一。 */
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
        <AlertTriangle
          className="home-urgent-strip__icon"
          size={15}
          strokeWidth={2}
          aria-hidden="true"
        />
        <strong className="home-urgent-strip__title">{primary.title}</strong>
        {primary.detail && (
          <span className="home-urgent-strip__detail tabular">
            {primary.detail}
          </span>
        )}
        <ChevronRight
          className="home-urgent-strip__chevron"
          size={15}
          strokeWidth={1.85}
          aria-hidden="true"
        />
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
          {renderSecondaryIcon(item.kind)}
          <span className="home-urgent-strip__chip-title">{item.title}</span>
          <ChevronRight
            className="home-urgent-strip__chevron"
            size={15}
            strokeWidth={1.85}
            aria-hidden="true"
          />
        </button>
      ))}
    </section>
  );
}
