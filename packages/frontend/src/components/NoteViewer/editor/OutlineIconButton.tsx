import { useRef, useState, type MouseEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";

export interface OutlineIconButtonProps {
  readonly label: string;
  readonly className: string;
  readonly disabled?: boolean;
  readonly ariaExpanded?: boolean;
  readonly onClick: () => void;
  readonly children: ReactNode;
}

interface TooltipState {
  readonly text: string;
  readonly left: number;
  readonly top: number;
  readonly above: boolean;
}

const TOOLTIP_MARGIN_PX = 8;
const TOOLTIP_MAX_WIDTH_PX = 240;

function computeTooltipPosition(button: HTMLElement, text: string): TooltipState {
  const rect = button.getBoundingClientRect();
  const viewportWidth = window.innerWidth || 1024;
  const viewportHeight = window.innerHeight || 768;
  const estimatedWidth = Math.min(TOOLTIP_MAX_WIDTH_PX, Math.max(48, text.length * 12 + 20));
  const halfWidth = estimatedWidth / 2;
  const rawCenter = rect.left + rect.width / 2;
  const minCenter = TOOLTIP_MARGIN_PX + halfWidth;
  const maxCenter = Math.max(minCenter, viewportWidth - TOOLTIP_MARGIN_PX - halfWidth);
  const left = Math.min(Math.max(rawCenter, minCenter), maxCenter);
  const above = rect.bottom + 48 > viewportHeight && rect.top > 48;
  return {
    text,
    left,
    top: above ? rect.top - 6 : rect.bottom + 6,
    above,
  };
}

/**
 * 图标按钮：常驻显示图标，鼠标悬停 / 键盘聚焦时在按钮附近浮出中文功能说明。
 * 悬停事件挂在外层锚点上，这样原生 disabled 的按钮也能展示说明。
 */
export function OutlineIconButton({
  label,
  className,
  disabled = false,
  ariaExpanded,
  onClick,
  children,
}: OutlineIconButtonProps) {
  const anchorRef = useRef<HTMLSpanElement | null>(null);
  const [tooltip, setTooltip] = useState<TooltipState | null>(null);

  const showTooltip = (): void => {
    const button = anchorRef.current?.querySelector("button");
    if (!button) return;
    setTooltip(computeTooltipPosition(button, label));
  };

  const handleMouseOut = (event: MouseEvent<HTMLSpanElement>): void => {
    const nextTarget = event.relatedTarget;
    if (nextTarget instanceof Node && event.currentTarget.contains(nextTarget)) return;
    setTooltip(null);
  };

  return (
    <>
      <span
        ref={anchorRef}
        className="note-outline-icon-wrap"
        data-tooltip={label}
        onMouseOver={showTooltip}
        onMouseOut={handleMouseOut}
        onFocus={showTooltip}
        onBlur={() => setTooltip(null)}
      >
        <button
          type="button"
          className={className}
          aria-label={label}
          aria-expanded={ariaExpanded}
          disabled={disabled}
          onClick={onClick}
        >
          {children}
        </button>
      </span>
      {tooltip
        ? createPortal(
            <span
              role="tooltip"
              className={tooltip.above ? "note-outline-tooltip note-outline-tooltip-above" : "note-outline-tooltip"}
              style={{ left: tooltip.left, top: tooltip.top }}
            >
              {tooltip.text}
            </span>,
            document.body,
          )
        : null}
    </>
  );
}