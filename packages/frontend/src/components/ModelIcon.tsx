import type { ButtonHTMLAttributes } from "react";

const paths = {
  server: "M4 4h16v6H4z M4 14h16v6H4z M7 7h.01 M7 17h.01",
  layers: "m12 3 9 5-9 5-9-5 9-5ZM3 12l9 5 9-5M3 16l9 5 9-5",
  chip: "M6 6h12v12H6z M9 2v4m6-4v4M9 18v4m6-4v4M2 9h4m-4 6h4m12-6h4m-4 6h4",
  plus: "M12 5v14M5 12h14",
  copy: "M8 8h12v13H8z M16 5V3H4v13h1",
  edit: "m15 5 4 4 M4 20l4-1L21 6l-4-4L4 15z",
  more: "M4 12h1m6 0h1m6 0h1",
  star: "m12 3 2.7 5.6 6.2.9-4.5 4.4 1 6.1-5.4-2.9-5.4 2.9 1-6.1L3 9.5l6.2-.9z",
  download: "M12 3v12m-5-5 5 5 5-5 M4 16v5h16v-5",
  upload: "M12 16V3m-5 5 5-5 5 5 M4 16v5h16v-5",
  trash: "M3 6h18M9 6V3h6v3M6 6l1 15h10l1-15 M10 10v7m4-7v7",
  sliders: "M3 6h7m4 0h7M10 3v6M3 17h12m3 0h3m-6-3v6",
  pulse: "M2 12h5l3-8 4 16 3-8h5",
  key: "M14 3a6 6 0 0 0-5 9l-6 6v3h4v-3h3v-3l2-1a6 6 0 1 0 2-11z M16 7h.01",
  chevron: "m6 9 6 6 6-6",
  check: "m4 12 5 5L20 6",
  image: "M3 4h18v16H3z M3 17l5-5 4 4 3-3 6 6 M15 9h.01",
  search: "M10 3a7 7 0 1 0 0 14 7 7 0 0 0 0-14z M15 15l6 6",
  globe: "M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20z M2 12h20 M12 2c-5 5-5 15 0 20 5-5 5-15 0-20z",
} as const;

export type ModelIconName = keyof typeof paths;

export function ModelIcon({ name, size = 16 }: { name: ModelIconName; size?: number }) {
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor"
    strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false"
    style={{ flexShrink: 0 }}><path d={paths[name]} /></svg>;
}

export function ModelAction({ icon, label, compact, className = "", ...props }: {
  icon: ModelIconName; label: string; compact?: boolean;
} & ButtonHTMLAttributes<HTMLButtonElement>) {
  return <button type="button" {...props} title={compact ? label : undefined} aria-label={compact ? label : undefined}
    className={`kw-model-action ${compact ? "is-compact" : ""} ${className}`}>
    <ModelIcon name={icon} />{!compact && label}
  </button>;
}
