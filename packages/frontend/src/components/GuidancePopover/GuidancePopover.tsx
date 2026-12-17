import { useEffect, useCallback } from "react";
import { useIsMobile } from "../../contexts/DeviceContext.js";
import type { GuidanceWord } from "@knowledge-world/shared";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface GuidancePopoverProps {
  nodeLabel: string;
  words: GuidanceWord[];
  anchorRect: DOMRect;
  onWordClick: (word: GuidanceWord) => void;
  onClose: () => void;
}

// ---------------------------------------------------------------------------
// Chip styles (shared with ChatPanel guidance chips)
// ---------------------------------------------------------------------------

const chipStyle: React.CSSProperties = {
  padding: "4px 12px",
  border: "1px solid #d9d9d9",
  borderRadius: 14,
  background: "#f8f8f8",
  cursor: "pointer",
  color: "#333",
  whiteSpace: "nowrap",
  lineHeight: 1.5,
  fontSize: 13,
};

const mobileChipStyle: React.CSSProperties = {
  ...chipStyle,
  fontSize: 12,
  padding: "6px 14px",
};

// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------

export function GuidancePopover({ nodeLabel, words, anchorRect, onWordClick, onClose }: GuidancePopoverProps) {
  const isMobile = useIsMobile();

  // Close on outside click or touch
  const handleOutsideInteraction = useCallback((e: MouseEvent | TouchEvent) => {
    if (!(e.target as HTMLElement).closest(".guidance-popover")) {
      onClose();
    }
  }, [onClose]);

  useEffect(() => {
    document.addEventListener("mousedown", handleOutsideInteraction);
    document.addEventListener("touchstart", handleOutsideInteraction);
    return () => {
      document.removeEventListener("mousedown", handleOutsideInteraction);
      document.removeEventListener("touchstart", handleOutsideInteraction);
    };
  }, [handleOutsideInteraction]);

  if (words.length === 0) return null;

  // --- Mobile: bottom sheet ---
  if (isMobile) {
    return (
      <div className="guidance-popover" style={{
        position: "fixed",
        bottom: 0,
        left: 0,
        right: 0,
        background: "#fff",
        borderTopLeftRadius: 16,
        borderTopRightRadius: 16,
        padding: "16px 12px 24px",
        boxShadow: "0 -2px 12px rgba(0,0,0,0.12)",
        zIndex: 10000,
      }}>
        {/* Drag handle indicator */}
        <div style={{
          width: 36,
          height: 4,
          borderRadius: 2,
          background: "#ddd",
          margin: "0 auto 12px",
        }} />

        <div style={{ fontSize: 13, color: "#666", marginBottom: 10 }}>
          {nodeLabel}：
        </div>
        <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
          {words.map((w, i) => (
            <button
              key={i}
              onClick={(e) => { e.stopPropagation(); onWordClick(w); }}
              style={mobileChipStyle}
            >
              {w.text}
            </button>
          ))}
        </div>

        {/* Overlay backdrop for mobile — tap to close */}
        <div
          onClick={onClose}
          style={{
            position: "fixed",
            inset: 0,
            zIndex: -1,
            background: "rgba(0,0,0,0.2)",
          }}
        />
      </div>
    );
  }

  // --- Desktop: floating popover ---
  const POPOVER_WIDTH = 220;
  const GAP = 8;

  // Position: prefer right of anchor, flip left if not enough space
  const shouldFlipLeft = anchorRect.right + GAP + POPOVER_WIDTH > window.innerWidth;
  const left = shouldFlipLeft
    ? Math.max(8, anchorRect.left - GAP - POPOVER_WIDTH)
    : anchorRect.right + GAP;

  // Vertical: align with top of anchor, but ensure it stays in viewport
  const top = Math.max(8, Math.min(anchorRect.top, window.innerHeight - 200));

  return (
    <div className="guidance-popover" style={{
      position: "fixed",
      left,
      top,
      background: "#fff",
      borderRadius: 12,
      padding: "12px",
      boxShadow: "0 2px 12px rgba(0,0,0,0.12)",
      zIndex: 10000,
      minWidth: 180,
      maxWidth: POPOVER_WIDTH,
    }}>
      <div style={{ fontSize: 12, color: "#999", marginBottom: 8 }}>
        {nodeLabel}：
      </div>
      <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
        {words.map((w, i) => (
          <button
            key={i}
            onClick={(e) => { e.stopPropagation(); onWordClick(w); }}
            style={{
              ...chipStyle,
              width: "100%",
              textAlign: "left",
              whiteSpace: "normal",
            }}
          >
            {w.text}
          </button>
        ))}
      </div>
    </div>
  );
}
