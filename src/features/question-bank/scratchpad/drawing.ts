export type DrawingTool = "pen" | "eraser" | "move";
export interface Point { x: number; y: number }

export interface Stroke {
  tool: Exclude<DrawingTool, "move">;
  width: number;
  /** 纸面坐标 x、y 交替存放。移动视野无需改写任何笔迹。 */
  points: number[];
}

export interface Sketch {
  history: Array<Stroke | "clear">;
  center: Point;
  zoom: number;
  initialSize?: { width: number; height: number };
}
export type ScratchpadBook = Map<string, Sketch>;

export const MIN_ZOOM = 0.2;
export const MAX_ZOOM = 5;

function scaledZoom(start: number, factor: number) {
  // “显示全部”可以临时小于最小倍率，此时再次放大应当平滑地从当前倍率开始。
  return Math.min(MAX_ZOOM, Math.max(Math.min(MIN_ZOOM, start), start * factor));
}

export function hasInk(sketch: Sketch): boolean {
  return sketch.history.length > 0 && sketch.history.at(-1) !== "clear";
}

export function createDrawingSurface(
  canvas: HTMLCanvasElement, context: CanvasRenderingContext2D, sketch: Sketch,
  onZoom: (zoom: number) => void,
) {
  let bounds = canvas.getBoundingClientRect();
  let baseScale = 1;
  let frame = 0;
  const { history } = sketch;

  function toPaper(point: Point): Point {
    const scale = baseScale * sketch.zoom;
    return {
      x: (point.x - bounds.left - bounds.width / 2) / scale + sketch.center.x,
      y: (point.y - bounds.top - bounds.height / 2) / scale + sketch.center.y,
    };
  }

  function draw(stroke: Stroke, start = 0) {
    const { tool, points } = stroke;
    if (!points.length) return;
    const scale = baseScale * sketch.zoom;
    const left = bounds.width / 2 - sketch.center.x * scale;
    const top = bounds.height / 2 - sketch.center.y * scale;
    context.globalCompositeOperation = tool === "eraser" ? "destination-out" : "source-over";
    context.lineWidth = stroke.width * scale;
    context.beginPath();
    const x = left + points[start] * scale;
    const y = top + points[start + 1] * scale;
    context.moveTo(x, y);
    if (points.length === 2) {
      // 单击也能写小数点，橡皮轻点即可擦除。
      context.arc(x, y, context.lineWidth / 2, 0, Math.PI * 2);
      context.fill();
      return;
    }
    for (let i = start + 2; i < points.length; i += 2) {
      context.lineTo(left + points[i] * scale, top + points[i + 1] * scale);
    }
    context.stroke();
  }

  function redraw() {
    if (frame) cancelAnimationFrame(frame);
    frame = 0;
    context.clearRect(0, 0, bounds.width, bounds.height);
    for (let i = history.lastIndexOf("clear") + 1; i < history.length; i++) {
      const stroke = history[i];
      if (stroke !== "clear") draw(stroke);
    }
  }

  function resize() {
    bounds = canvas.getBoundingClientRect();
    if (!bounds.width || !bounds.height) return;
    sketch.initialSize ??= { width: bounds.width, height: bounds.height };
    baseScale = Math.min(bounds.width / sketch.initialSize.width, bounds.height / sketch.initialSize.height);
    const ratio = Math.min(window.devicePixelRatio || 1, 3);
    canvas.width = Math.round(bounds.width * ratio);
    canvas.height = Math.round(bounds.height * ratio);
    context.setTransform(canvas.width / bounds.width, 0, 0, canvas.height / bounds.height, 0, 0);
    context.lineCap = context.lineJoin = "round";
    context.strokeStyle = context.fillStyle = getComputedStyle(canvas).color;
    redraw();
  }

  function setView(center: Point, zoom: number) {
    sketch.center = center;
    sketch.zoom = zoom;
    onZoom(zoom);
    if (!frame) frame = requestAnimationFrame(redraw);
  }

  // 整次手势沿用起始锚点和倍率，避免双指交替触发移动事件时在缩放极限处漂移。
  function startTransform(from: Point) {
    const anchor = toPaper(from);
    const start = sketch.zoom;
    return (to: Point, factor = 1) => {
      const zoom = scaledZoom(start, factor);
      setView({
        x: anchor.x - (to.x - bounds.left - bounds.width / 2) / (baseScale * zoom),
        y: anchor.y - (to.y - bounds.top - bounds.height / 2) / (baseScale * zoom),
      }, zoom);
    };
  }

  function reset() {
    setView({ x: 0, y: 0 }, 1);
  }

  function fit() {
    let left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity;
    for (let i = history.lastIndexOf("clear") + 1; i < history.length; i++) {
      const stroke = history[i];
      if (stroke === "clear" || stroke.tool === "eraser") continue;
      const { points, width } = stroke;
      for (let p = 0; p < points.length; p += 2) {
        left = Math.min(left, points[p] - width / 2);
        right = Math.max(right, points[p] + width / 2);
        top = Math.min(top, points[p + 1] - width / 2);
        bottom = Math.max(bottom, points[p + 1] + width / 2);
      }
    }
    if (left === Infinity) return reset();
    const scale = Math.min(bounds.width / (right - left), bounds.height / (bottom - top));
    setView({ x: (left + right) / 2, y: (top + bottom) / 2 }, Math.min(1, scale * 0.9 / baseScale));
  }

  // 只绘制新到达的线段，移动过程中不刷新整个答题页。
  function append(stroke: Stroke, event: PointerEvent) {
    if (!bounds.width || !bounds.height) return;
    const points = stroke.points;
    const start = points.length;
    const samples = event.getCoalescedEvents?.();
    for (const sample of samples?.length ? samples : [event]) {
      const { x, y } = toPaper({ x: sample.clientX, y: sample.clientY });
      if (points.at(-2) !== x || points.at(-1) !== y) points.push(x, y);
    }
    if (points.length > start) draw(stroke, Math.max(0, start - 2));
  }

  function begin(tool: Stroke["tool"], event: PointerEvent) {
    if (frame) redraw();
    const width = (tool === "eraser" ? 22 : 2.7) / (baseScale * sketch.zoom);
    const stroke: Stroke = { tool, width, points: [] };
    history.push(stroke);
    append(stroke, event);
    return stroke;
  }

  return {
    resize, redraw, begin, append, startTransform, reset, fit,
    zoomBy: (factor: number, cursor?: Point) => {
      if (cursor) startTransform(cursor)(cursor, factor);
      else setView(sketch.center, scaledZoom(sketch.zoom, factor));
    },
    dispose: () => { if (frame) cancelAnimationFrame(frame); },
  };
}
