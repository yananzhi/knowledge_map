import type { JSX } from "react";

// A light wash of the same blue used in the adjacent panel toggle.
const tint = "rgba(74, 144, 217, 0.14)";
const ink = "#666";

const glyphs = {
  search: (
    <>
      <circle cx="10.5" cy="10.5" r="7.25" fill={tint} />
      <path d="m16 16 5 5" />
    </>
  ),
  manual: (
    <>
      <path d="M12 5.75Q7.5 3 2.5 4.5v14Q7.5 17 12 19.75Z" fill={tint} />
      <path d="M12 5.75Q16.5 3 21.5 4.5v14Q16.5 17 12 19.75" />
    </>
  ),
  browser: (
    <>
      <circle cx="12" cy="12" r="9" />
      <ellipse cx="12" cy="12" rx="4" ry="9" fill={tint} />
      <path d="M3 12h18" />
    </>
  ),
  dependencyTree: (
    <>
      <rect x="8.5" y="2.75" width="7" height="5.5" rx="1.5" fill={tint} />
      <path d="M12 8.25V12m-6.5 3.75V13a1 1 0 0 1 1-1h11a1 1 0 0 1 1 1v2.75" />
      <rect x="2.5" y="15.75" width="6" height="5.5" rx="1.5" />
      <rect x="15.5" y="15.75" width="6" height="5.5" rx="1.5" />
    </>
  ),
  debug: (
    <>
      <rect x="2.5" y="4" width="19" height="16" rx="3" fill={tint} />
      <path d="m7 9 3 3-3 3m6 0h4" />
    </>
  ),
  refresh: (
    <path d="M20.5 4v5h-5M3.75 10a8.5 8.5 0 0 1 14.26-4.01L20.5 9m-17 11v-5h5m11.75-1a8.5 8.5 0 0 1-14.26 4.01L3.5 15" />
  ),
  importNodes: (
    <>
      <path d="M3 14v4.5A2.5 2.5 0 0 0 5.5 21h13a2.5 2.5 0 0 0 2.5-2.5V14" fill={tint} />
      <path d="M12 3v12m-4.5-4.5L12 15l4.5-4.5" />
    </>
  ),
  edit: (
    <>
      <path d="m4.25 15.25 11.5-11.5a2.83 2.83 0 0 1 4 4l-11.5 11.5L3 20.5Z" />
      <path d="m14 5.5 4 4M13 20.5h8" />
    </>
  ),
  history: (
    <>
      <path d="M3.25 4.5v5h5M3.5 9.25a9 9 0 1 1 .5 6.75" />
      <path d="M12 7v5l3.5 2" />
    </>
  ),
  profile: (
    <>
      <circle cx="12" cy="7.5" r="4.25" fill={tint} />
      <path d="M4 20.5c0-3.5 3.25-5.5 8-5.5s8 2 8 5.5Z" />
    </>
  ),
  plans: (
    <>
      <path d="M9 5H6.5a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h11a2 2 0 0 0 2-2V7a2 2 0 0 0-2-2H15" />
      <rect x="9" y="2.5" width="6" height="4.5" rx="1.5" fill={tint} />
      <path d="m8.5 13 2.5 2.5 4.5-4.5" />
    </>
  ),
  skills: (
    <path
      fill={tint}
      d="M4.5 7h3a2.75 2.75 0 1 1 5 0h3A1.5 1.5 0 0 1 17 8.5v3a2.75 2.75 0 1 1 0 5v3a1.5 1.5 0 0 1-1.5 1.5h-3a2.75 2.75 0 1 0-5 0h-3A1.5 1.5 0 0 1 3 19.5v-3a2.75 2.75 0 1 0 0-5v-3A1.5 1.5 0 0 1 4.5 7Z"
    />
  ),
  settings: (
    <>
      <path d="M9.5 4.5a2.5 2.5 0 0 1 5 0 2 2 0 0 0 3 1.73 2.5 2.5 0 0 1 2.5 4.33 1.66 1.66 0 0 0 0 2.88 2.5 2.5 0 0 1-2.5 4.33 2 2 0 0 0-3 1.73 2.5 2.5 0 0 1-5 0 2 2 0 0 0-3-1.73A2.5 2.5 0 0 1 4 13.44a1.66 1.66 0 0 0 0-2.88A2.5 2.5 0 0 1 6.5 6.23a2 2 0 0 0 3-1.73Z" />
      <circle cx="12" cy="12" r="3.25" fill={tint} />
    </>
  ),
  palette: (
    <>
      <path d="M12 2.75a9.25 9.25 0 1 0 0 18.5c1.75 0 2.4-1.45 1.65-2.75-1.2-2.1.05-3.75 2.1-3.75H18c2.25 0 3.25-1.5 3.25-3.5 0-4.5-4.25-8.5-9.25-8.5Z" fill={tint} />
      <g fill={ink} stroke="none">
        <circle cx="7.25" cy="12" r="1.4" />
        <circle cx="10" cy="8" r="1.4" />
        <circle cx="15" cy="8.5" r="1.4" />
      </g>
    </>
  ),
  update: (
    <>
      <circle cx="12" cy="12" r="9" fill={tint} />
      <path d="M12 16.5v-9m-4 4 4-4 4 4" />
    </>
  ),
  feedback: (
    <>
      <path d="M6 3.5h12a3 3 0 0 1 3 3v8a3 3 0 0 1-3 3h-7l-5 3.75V17.5a3 3 0 0 1-3-3v-8a3 3 0 0 1 3-3Z" fill={tint} />
      <path d="M7.5 9h9m-9 4H13" />
    </>
  ),
} satisfies Record<string, JSX.Element>;

export interface SidebarIconProps {
  readonly name: keyof typeof glyphs;
  readonly active?: boolean;
}

export function SidebarIcon({ name, active }: SidebarIconProps): JSX.Element {
  return (
    <svg
      width="20"
      height="20"
      viewBox="0 0 24 24"
      fill="none"
      stroke={active ? "#d32f2f" : ink}
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      {glyphs[name]}
    </svg>
  );
}
