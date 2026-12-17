import { useTranslation } from "react-i18next";

/**
 * Pin toggle button for sidebar drawers.
 * Shown only on desktop (!isMobile); on mobile the drawer is full-screen
 * and pinning has no meaning, so the parent should hide this button.
 */
export function PinButton({
  pinned,
  onToggle,
}: {
  pinned: boolean;
  onToggle: () => void;
}) {
  const { t } = useTranslation();
  const label = pinned ? t("sidebar.unpinSidebar") : t("sidebar.pinSidebar");
  return (
    <button
      onClick={onToggle}
      aria-label={label}
      title={label}
      style={{
        border: "none",
        background: pinned ? "#e3f2fd" : "transparent",
        cursor: "pointer",
        fontSize: 16,
        color: pinned ? "#1976d2" : "#999",
        lineHeight: 1,
        width: 28,
        height: 28,
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        borderRadius: 4,
        flexShrink: 0,
      }}
    >
      {/* Push-pin icon */}
      <svg width="16" height="16" viewBox="0 0 24 24" fill={pinned ? "#1976d2" : "none"} stroke={pinned ? "#1976d2" : "#999"} strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
        <line x1="12" y1="17" x2="12" y2="22" />
        <path d="M5 17h14v-1.76a2 2 0 00-1.11-1.79l-1.78-.9A2 2 0 0115 10.76V6h1a2 2 0 000-4H8a2 2 0 000 4h1v4.76a2 2 0 01-1.11 1.79l-1.78.9A2 2 0 005 15.24Z" />
      </svg>
    </button>
  );
}
