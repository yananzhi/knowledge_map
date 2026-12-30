/**
 * 笔记大纲图标集：18×18 线性描边，currentColor 自适应配色。
 */

const ICON_BASE_PROPS = {
  viewBox: "0 0 18 18",
  fill: "none",
  stroke: "currentColor",
  strokeLinecap: "round",
  strokeLinejoin: "round",
  "aria-hidden": true,
  focusable: "false",
} as const;

export function OutlineLocateIcon() {
  return (
    <svg {...ICON_BASE_PROPS} strokeWidth={1.6} className="note-outline-icon">
      <circle cx="9" cy="9" r="4.2" />
      <circle cx="9" cy="9" r="1.15" fill="currentColor" stroke="none" />
      <path d="M9 1.5v2.3M9 14.2v2.3M1.5 9h2.3M14.2 9h2.3" />
    </svg>
  );
}

const LEVEL_BARS = ["M2 4h8", "M4.5 9h5.5", "M7 14h3"] as const;

const LEVEL_DIGIT_PATHS = {
  1: "M12.4 7.4l1.2-.9v5.5",
  2: "M12.2 7.2c.2-.7.8-1.1 1.5-1.1.9 0 1.5.6 1.5 1.4 0 .9-.7 1.5-1.9 2.6l-1.1 1h3.2",
  3: "M12.2 6.8c.4-.4.9-.7 1.5-.7.9 0 1.5.5 1.5 1.2 0 .8-.6 1.3-1.7 1.3h-.4M12.9 8.6c1.2 0 1.9.5 1.9 1.3 0 .8-.7 1.4-1.8 1.4-.7 0-1.2-.2-1.6-.6",
} as const;

export function OutlineCollapseToLevelIcon({ level }: { readonly level: 1 | 2 | 3 }) {
  return (
    <svg {...ICON_BASE_PROPS} strokeWidth={1.6} className="note-outline-icon">
      {LEVEL_BARS.map((path, index) => (
        <path key={path} d={path} opacity={index < level ? 1 : 0.28} />
      ))}
      <path d={LEVEL_DIGIT_PATHS[level]} strokeWidth={1.45} />
    </svg>
  );
}

export function OutlineExpandAllIcon() {
  return (
    <svg {...ICON_BASE_PROPS} strokeWidth={1.6} className="note-outline-icon">
      <path d="M4 4.5 9 8l5-3.5M4 9.8 9 13.3l5-3.5" />
    </svg>
  );
}

export function OutlineExpandNextIcon() {
  return (
    <svg {...ICON_BASE_PROPS} strokeWidth={1.6} className="note-outline-icon">
      <path d="M4 5.5 9 9l5-3.5M4 13h10" />
    </svg>
  );
}

export function OutlineChevronIcon({ direction }: { readonly direction: "down" | "right" | "left" }) {
  const path = direction === "down"
    ? "M4.5 6.5 9 11l4.5-4.5"
    : direction === "right"
      ? "M6.5 4.5 11 9l-4.5 4.5"
      : "M11.5 4.5 7 9l4.5 4.5";
  return (
    <svg {...ICON_BASE_PROPS} strokeWidth={1.7} className="note-outline-icon">
      <path d={path} />
    </svg>
  );
}