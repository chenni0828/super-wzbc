import { useLayoutEffect, useRef, useState } from "react";
import { PencilLine } from "lucide-react";
import { ModalSheet } from "../../../shared/ModalSheet";
import { useBankModalNotice } from "../useBankNotice";
import { createDrawingSurface, hasInk, type ScratchpadBook, type Sketch } from "./drawing";
import { ScratchpadToolbar } from "./ScratchpadToolbar";
import { useScratchpadInput } from "./useScratchpadInput";
import "./scratchpad.css";

interface ScratchpadProps {
  book: ScratchpadBook;
  pageId: string;
  open: boolean;
  disabled?: boolean;
  onOpen: () => void;
  onClose: () => void;
}

export function Scratchpad({ book, pageId, open, disabled, onOpen, onClose }: ScratchpadProps) {
  const sketch = book.get(pageId);
  const marked = sketch && hasInk(sketch);
  return (
    <>
      <button
        type="button"
        className={`qb-light-btn qb-scratchpad-trigger${marked ? " has-ink" : ""}`}
        disabled={disabled}
        aria-haspopup="dialog"
        aria-expanded={open}
        title={marked ? "查看本题草稿" : "打开草稿纸"}
        onClick={() => {
          if (!sketch) book.set(pageId, { history: [], center: { x: 0, y: 0 }, zoom: 1 });
          onOpen();
        }}
        data-testid="qb-scratchpad-btn"
      >
        <PencilLine size={15} strokeWidth={1.9} aria-hidden="true" />
        <span>草稿纸</span>
      </button>
      <ModalSheet
        open={open}
        onClose={onClose}
        ariaLabel="草稿纸"
        backdropClassName="qb-scratchpad-backdrop"
        panelClassName="qb-scratchpad"
        panelTestId="qb-scratchpad"
      >
        {sketch && <Drawing key={pageId} sketch={sketch} onClose={onClose} />}
      </ModalSheet>
    </>
  );
}

function Drawing({ sketch, onClose }: { sketch: Sketch; onClose: () => void }) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const surface = useRef<ReturnType<typeof createDrawingSurface> | null>(null);
  const [zoom, setZoom] = useState(sketch.zoom);
  const { tool, setTool, canUndo, undo, clear, canvasEvents } = useScratchpadInput(canvasRef, surface, sketch);
  const { noticeHost, setError } = useBankModalNotice(true);

  useLayoutEffect(() => {
    const canvas = canvasRef.current;
    const context = canvas?.getContext("2d");
    if (!canvas || !context) {
      setError("无法启用画布，请退出草稿后重试");
      return;
    }
    const drawing = createDrawingSurface(canvas, context, sketch, setZoom);
    surface.current = drawing;
    const resize = drawing.resize;
    resize();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(resize);
    observer?.observe(canvas);
    window.addEventListener("resize", resize);
    const theme = new MutationObserver(resize);
    theme.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    return () => {
      observer?.disconnect();
      theme.disconnect();
      window.removeEventListener("resize", resize);
      drawing.dispose();
      surface.current = null;
    };
  }, [sketch, setError]);

  return (
    <>
      <canvas
        ref={canvasRef}
        className={`qb-scratchpad__canvas is-${tool}`}
        aria-label="本题全屏手写区"
        {...canvasEvents}
        onContextMenu={(event) => event.preventDefault()}
      />
      <ScratchpadToolbar
        tool={tool}
        onTool={setTool}
        canUndo={canUndo}
        canClear={hasInk(sketch)}
        onUndo={undo}
        onClear={clear}
        zoom={zoom}
        onZoom={(factor) => surface.current?.zoomBy(factor)}
        onFit={() => surface.current?.fit()}
        onReset={() => surface.current?.reset()}
        onClose={onClose}
      />
      <div ref={noticeHost} />
    </>
  );
}
