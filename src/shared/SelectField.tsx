import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import { createPortal } from "react-dom";
import { Check, ChevronDown } from "lucide-react";
import "./SelectField.css";

export interface SelectFieldOption {
  value: string;
  label: string;
}

interface SelectFieldProps {
  value: string;
  options: readonly SelectFieldOption[];
  onChange: (nextValue: string) => void;
  placeholder?: string;
  ariaLabel?: string;
  disabled?: boolean;
  /** "md" 默认表单高度 (40px / 44px)；"sm" 紧凑区间选择器 (32px / 38px) */
  size?: "md" | "sm";
  className?: string;
  testId?: string;
}

interface MenuCoords {
  top?: number;
  bottom?: number;
  left: number;
  minWidth: number;
  maxWidth: number;
  maxHeight: number;
  placement: "down" | "up";
}

const MENU_GAP = 6;
const VIEWPORT_MARGIN = 10;
const MAX_MENU_HEIGHT = 256;

export function SelectField({
  value,
  options,
  onChange,
  placeholder = "请选择",
  ariaLabel,
  disabled = false,
  size = "md",
  className,
  testId,
}: SelectFieldProps) {
  const [open, setOpen] = useState(false);
  const [highlightedIndex, setHighlightedIndex] = useState<number>(-1);
  const [coords, setCoords] = useState<MenuCoords | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);

  const selectedIndex = options.findIndex((opt) => opt.value === value);
  const selectedOption = selectedIndex >= 0 ? options[selectedIndex] : null;

  const updateCoords = useCallback(() => {
    const trigger = triggerRef.current;
    if (!trigger) return;
    const rect = trigger.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const maxWidth = Math.max(0, vw - VIEWPORT_MARGIN * 2);
    const minWidth = Math.min(
      maxWidth,
      Math.max(rect.width, size === "sm" ? 88 : rect.width)
    );
    const menuRect = menuRef.current?.getBoundingClientRect();
    const measuredWidth =
      menuRect && menuRect.width > 0 ? Math.ceil(menuRect.width) : minWidth;
    const effectiveWidth = Math.min(
      maxWidth,
      Math.max(minWidth, measuredWidth)
    );
    const spaceBelow = vh - rect.bottom - MENU_GAP - VIEWPORT_MARGIN;
    const spaceAbove = rect.top - MENU_GAP - VIEWPORT_MARGIN;
    const estimatedHeight = Math.min(
      MAX_MENU_HEIGHT,
      options.length * 38 + 10
    );
    const shouldFlipUp =
      spaceBelow < estimatedHeight && spaceAbove > spaceBelow;
    // 菜单宽度超出触发器右侧可用空间时，优先贴齐触发器右边缘并夹紧在视口安全边距内
    const preferredLeft =
      rect.left + effectiveWidth > vw - VIEWPORT_MARGIN
        ? rect.right - effectiveWidth
        : rect.left;
    const clampedLeft = Math.max(
      VIEWPORT_MARGIN,
      Math.min(preferredLeft, vw - effectiveWidth - VIEWPORT_MARGIN)
    );

    const nextCoords: MenuCoords = shouldFlipUp
      ? {
          bottom: vh - rect.top + MENU_GAP,
          left: clampedLeft,
          minWidth,
          maxWidth,
          maxHeight: Math.max(120, Math.min(MAX_MENU_HEIGHT, spaceAbove)),
          placement: "up",
        }
      : {
          top: rect.bottom + MENU_GAP,
          left: clampedLeft,
          minWidth,
          maxWidth,
          maxHeight: Math.max(120, Math.min(MAX_MENU_HEIGHT, spaceBelow)),
          placement: "down",
        };

    setCoords((prev) => {
      if (
        prev &&
        prev.top === nextCoords.top &&
        prev.bottom === nextCoords.bottom &&
        prev.left === nextCoords.left &&
        prev.minWidth === nextCoords.minWidth &&
        prev.maxWidth === nextCoords.maxWidth &&
        prev.maxHeight === nextCoords.maxHeight &&
        prev.placement === nextCoords.placement
      ) {
        return prev;
      }
      return nextCoords;
    });
  }, [options.length, size]);

  const openMenu = useCallback(() => {
    if (disabled || options.length === 0) return;
    setHighlightedIndex(selectedIndex >= 0 ? selectedIndex : 0);
    setOpen(true);
  }, [disabled, options.length, selectedIndex]);

  const closeMenu = useCallback((restoreFocus = false) => {
    setOpen(false);
    setCoords(null);
    if (restoreFocus) {
      triggerRef.current?.focus();
    }
  }, []);

  const handleSelectOption = useCallback(
    (nextValue: string) => {
      onChange(nextValue);
      closeMenu(true);
    },
    [onChange, closeMenu]
  );

  const menuMounted = open && coords !== null;

  useLayoutEffect(() => {
    if (!open) return;
    updateCoords();
  }, [open, updateCoords]);

  // 菜单 Portal 挂载或选项变化后，按真实渲染宽度同步做二次夹紧（绘制前完成）
  useLayoutEffect(() => {
    if (!menuMounted) return;
    updateCoords();
  }, [menuMounted, options, updateCoords]);

  // 菜单展开后将当前选中项滚动进视野
  useEffect(() => {
    if (!open || !coords || !menuRef.current) return;
    const activeEl = menuRef.current.querySelector<HTMLElement>(
      '[aria-selected="true"]'
    );
    if (activeEl && typeof activeEl.scrollIntoView === "function") {
      activeEl.scrollIntoView({ block: "nearest" });
    }
  }, [open, coords]);

  useEffect(() => {
    if (!open) return;

    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (
        target &&
        (triggerRef.current?.contains(target) || menuRef.current?.contains(target))
      ) {
        return;
      }
      closeMenu(false);
    };

    const handleKeyDownCapture = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        closeMenu(true);
      }
    };

    const handleViewportChange = (event: Event) => {
      if (
        event.type === "scroll" &&
        event.target instanceof Node &&
        menuRef.current?.contains(event.target)
      ) {
        return;
      }
      updateCoords();
    };

    document.addEventListener("pointerdown", handlePointerDown, true);
    window.addEventListener("keydown", handleKeyDownCapture, true);
    window.addEventListener("resize", handleViewportChange);
    window.addEventListener("scroll", handleViewportChange, true);
    return () => {
      document.removeEventListener("pointerdown", handlePointerDown, true);
      window.removeEventListener("keydown", handleKeyDownCapture, true);
      window.removeEventListener("resize", handleViewportChange);
      window.removeEventListener("scroll", handleViewportChange, true);
    };
  }, [open, closeMenu, updateCoords]);

  const handleTriggerKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>) => {
    if (disabled) return;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      if (!open) {
        openMenu();
        return;
      }
      setHighlightedIndex((prev) => {
        if (options.length === 0) return -1;
        const delta = event.key === "ArrowDown" ? 1 : -1;
        const start = prev < 0 ? 0 : prev;
        return (start + delta + options.length) % options.length;
      });
    } else if (event.key === "Home" && open) {
      event.preventDefault();
      setHighlightedIndex(0);
    } else if (event.key === "End" && open) {
      event.preventDefault();
      setHighlightedIndex(options.length - 1);
    } else if ((event.key === "Enter" || event.key === " ") && open) {
      event.preventDefault();
      const targetOpt = options[highlightedIndex];
      if (targetOpt) {
        handleSelectOption(targetOpt.value);
      } else {
        closeMenu(true);
      }
    } else if (event.key === "Tab" && open) {
      closeMenu(false);
    }
  };

  const menuStyle: CSSProperties | undefined = coords
    ? {
        top: coords.top,
        bottom: coords.bottom,
        left: coords.left,
        minWidth: coords.minWidth,
        maxWidth: coords.maxWidth,
        maxHeight: coords.maxHeight,
      }
    : undefined;

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        role="combobox"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label={ariaLabel}
        disabled={disabled}
        data-value={value}
        data-testid={testId}
        className={[
          "select-field",
          `select-field--${size}`,
          open ? "is-open" : "",
          className ?? "",
        ]
          .filter(Boolean)
          .join(" ")}
        onClick={() => (open ? closeMenu(false) : openMenu())}
        onKeyDown={handleTriggerKeyDown}
      >
        <span className="select-field__value">
          {selectedOption ? selectedOption.label : placeholder}
        </span>
        <ChevronDown
          size={size === "sm" ? 14 : 16}
          strokeWidth={1.9}
          className={`select-field__chevron${open ? " is-open" : ""}`}
          aria-hidden="true"
        />
      </button>

      {open &&
        coords &&
        typeof document !== "undefined" &&
        createPortal(
          <div
            ref={menuRef}
            role="listbox"
            aria-label={ariaLabel}
            className={`select-field__menu select-field__menu--${coords.placement}`}
            style={menuStyle}
            data-testid={testId ? `${testId}-menu` : undefined}
          >
            {options.map((opt, idx) => {
              const isSelected = opt.value === value;
              const isHighlighted = idx === highlightedIndex;
              return (
                <button
                  key={opt.value}
                  type="button"
                  role="option"
                  aria-selected={isSelected}
                  className={[
                    "select-field__option",
                    isSelected ? "is-selected" : "",
                    isHighlighted ? "is-highlighted" : "",
                  ]
                    .filter(Boolean)
                    .join(" ")}
                  onMouseEnter={() => setHighlightedIndex(idx)}
                  onClick={() => handleSelectOption(opt.value)}
                >
                  <span className="select-field__option-label">{opt.label}</span>
                  {isSelected && (
                    <Check
                      size={14}
                      strokeWidth={2.2}
                      className="select-field__check"
                      aria-hidden="true"
                    />
                  )}
                </button>
              );
            })}
          </div>,
          document.body
        )}
    </>
  );
}
