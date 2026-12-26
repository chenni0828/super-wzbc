import { useRef, useState, type PointerEvent } from "react";
import { Eraser, GripVertical, Hand, Minus, Pencil, Plus, Scan, Trash2, Undo2, X } from "lucide-react";
import { MAX_ZOOM, MIN_ZOOM, type DrawingTool } from "./drawing";
import { capturePointer } from "./useScratchpadInput";

interface ToolbarProps {
  tool: DrawingTool;
  onTool: (tool: DrawingTool) => void;
  canUndo: boolean;
  canClear: boolean;
  onUndo: () => void;
  onClear: () => void;
  zoom: number;
  onZoom: (factor: number) => void;
  onReset: () => void;
  onFit: () => void;
  onClose: () => void;
}

function clamp(value: number) {
  return Math.max(0, Math.min(1, value));
}

export function ScratchpadToolbar({
  tool, onTool, canUndo, canClear, onUndo, onClear, zoom, onZoom, onReset, onFit, onClose,
}: ToolbarProps) {
  // 位置是工具栏可移动范围内的比例，旋转屏幕后仍在安全区内。
  const [position, setPosition] = useState({ x: 0.5, y: 1 });
  const drag = useRef<{
    id: number;
    startX: number;
    startY: number;
    width: number;
    height: number;
    origin: typeof position;
  } | null>(null);
  const moved = useRef(false);

  const startDrag = (event: PointerEvent<HTMLButtonElement>) => {
    if (event.button !== 0 || drag.current) return;
    const bar = event.currentTarget.parentElement;
    const area = bar?.parentElement;
    if (!bar || !area) return;
    capturePointer(event);
    moved.current = false;
    drag.current = {
      id: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      width: Math.max(1, area.clientWidth - bar.offsetWidth),
      height: Math.max(1, area.clientHeight - bar.offsetHeight),
      origin: position,
    };
  };

  const move = (event: PointerEvent<HTMLButtonElement>) => {
    const start = drag.current;
    if (!start || start.id !== event.pointerId) return;
    const dx = event.clientX - start.startX;
    const dy = event.clientY - start.startY;
    if (!moved.current && Math.hypot(dx, dy) < 4) return;
    moved.current = true;
    setPosition({
      x: clamp(start.origin.x + dx / start.width),
      y: clamp(start.origin.y + dy / start.height),
    });
  };

  const endDrag = (event: PointerEvent<HTMLButtonElement>) => {
    if (drag.current?.id === event.pointerId) drag.current = null;
  };

  const left = position.x * 100;
  const top = position.y * 100;
  return (
    <div className="qb-scratchpad__bounds">
      <div
        className={`qb-scratchpad__tools${tool === "move" || zoom !== 1 ? " is-adjusting" : ""}`}
        role="group"
        aria-label="草稿纸工具"
        style={{ left: `${left}%`, top: `${top}%`, transform: `translate(-${left}%, -${top}%)` }}
      >
        <button
          type="button"
          className="qb-scratchpad__grip"
          aria-label="移动工具栏"
          title="拖动工具栏，点击切换上下位置"
          onPointerDown={startDrag}
          onPointerMove={move}
          onPointerUp={endDrag}
          onPointerCancel={endDrag}
          onLostPointerCapture={endDrag}
          onPointerLeave={(event) => {
            if (!event.currentTarget.hasPointerCapture?.(event.pointerId)) endDrag(event);
          }}
          onClick={(event) => {
            if (!moved.current || event.detail === 0) {
              setPosition({ x: 0.5, y: position.y >= 0.5 ? 0 : 1 });
            }
          }}
        >
          <GripVertical size={18} aria-hidden="true" />
        </button>
        <button type="button" aria-label="画笔" title="画笔" aria-pressed={tool === "pen"}
          onClick={() => onTool("pen")}>
          <Pencil size={17} aria-hidden="true" />
        </button>
        <button type="button" aria-label="橡皮擦" title="橡皮擦" aria-pressed={tool === "eraser"}
          onClick={() => onTool("eraser")}>
          <Eraser size={17} aria-hidden="true" />
        </button>
        <button type="button" aria-label="移动与缩放" title="移动与缩放（空格拖动，滚轮缩放）"
          aria-pressed={tool === "move"} onClick={() => onTool(tool === "move" ? "pen" : "move")}>
          <Hand size={17} aria-hidden="true" />
        </button>
        <span className="qb-scratchpad__separator" aria-hidden="true" />
        <button type="button" aria-label="撤销笔迹" aria-keyshortcuts="Control+Z Meta+Z"
          title="撤销笔迹 (Ctrl+Z)" disabled={!canUndo} onClick={onUndo}>
          <Undo2 size={17} aria-hidden="true" />
        </button>
        <button type="button" aria-label="清空本题草稿" title="清空本题草稿（可撤销）"
          disabled={!canClear} onClick={onClear}>
          <Trash2 size={17} aria-hidden="true" />
        </button>
        <div className="qb-scratchpad__zoom">
          <span className="qb-scratchpad__separator" aria-hidden="true" />
          <button type="button" aria-label="缩小" title="缩小" disabled={zoom <= MIN_ZOOM}
            onClick={() => onZoom(1 / 1.25)}>
            <Minus size={16} aria-hidden="true" />
          </button>
          <button type="button" className="qb-scratchpad__scale tabular"
            aria-label="恢复原始大小和位置" title="恢复原始大小和位置" onClick={onReset}>
            {Math.max(1, Math.round(zoom * 100))}%
          </button>
          <button type="button" aria-label="放大" title="放大" disabled={zoom >= MAX_ZOOM}
            onClick={() => onZoom(1.25)}>
            <Plus size={16} aria-hidden="true" />
          </button>
          <button type="button" aria-label="显示全部笔迹" title="显示全部笔迹" onClick={onFit}>
            <Scan size={17} aria-hidden="true" />
          </button>
        </div>
        <span className="qb-scratchpad__separator" aria-hidden="true" />
        <button type="button" className="qb-scratchpad__exit" onClick={onClose}>
          <X size={16} aria-hidden="true" />
          <span>退出草稿</span>
        </button>
      </div>
    </div>
  );
}
