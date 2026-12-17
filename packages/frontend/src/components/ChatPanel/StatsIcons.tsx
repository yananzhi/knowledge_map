import React from "react";

// ---------------------------------------------------------------------------
// StatsIcons.tsx — M12：聊天框命中率双 pill 的内联 SVG 图标（无图标库）。
//
// 来源 Lucide（ISC 许可）：Gauge（仪表盘）+ Database（数据库），
// 14x14，stroke="currentColor"，随 pill 文字颜色走。
// ---------------------------------------------------------------------------

function BaseSvg(props: { children: React.ReactNode }): React.ReactElement {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      style={{ flex: "none" }}
    >
      {props.children}
    </svg>
  );
}

/** 仪表盘：时间与速度 pill 用。 */
export function GaugeIcon(): React.ReactElement {
  return (
    <BaseSvg>
      <path d="m12 14 4-4" />
      <path d="M3.34 19a10 10 0 1 1 17.32 0" />
    </BaseSvg>
  );
}

/** 数据库：用量明细 pill 用。 */
export function DatabaseIcon(): React.ReactElement {
  return (
    <BaseSvg>
      <ellipse cx="12" cy="5" rx="9" ry="3" />
      <path d="M3 5v14a9 3 0 0 0 18 0V5" />
      <path d="M3 12a9 3 0 0 0 18 0" />
    </BaseSvg>
  );
}
