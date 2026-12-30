import type { JSX } from "react";

export type SelectionIconName =
  | "spark"
  | "page"
  | "note"
  | "book"
  | "x"
  | "sliders"
  | "fill"
  | "enter"
  | "arrowRight"
  | "arrowLeft"
  | "arrowUp"
  | "arrowDown"
  | "chevronDown"
  | "chevronRight"
  | "rotateCcw"
  | "trash"
  | "warning"
  | "plus"
  | "pin";

const ICON_PATHS: Record<SelectionIconName, JSX.Element> = {
  spark: (
    <>
      <path d="M12 3.5l1.8 5.1 5.2 1.4-5.2 1.4L12 16.5l-1.8-5.1L5 10l5.2-1.4L12 3.5z" />
      <path d="M18.6 15.6l.7 1.9 1.9.7-1.9.7-.7 1.9-.7-1.9-1.9-.7 1.9-.7.7-1.9z" />
    </>
  ),
  page: (
    <>
      <path d="M7 3.5h7l4 4V20.5H7z" />
      <path d="M14 3.5v4h4" />
      <path d="M9.8 12h4.5M9.8 15.5h4.5" />
    </>
  ),
  note: (
    <>
      <path d="M5.5 4.5h13v15h-13z" />
      <path d="M8.5 9h7M8.5 12.5h7M8.5 16h4" />
    </>
  ),
  book: (
    <>
      <path d="M5 4.5h11a2 2 0 0 1 2 2v13H7a2 2 0 0 1-2-2z" />
      <path d="M5 17.5a2 2 0 0 1 2-2h11" />
    </>
  ),
  x: <path d="M6 6l12 12M18 6L6 18" />,
  sliders: (
    <>
      <path d="M4 7h9M17 7h3M4 17h3M11 17h9" />
      <circle cx="15" cy="7" r="2" />
      <circle cx="9" cy="17" r="2" />
    </>
  ),
  fill: (
    <>
      <path d="M12 4v9.5" />
      <path d="M8.5 10.5L12 14l3.5-3.5" />
      <path d="M5 17.5v1a1.5 1.5 0 0 0 1.5 1.5h11a1.5 1.5 0 0 0 1.5-1.5v-1" />
    </>
  ),
  enter: (
    <>
      <path d="M20 5v6a3 3 0 0 1-3 3H5" />
      <path d="M9 10l-4 4 4 4" />
    </>
  ),
  arrowRight: <path d="M5 12h13M13 7l5 5-5 5" />,
  arrowLeft: <path d="M19 12H5M11 6l-6 6 6 6" />,
  arrowUp: <path d="M12 19V5M6 11l6-6 6 6" />,
  arrowDown: <path d="M12 5v14M18 13l-6 6-6-6" />,
  chevronDown: <path d="M6 9l6 6 6-6" />,
  chevronRight: <path d="M9 6l6 6-6 6" />,
  rotateCcw: (
    <>
      <path d="M4 5v5h5" />
      <path d="M5.5 10a7.5 7.5 0 1 1 .8 7" />
    </>
  ),
  trash: (
    <>
      <path d="M4.5 7h15M9.5 7V4.5h5V7M7 7l.8 12h8.4L17 7" />
      <path d="M10 11v5M14 11v5" />
    </>
  ),
  warning: (
    <>
      <path d="M12 4l9 15.5H3z" />
      <path d="M12 10v4.3M12 17.1v.1" />
    </>
  ),
  plus: <path d="M12 5v14M5 12h14" />,
  pin: (
    <>
      <path d="M12 21s6-5.4 6-11a6 6 0 1 0-12 0c0 5.6 6 11 6 11z" />
      <circle cx="12" cy="10" r="2.1" />
    </>
  ),
};

export interface SelectionIconProps {
  name: SelectionIconName;
  className?: string;
}

export function SelectionIcon({ name, className }: SelectionIconProps): JSX.Element {
  return (
    <svg
      className={className}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      {ICON_PATHS[name]}
    </svg>
  );
}
