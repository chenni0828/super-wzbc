import { useCallback, useEffect, useRef, useState, type PointerEvent, type RefObject } from "react";
import { hasInk, type createDrawingSurface, type DrawingTool, type Point, type Sketch, type Stroke } from "./drawing";

type Surface = ReturnType<typeof createDrawingSurface>;
type Action =
  | { kind: "draw"; id: number; stroke: Stroke; origin: Point; moved: boolean }
  | { kind: "pan"; id: number; update: (to: Point) => void }
  | { kind: "pinch"; span: number; update: (to: Point, factor: number) => void };

function point(event: PointerEvent): Point {
  return { x: event.clientX, y: event.clientY };
}

function midpoint(a: Point, b: Point): Point {
  return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
}

function distance(a: Point, b: Point) {
  return Math.max(1, Math.hypot(a.x - b.x, a.y - b.y));
}

export function useScratchpadInput(
  canvasRef: RefObject<HTMLCanvasElement | null>,
  surface: RefObject<Surface | null>,
  sketch: Sketch,
) {
  const { history } = sketch;
  const active = useRef<Action | null>(null);
  const touches = useRef(new Map<number, Point>());
  const [tool, setTool] = useState<DrawingTool>("pen");
  const [spaceHeld, setSpaceHeld] = useState(false);
  const [count, setCount] = useState(history.length);

  const undo = useCallback(() => {
    active.current = null;
    history.pop();
    surface.current?.redraw();
    setCount(history.length);
  }, [history, surface]);

  const clear = () => {
    active.current = null;
    history.push("clear");
    surface.current?.redraw();
    setCount(history.length);
  };

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const wheel = (event: WheelEvent) => {
      event.preventDefault();
      if (active.current || touches.current.size) return;
      const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? canvas.clientHeight : 1;
      const delta = Math.max(-200, Math.min(200, event.deltaY * unit));
      const cursor = { x: event.clientX, y: event.clientY };
      surface.current?.zoomBy(Math.exp(-delta * 0.002), cursor);
    };
    const keyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.altKey || event.isComposing) return;
      const dialog = event.target instanceof Element && event.target.closest('[role="dialog"]');
      if (dialog && !dialog.contains(canvas)) return;
      if (event.code === "Space" || event.key === " ") {
        event.preventDefault();
        setSpaceHeld(true);
      } else if (!event.shiftKey && (event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "z") {
        event.preventDefault();
        undo();
      }
    };
    const keyUp = (event: KeyboardEvent) => {
      if (event.code === "Space" || event.key === " ") setSpaceHeld(false);
    };
    const blur = () => {
      active.current = null;
      touches.current.clear();
      setSpaceHeld(false);
    };
    canvas.addEventListener("wheel", wheel, { passive: false });
    window.addEventListener("keydown", keyDown);
    window.addEventListener("keyup", keyUp);
    window.addEventListener("blur", blur);
    return () => {
      canvas.removeEventListener("wheel", wheel);
      window.removeEventListener("keydown", keyDown);
      window.removeEventListener("keyup", keyUp);
      window.removeEventListener("blur", blur);
    };
  }, [canvasRef, surface, undo]);

  const start = (event: PointerEvent<HTMLCanvasElement>) => {
    if (event.button !== 0 || !surface.current) return;
    const id = event.pointerId;
    const fingers = touches.current;
    const touch = event.pointerType === "touch";
    if (active.current && !fingers.size) return;
    if (fingers.size && (!touch || fingers.size >= 2)) return;
    event.preventDefault();
    capturePointer(event);
    if (touch) fingers.set(id, point(event));
    if (fingers.size === 2) {
      // 只撤掉双指起手时的触点。已经实际书写的线条，即使尚未抬手也保留。
      if (active.current?.kind === "draw" && !active.current.moved) undo();
      const [a, b] = fingers.values();
      active.current = {
        kind: "pinch", span: distance(a, b), update: surface.current.startTransform(midpoint(a, b)),
      };
    } else if (spaceHeld || tool === "move") {
      active.current = { kind: "pan", id, update: surface.current.startTransform(point(event)) };
    } else if (tool === "pen" || hasInk(sketch)) {
      active.current = {
        kind: "draw", id, origin: point(event), moved: false,
        stroke: surface.current.begin(tool, event.nativeEvent),
      };
      setCount(history.length);
    }
  };

  const move = (event: PointerEvent<HTMLCanvasElement>) => {
    const fingers = touches.current;
    const action = active.current;
    const now = point(event);
    if (fingers.has(event.pointerId)) fingers.set(event.pointerId, now);
    if (!action) return;
    if (action.kind === "pinch") {
      if (!fingers.has(event.pointerId)) return;
      const [a, b] = fingers.values();
      action.update(midpoint(a, b), distance(a, b) / action.span);
    } else if (action.id !== event.pointerId) {
      return;
    } else if (action.kind === "pan") {
      action.update(now);
    } else {
      if (!action.moved && distance(now, action.origin) >= 4) action.moved = true;
      surface.current?.append(action.stroke, event.nativeEvent);
    }
  };

  const stop = (event: PointerEvent<HTMLCanvasElement>) => {
    // 双指松开一根后等待重新落笔，避免把剩余手指的移动误记为书写。
    const lifted = touches.current.delete(event.pointerId);
    const action = active.current;
    if (action?.kind === "pinch" ? lifted : action?.id === event.pointerId) active.current = null;
  };

  return {
    tool: spaceHeld ? "move" as const : tool,
    setTool, undo, clear, canUndo: count > 0,
    canvasEvents: {
      onPointerDown: start,
      onPointerMove: move,
      onPointerUp: (event: PointerEvent<HTMLCanvasElement>) => { move(event); stop(event); },
      onPointerCancel: stop,
      onLostPointerCapture: stop,
      onPointerLeave: (event: PointerEvent<HTMLCanvasElement>) => {
        if (!event.currentTarget.hasPointerCapture?.(event.pointerId)) stop(event);
      },
    },
  };
}

export function capturePointer(event: PointerEvent<HTMLElement>) {
  try {
    event.currentTarget.setPointerCapture?.(event.pointerId);
  } catch {
    // 部分 WebView 在指针已取消时拒绝捕获，离开区域即结束本次手势。
  }
}
