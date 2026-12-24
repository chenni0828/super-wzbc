import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { ChevronLeft, ChevronRight } from "lucide-react";

interface HomeMetricsDeckProps {
  cardCount: number;
  children: ReactNode;
}

function prefersReducedMotion(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return false;
  }
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

/**
 * 首页指标卡容器：
 * - 宽屏桌面（>= 1200px）位于右侧边栏，纵向单列全展开；
 * - 窄桌面与移动端（< 1200px）保持舒适 2 列槽位，超过 2 张卡时支持手势横滑与下方指示器平滑切换。
 */
export function HomeMetricsDeck({ cardCount, children }: HomeMetricsDeckProps) {
  const [measuredCount, setMeasuredCount] = useState(cardCount);
  const [entering, setEntering] = useState(true);
  const [activeStop, setActiveStop] = useState(0);
  const trackRef = useRef<HTMLDivElement | null>(null);
  const rafRef = useRef<number | null>(null);
  const programmaticUntilRef = useRef(0);

  useLayoutEffect(() => {
    const el = trackRef.current;
    if (!el) return;
    const count = el.querySelectorAll(":scope > .metric-card").length;
    setMeasuredCount((prev) => (prev === count ? prev : count));
  }, [children]);

  useEffect(() => {
    const timer = window.setTimeout(() => setEntering(false), 700);
    return () => window.clearTimeout(timer);
  }, []);

  const effectiveCount = Math.max(1, measuredCount);
  const stopCount = Math.max(1, effectiveCount - 1);

  useEffect(() => {
    setActiveStop((prev) => Math.min(prev, stopCount - 1));
  }, [stopCount]);

  useEffect(() => {
    return () => {
      if (rafRef.current !== null && typeof window !== "undefined") {
        window.cancelAnimationFrame(rafRef.current);
      }
    };
  }, []);

  const getStepWidth = useCallback(
    (el: HTMLDivElement): number => {
      const cards = el.querySelectorAll<HTMLElement>(":scope > .metric-card");
      if (cards.length >= 2) {
        const delta = cards[1].offsetLeft - cards[0].offsetLeft;
        if (delta > 0) return delta;
      }
      if (cards.length >= 1 && cards[0].offsetWidth > 0) {
        return cards[0].offsetWidth;
      }
      const maxScroll = el.scrollWidth - el.clientWidth;
      return stopCount > 1 && maxScroll > 0 ? maxScroll / (stopCount - 1) : 0;
    },
    [stopCount]
  );

  const goToStop = useCallback(
    (nextIndex: number) => {
      const clamped = Math.max(0, Math.min(stopCount - 1, nextIndex));
      setActiveStop(clamped);
      programmaticUntilRef.current = Date.now() + 300;

      const el = trackRef.current;
      if (!el) return;
      const step = getStepWidth(el);
      const targetLeft = clamped * step;
      if (typeof el.scrollTo === "function") {
        el.scrollTo({
          left: targetLeft,
          behavior: prefersReducedMotion() ? "auto" : "smooth",
        });
      } else {
        el.scrollLeft = targetLeft;
      }
    },
    [getStepWidth, stopCount]
  );

  const handleScroll = useCallback(() => {
    if (Date.now() < programmaticUntilRef.current) return;
    if (typeof window === "undefined") return;
    if (rafRef.current !== null) return;

    rafRef.current = window.requestAnimationFrame(() => {
      rafRef.current = null;
      const el = trackRef.current;
      if (!el) return;
      const step = getStepWidth(el);
      if (step <= 0) return;
      const next = Math.max(
        0,
        Math.min(stopCount - 1, Math.round(el.scrollLeft / step))
      );
      setActiveStop((prev) => (prev === next ? prev : next));
    });
  }, [getStepWidth, stopCount]);

  return (
    <section
      className={`home-metrics${entering ? " is-entering" : ""}`}
      aria-label="快捷指标"
      data-testid="home-metrics-deck"
      data-active-stop={activeStop}
      data-scrollable={stopCount > 1 ? "true" : "false"}
    >
      <div
        ref={trackRef}
        className="home-metrics__track"
        onScroll={handleScroll}
        data-testid="home-metrics-track"
      >
        {children}
      </div>

      {stopCount > 1 && (
        <div
          className="home-metrics__controls"
          aria-label="切换指标卡片"
          data-testid="home-metrics-controls"
        >
          <button
            type="button"
            className="home-metrics__arrow"
            onClick={() => goToStop(activeStop - 1)}
            disabled={activeStop <= 0}
            aria-label="上一组指标"
            data-testid="home-metrics-prev"
          >
            <ChevronLeft size={14} strokeWidth={2} aria-hidden="true" />
          </button>

          <div
            className="home-metrics__dots"
            data-testid="home-metrics-dots"
          >
            {Array.from({ length: stopCount }, (_, index) => {
              const active = index === activeStop;
              return (
                <button
                  key={index}
                  type="button"
                  className="home-metrics__dot-btn"
                  aria-label={`切换到第 ${index + 1} 组指标`}
                  aria-pressed={active}
                  onClick={() => goToStop(index)}
                  data-testid={`home-metrics-dot-${index}`}
                >
                  <span
                    className={`home-metrics__dot${active ? " is-active" : ""}`}
                    aria-hidden="true"
                  />
                </button>
              );
            })}
          </div>

          <button
            type="button"
            className="home-metrics__arrow"
            onClick={() => goToStop(activeStop + 1)}
            disabled={activeStop >= stopCount - 1}
            aria-label="下一组指标"
            data-testid="home-metrics-next"
          >
            <ChevronRight size={14} strokeWidth={2} aria-hidden="true" />
          </button>
        </div>
      )}
    </section>
  );
}
