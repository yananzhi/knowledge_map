import { useTranslation } from "react-i18next";
import type { MobileView } from "../MobileBottomNav/MobileBottomNav.js";

interface MobileHeaderProps {
  activeView: MobileView;
  /** 当前地图选择器（F02）；旧布局下组件自身返回 null。 */
  mapSelector?: React.ReactNode;
  /** Session title shown in chat view */
  sessionTitle?: string;
  /** Page title shown when a page is open */
  pageTitle?: string;
  /** Callback: open session picker bottom sheet */
  onSessionPickerOpen?: () => void;
  /** Callback: create new chat session */
  onNewSession?: () => void;
  /** Callback: go back from page view to pages list */
  onPageBack?: () => void;
  /** Callback: go back from settings/history/import to previous view */
  onBack?: () => void;
  /** Callback: reset map focus to root */
  onResetFocus?: () => void;
  /** Whether a focus node is active on the map */
  hasFocus?: boolean;
  /** Callback: open node search overlay */
  onSearchClick?: () => void;
}

export function MobileHeader({
  activeView, sessionTitle, pageTitle, mapSelector,
  onSessionPickerOpen, onNewSession, onPageBack, onBack,
  onResetFocus, hasFocus, onSearchClick,
}: MobileHeaderProps) {
  const { t } = useTranslation();
  const headerStyle: React.CSSProperties = {
    display: "flex",
    alignItems: "center",
    height: 44,
    padding: "0 12px",
    borderBottom: "1px solid #e0e0e0",
    backgroundColor: "#f5f5f5",
    flexShrink: 0,
    gap: 8,
  };

  const titleStyle: React.CSSProperties = {
    flex: 1,
    fontSize: 16,
    fontWeight: 600,
    fontFamily: "system-ui, -apple-system, sans-serif",
    color: "#333",
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
  };

  const btnStyle: React.CSSProperties = {
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    width: 44,
    height: 44,
    border: "none",
    background: "transparent",
    cursor: "pointer",
    flexShrink: 0,
    WebkitTapHighlightColor: "transparent",
  };

  switch (activeView) {
    case "map":
      return (
        <div style={headerStyle}>
          <span style={titleStyle}>{t("layout.knowledgeMap")}</span>
          {mapSelector}
          <button onClick={onSearchClick} style={btnStyle} title={t("mobileHeader.searchNodes")}>
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#4a90d9" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <circle cx="11" cy="11" r="8" />
              <line x1="21" y1="21" x2="16.65" y2="16.65" />
            </svg>
          </button>
          {hasFocus && (
            <button onClick={onResetFocus} style={btnStyle} title={t("mobileHeader.resetView")}>
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#4a90d9" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8" />
                <path d="M3 3v5h5" />
              </svg>
            </button>
          )}
        </div>
      );

    case "chat":
      return (
        <div style={headerStyle}>
          <button
            onClick={onSessionPickerOpen}
            style={{
              ...btnStyle,
              width: undefined,
              justifyContent: "flex-start",
              gap: 4,
            }}
            title={t("mobileHeader.switchSession")}
          >
            <span style={{ ...titleStyle, cursor: "pointer" }}>
              {sessionTitle || t("mobileHeader.aiChat")}
            </span>
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="#999" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <polyline points="6 9 12 15 18 9" />
            </svg>
          </button>
          <button onClick={onNewSession} style={btnStyle} title={t("mobileHeader.newSession")}>
            <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="#4a90d9" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <line x1="12" y1="5" x2="12" y2="19" />
              <line x1="5" y1="12" x2="19" y2="12" />
            </svg>
          </button>
        </div>
      );

    case "pages":
      if (pageTitle) {
        return (
          <div style={headerStyle}>
            <button onClick={onPageBack} style={btnStyle} title={t("mobileHeader.backToPages")}>
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#666" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <polyline points="15 18 9 12 15 6" />
              </svg>
            </button>
            <span style={titleStyle}>{pageTitle}</span>
          </div>
        );
      }
      return (
        <div style={headerStyle}>
          <span style={titleStyle}>{t("layout.learningPage")}</span>
        </div>
      );

    case "settings":
    case "history":
    case "import":
      return (
        <div style={headerStyle}>
          <button onClick={onBack} style={btnStyle} title={t("mobileHeader.back")}>
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#666" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <polyline points="15 18 9 12 15 6" />
            </svg>
          </button>
          <span style={titleStyle}>
            {activeView === "settings" ? t("mobileHeader.settings") : activeView === "history" ? t("mobileHeader.history") : t("mobileHeader.import")}
          </span>
        </div>
      );

    case "more":
      // "More" is handled by the MoreActionSheet, header shows map/chat title
      return null;

    default:
      return null;
  }
}
