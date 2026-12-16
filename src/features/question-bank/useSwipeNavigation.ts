import { useRef, type TouchEventHandler } from "react";

interface UseSwipeNavigationOptions {
  enabled?: boolean;
  onPrev: () => void;
  onNext: () => void;
  thresholdPx?: number;
}

/**
 * 轻量原生水平滑动切题手势（左滑下一题、右滑上一题）：
 * - 仅在水平位移超过阈值且明显大于纵向滚动斜率时触发，避免干扰页面滚动；
 * - 输入框、文本域内或存在文本选区时自动跳过，防止误触。
 */
export function useSwipeNavigation({
  enabled = true,
  onPrev,
  onNext,
  thresholdPx = 56,
}: UseSwipeNavigationOptions): {
  onTouchStart: TouchEventHandler<HTMLElement>;
  onTouchEnd: TouchEventHandler<HTMLElement>;
} {
  const startRef = useRef<{ x: number; y: number; time: number } | null>(null);

  const onTouchStart: TouchEventHandler<HTMLElement> = (event) => {
    if (!enabled || event.touches.length !== 1) {
      startRef.current = null;
      return;
    }
    const target = event.target as HTMLElement | null;
    if (
      target &&
      (target.tagName === "INPUT" ||
        target.tagName === "TEXTAREA" ||
        target.isContentEditable)
    ) {
      startRef.current = null;
      return;
    }
    const touch = event.touches[0];
    startRef.current = {
      x: touch.clientX,
      y: touch.clientY,
      time: Date.now(),
    };
  };

  const onTouchEnd: TouchEventHandler<HTMLElement> = (event) => {
    const start = startRef.current;
    startRef.current = null;
    if (!enabled || !start || event.changedTouches.length !== 1) return;

    const elapsed = Date.now() - start.time;
    if (elapsed > 750) return;

    if (typeof window !== "undefined") {
      const selected = window.getSelection?.()?.toString();
      if (selected && selected.trim().length > 0) return;
    }

    const touch = event.changedTouches[0];
    const dx = touch.clientX - start.x;
    const dy = touch.clientY - start.y;
    const absX = Math.abs(dx);
    const absY = Math.abs(dy);

    if (absX >= thresholdPx && absX > absY * 1.6) {
      if (dx < 0) {
        onNext();
      } else {
        onPrev();
      }
    }
  };

  return { onTouchStart, onTouchEnd };
}
