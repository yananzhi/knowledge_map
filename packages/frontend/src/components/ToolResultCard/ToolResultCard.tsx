import { useState, Fragment } from "react";
import { useTranslation } from "react-i18next";

export interface ToolResultCardProps {
  call_id: string;
  display: string;
  detail?: string;
  link?: string;
  onLinkClick?: (link: string) => void;
  status: "loading" | "success" | "error" | "rejected";
  rejection_reason?: string;
  duration_ms?: number;
}

const DURATION_STYLE = `
@keyframes trc-duration-pulse {
  0%, 100% { opacity: 1; }
  50% { opacity: 0.3; }
}
.trc-duration-loading {
  animation: trc-duration-pulse 1s ease-in-out infinite;
}
`;

function formatDuration(ms: number): string {
  if (ms < 1000) {
    return `${Math.round(ms)}ms`;
  }
  return `${(ms / 1000).toFixed(1)}s`;
}

const STATUS_CONFIG: Record<ToolResultCardProps["status"], { color: string; icon: string }> = {
  loading: { color: "#1890ff", icon: "⏳" },
  success: { color: "#52c41a", icon: "✓" },
  error: { color: "#ff4d4f", icon: "✕" },
  rejected: { color: "#faad14", icon: "⊘" },
};

export function ToolResultCard({ display, detail, link, onLinkClick, status, rejection_reason, duration_ms }: ToolResultCardProps) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(false);
  const config = STATUS_CONFIG[status];

  const showDuration = status === "loading" || duration_ms !== undefined;

  return (
    <Fragment>
      <style>{DURATION_STYLE}</style>
      <div
        className="tool-result-card"
        style={{
          display: "flex",
          border: `1px solid ${config.color}20`,
          borderRadius: 6,
          marginTop: 6,
          marginBottom: 6,
          overflow: "hidden",
          fontSize: 13,
        }}
      >
        {/* Color bar */}
        <div style={{ width: 4, backgroundColor: config.color, flexShrink: 0 }} />

      <div style={{ flex: 1, padding: "6px 10px" }}>
        {/* Header row */}
        <div
          style={{
            display: "flex",
            alignItems: "center",
            gap: 6,
            cursor: detail ? "pointer" : "default",
          }}
          onClick={() => detail && setExpanded((e) => !e)}
        >
          <span style={{ color: config.color, fontSize: 14, fontWeight: "bold" }}>
            {config.icon}
          </span>
          <span style={{ color: "#333" }}>{display}</span>
          {showDuration && (
            <span
              className={status === "loading" ? "trc-duration-loading" : undefined}
              style={{
                marginLeft: "auto",
                fontSize: 11,
                color: status === "loading" ? "#1890ff" : "#999",
                whiteSpace: "nowrap",
              }}
            >
              {status === "loading" ? "···" : formatDuration(duration_ms!)}
            </span>
          )}
          {detail && !showDuration && (
            <span style={{ marginLeft: "auto", color: "#999", fontSize: 11 }}>
              {expanded ? "▲" : "▼"}
            </span>
          )}
          {detail && showDuration && (
            <span style={{ color: "#999", fontSize: 11 }}>
              {expanded ? "▲" : "▼"}
            </span>
          )}
        </div>

        {/* Expanded detail */}
        {expanded && detail && (
          <div
            style={{
              marginTop: 6,
              padding: "6px 8px",
              backgroundColor: "#fafafa",
              borderRadius: 4,
              fontSize: 12,
              color: "#666",
              whiteSpace: "pre-wrap",
            }}
          >
            {detail}
          </div>
        )}

        {/* Rejection reason */}
        {rejection_reason && (
          <div style={{ marginTop: 4, fontSize: 12, color: "#faad14" }}>
            {rejection_reason}
          </div>
        )}

        {/* Link */}
        {link && (
          <div style={{ marginTop: 4 }}>
            <a
              href={onLinkClick ? undefined : link}
              target={onLinkClick ? undefined : "_blank"}
              rel="noopener noreferrer"
              onClick={onLinkClick ? (e) => { e.preventDefault(); onLinkClick(link); } : undefined}
              style={{ fontSize: 12, color: "#1890ff" }}
            >
              {t("toolResult.viewDetails")} →
            </a>
          </div>
        )}
      </div>
    </div>
    </Fragment>
  );
}
