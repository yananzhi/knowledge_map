import { useState, useRef, useEffect } from "react";
import { useTranslation } from "react-i18next";
import { useDeploymentMode } from "../../contexts/DeploymentModeContext.js";
import { useColorScheme, COLOR_SCHEME_LABEL_KEYS, COLOR_SCHEME_ORDER, COLOR_SCHEMES, type ColorSchemeName } from "../../contexts/ColorSchemeContext.js";
import { GITHUB_ISSUES_URL, GITHUB_RELEASES_URL } from "../../utils/release-links.js";

interface LeftSidebarProps {
  onSettingsClick: () => void;
  onHistoryClick: () => void;
  onProfileClick?: () => void;
  onLearningPlansClick?: () => void;
  onSkillsClick?: () => void;
  onDependencyGraphClick?: () => void;
  editMode?: boolean;
  onEditModeToggle?: () => void;
  onImportClick?: () => void;
  onSearchClick?: () => void;
  onHelpClick?: () => void;
  onRefreshClick?: () => void;
  onDebugClick?: () => void;
  /** 用系统浏览器打开网页版（探测后端端口后 window.open）。 */
  onOpenInBrowser?: () => void;
}

export function LeftSidebar({ onSettingsClick, onHistoryClick, onProfileClick, onLearningPlansClick, onSkillsClick, onDependencyGraphClick, editMode, onEditModeToggle, onImportClick, onSearchClick, onHelpClick, onRefreshClick, onDebugClick, onOpenInBrowser }: LeftSidebarProps) {
  const { t } = useTranslation();
  const [hover, setHover] = useState<string | null>(null);
  const [colorMenuOpen, setColorMenuOpen] = useState(false);
  const deploymentMode = useDeploymentMode();
  const { scheme, colors, setScheme } = useColorScheme();
  const colorMenuRef = useRef<HTMLDivElement>(null);

  // Close menu when clicking outside
  useEffect(() => {
    if (!colorMenuOpen) return;
    const handler = (e: MouseEvent) => {
      if (colorMenuRef.current && !colorMenuRef.current.contains(e.target as Node)) {
        setColorMenuOpen(false);
      }
    };
    document.addEventListener("mousedown", handler);
    return () => document.removeEventListener("mousedown", handler);
  }, [colorMenuOpen]);

  const handleSchemeSelect = (s: ColorSchemeName) => {
    setScheme(s);
    setColorMenuOpen(false);
  };

  return (
    <div
      style={{
        width: 48,
        height: "100%",
        boxSizing: "border-box",
        display: "flex",
        flexDirection: "column",
        alignItems: "center",
        backgroundColor: "#f5f5f5",
        borderRight: "1px solid #e0e0e0",
        flexShrink: 0,
        position: "relative",
        zIndex: 102,
      }}
    >
      {/* Search icon at top */}
      <button
        onClick={onSearchClick}
        onMouseEnter={() => setHover("search")}
        onMouseLeave={() => setHover(null)}
        style={{
          width: 36,
          height: 36,
          borderRadius: 6,
          border: "none",
          background: hover === "search" ? "#e0e0e0" : "transparent",
          cursor: "pointer",
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          transition: "background-color 0.15s",
          marginTop: 8,
        }}
        title={t("sidebar.searchNodes")}
        aria-label={t("sidebar.searchNodes")}
      >
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#666" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <circle cx="11" cy="11" r="8" />
          <line x1="21" y1="21" x2="16.65" y2="16.65" />
        </svg>
      </button>
      {/* Help / Manual icon */}
      <button
        onClick={onHelpClick}
        onMouseEnter={() => setHover("help")}
        onMouseLeave={() => setHover(null)}
        style={{
          width: 36,
          height: 36,
          borderRadius: 6,
          border: "none",
          background: hover === "help" ? "#e0e0e0" : "transparent",
          cursor: "pointer",
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          transition: "background-color 0.15s",
          marginTop: 4,
        }}
        title={t("sidebar.userManual")}
        aria-label={t("sidebar.userManual")}
      >
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#666" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20" />
          <path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z" />
        </svg>
      </button>
      {/* Open web version in system browser — desktop only (probing the backend port) */}
      {deploymentMode === "desktop" && onOpenInBrowser && (
        <button
          onClick={onOpenInBrowser}
          onMouseEnter={() => setHover("openInBrowser")}
          onMouseLeave={() => setHover(null)}
          style={{
            width: 36,
            height: 36,
            borderRadius: 6,
            border: "none",
            background: hover === "openInBrowser" ? "#e0e0e0" : "transparent",
            cursor: "pointer",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            transition: "background-color 0.15s",
            marginTop: 4,
          }}
          title={t("sidebar.openInBrowser")}
          aria-label={t("sidebar.openInBrowser")}
        >
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#666" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <circle cx="12" cy="12" r="9" />
            <path d="M12 3a13 13 0 0 0 0 18 13 13 0 0 0 0-18" />
            <path d="M3 12h18" />
          </svg>
        </button>
      )}
      {/* Dependency graph icon (top group, after search/manual) */}
      {onDependencyGraphClick && (
        <button
          onClick={onDependencyGraphClick}
          onMouseEnter={() => setHover("dependencyGraph")}
          onMouseLeave={() => setHover(null)}
          style={{
            width: 36,
            height: 36,
            borderRadius: 6,
            border: "none",
            background: hover === "dependencyGraph" ? "#e0e0e0" : "transparent",
            cursor: "pointer",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            transition: "background-color 0.15s",
            marginTop: 4,
          }}
          title={t("sidebar.dependencyGraph")}
          aria-label={t("sidebar.dependencyGraph")}
        >
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#666" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <rect x="2" y="3" width="7" height="5" rx="1" />
            <rect x="15" y="3" width="7" height="5" rx="1" />
            <rect x="8.5" y="16" width="7" height="5" rx="1" />
            <line x1="5.5" y1="8" x2="10" y2="16" />
            <line x1="18.5" y1="8" x2="14" y2="16" />
          </svg>
        </button>
      )}
      {/* Debug icon (opens /debug dashboard via token flow) */}
      {onDebugClick && (
        <button
          onClick={onDebugClick}
          onMouseEnter={() => setHover("debug")}
          onMouseLeave={() => setHover(null)}
          style={{
            width: 36,
            height: 36,
            borderRadius: 6,
            border: "none",
            background: hover === "debug" ? "#e0e0e0" : "transparent",
            cursor: "pointer",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            transition: "background-color 0.15s",
            marginTop: 4,
          }}
          title={t("sidebar.debug")}
          aria-label={t("sidebar.debug")}
        >
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#666" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <polyline points="4 17 10 11 4 5" />
            <line x1="12" y1="19" x2="20" y2="19" />
          </svg>
        </button>
      )}
      {/* Refresh map icon */}
      {onRefreshClick && (
        <button
          onClick={onRefreshClick}
          onMouseEnter={() => setHover("refresh")}
          onMouseLeave={() => setHover(null)}
          style={{
            width: 36,
            height: 36,
            borderRadius: 6,
            border: "none",
            background: hover === "refresh" ? "#e0e0e0" : "transparent",
            cursor: "pointer",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            transition: "background-color 0.15s",
            marginTop: 4,
          }}
          title={t("sidebar.refreshMap")}
          aria-label={t("sidebar.refreshMap")}
        >
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#666" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <path d="M21 2v6h-6" />
            <path d="M3 12a9 9 0 0 1 15-6.7L21 8" />
            <path d="M3 22v-6h6" />
            <path d="M21 12a9 9 0 0 1-15 6.7L3 16" />
          </svg>
        </button>
      )}
      {/* Spacer pushes remaining icons to bottom */}
      <div style={{ flex: 1 }} />
      {/* Bottom icon group */}
      <div style={{ display: "flex", flexDirection: "column", alignItems: "center", gap: 4, paddingBottom: 12 }}>
      <button
        onClick={onImportClick}
        onMouseEnter={() => setHover("import")}
        onMouseLeave={() => setHover(null)}
        style={{
          width: 36,
          height: 36,
          borderRadius: 6,
          border: "none",
          background: hover === "import" ? "#e0e0e0" : "transparent",
          cursor: "pointer",
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          transition: "background-color 0.15s",
        }}
        title={t("sidebar.importNodes")}
        aria-label={t("sidebar.importNodes")}
      >
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#666" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <path d="M21 15v4a2 2 0 01-2 2H5a2 2 0 01-2-2v-4" />
          <polyline points="7 10 12 15 17 10" />
          <line x1="12" y1="15" x2="12" y2="3" />
        </svg>
      </button>
      <button
        onClick={onEditModeToggle}
        onMouseEnter={() => setHover("edit")}
        onMouseLeave={() => setHover(null)}
        style={{
          width: 36,
          height: 36,
          borderRadius: 6,
          border: "none",
          background: editMode
            ? "#ffcdd2"
            : hover === "edit" ? "#e0e0e0" : "transparent",
          cursor: "pointer",
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          transition: "background-color 0.15s",
        }}
        title={editMode ? t("sidebar.exitEditMode") : t("sidebar.editMode")}
        aria-label={editMode ? t("sidebar.exitEditMode") : t("sidebar.editMode")}
      >
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke={editMode ? "#d32f2f" : "#666"} strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <circle cx="6" cy="6" r="3" />
          <line x1="6" y1="9" x2="6" y2="21" />
          <path d="M6 18c3-2 6 0 6-3V9" />
          <path d="M14 4l5 5-5 5" />
        </svg>
      </button>
      <button
        onClick={onHistoryClick}
        onMouseEnter={() => setHover("history")}
        onMouseLeave={() => setHover(null)}
        style={{
          width: 36,
          height: 36,
          borderRadius: 6,
          border: "none",
          background: hover === "history" ? "#e0e0e0" : "transparent",
          cursor: "pointer",
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          transition: "background-color 0.15s",
        }}
        title={t("sidebar.history")}
        aria-label={t("sidebar.history")}
      >
        <svg width="20" height="20" viewBox="0 0 15 15" fill="#666" xmlns="http://www.w3.org/2000/svg">
          <path fillRule="evenodd" clipRule="evenodd" d="M0 7.5C0 3.35786 3.35786 0 7.5 0C11.6421 0 15 3.35786 15 7.5C15 11.6421 11.6421 15 7.5 15C7.32013 15 7.14166 14.9937 6.9648 14.9812L7.01757 13.9827L7.50862 14C11.0945 13.9953 14 11.087 14 7.5C14 3.91015 11.0899 1 7.5 1C3.91015 1 1 3.91015 1 7.5C1 9.27124 1.7078 10.8762 2.85712 12.049L2.13613 12.742C0.815047 11.3904 0 9.5399 0 7.5ZM7 7.5V3H8V7.29289L10.8536 10.1464L10.1464 10.8536L7.14645 7.85355C7.05268 7.75979 7 7.63261 7 7.5Z" />
        </svg>
      </button>
      {onProfileClick && (
        <button
          onClick={onProfileClick}
          onMouseEnter={() => setHover("profile")}
          onMouseLeave={() => setHover(null)}
          style={{
            width: 36,
            height: 36,
            borderRadius: 6,
            border: "none",
            background: hover === "profile" ? "#e0e0e0" : "transparent",
            cursor: "pointer",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            transition: "background-color 0.15s",
          }}
          title={t("sidebar.profile")}
          aria-label={t("sidebar.profile")}
        >
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#666" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <circle cx="12" cy="8" r="4" />
            <path d="M4 21c0-4 4-6 8-6s8 2 8 6" />
          </svg>
        </button>
      )}
      {onLearningPlansClick && (
        <button
          onClick={onLearningPlansClick}
          onMouseEnter={() => setHover("learningPlans")}
          onMouseLeave={() => setHover(null)}
          style={{
            width: 36,
            height: 36,
            borderRadius: 6,
            border: "none",
            background: hover === "learningPlans" ? "#e0e0e0" : "transparent",
            cursor: "pointer",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            transition: "background-color 0.15s",
          }}
          title={t("sidebar.learningPlans")}
          aria-label={t("sidebar.learningPlans")}
        >
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#666" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <path d="M9 11l3 3L22 4" />
            <path d="M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11" />
          </svg>
        </button>
      )}
      {onSkillsClick && (
        <button
          onClick={onSkillsClick}
          onMouseEnter={() => setHover("skills")}
          onMouseLeave={() => setHover(null)}
          style={{
            width: 36,
            height: 36,
            borderRadius: 6,
            border: "none",
            background: hover === "skills" ? "#e0e0e0" : "transparent",
            cursor: "pointer",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            transition: "background-color 0.15s",
          }}
          title={t("sidebar.skills")}
          aria-label={t("sidebar.skills")}
        >
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#666" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <path d="M19.439 7.85c-.049.322.059.648.289.878l1.568 1.568c.47.47.706 1.087.706 1.704s-.235 1.233-.706 1.704l-1.611 1.611a.98.98 0 0 1-.837.276c-.47-.07-.802-.48-.968-.925a2.501 2.501 0 1 0-3.214 3.214c.446.166.855.497.925.968a.979.979 0 0 1-.276.837l-1.61 1.61a2.404 2.404 0 0 1-1.705.707 2.402 2.402 0 0 1-1.704-.706l-1.568-1.568a1.026 1.026 0 0 0-.877-.29c-.493.074-.84.504-1.02.968a2.5 2.5 0 1 1-3.237-3.237c.464-.18.894-.527.967-1.02a1.026 1.026 0 0 0-.289-.877l-1.568-1.568A2.402 2.402 0 0 1 1.998 12c0-.617.236-1.234.706-1.704L4.23 8.77c.24-.24.581-.353.917-.303.515.077.877.528 1.073 1.01a2.5 2.5 0 1 0 3.259-3.259c-.482-.196-.933-.558-1.01-1.073-.05-.336.062-.676.303-.917l1.525-1.525A2.402 2.402 0 0 1 12 1.998c.617 0 1.234.236 1.704.706l1.568 1.568c.23.23.556.338.877.29.493-.074.84-.504 1.02-.968a2.5 2.5 0 1 1 3.237 3.237c-.464.18-.894.527-.967 1.02Z" />
          </svg>
        </button>
      )}
      <button
        onClick={onSettingsClick}
        onMouseEnter={() => setHover("settings")}
        onMouseLeave={() => setHover(null)}
        style={{
          width: 36,
          height: 36,
          borderRadius: 6,
          border: "none",
          background: hover === "settings" ? "#e0e0e0" : "transparent",
          cursor: "pointer",
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          transition: "background-color 0.15s",
        }}
        title={t("sidebar.settings")}
        aria-label={t("sidebar.settings")}
      >
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#666" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <path d="M9.671 4.136a2.34 2.34 0 0 1 4.659 0 2.34 2.34 0 0 0 3.319 1.915 2.34 2.34 0 0 1 2.33 4.033 2.34 2.34 0 0 0 0 3.831 2.34 2.34 0 0 1-2.33 4.033 2.34 2.34 0 0 0-3.319 1.915 2.34 2.34 0 0 1-4.659 0 2.34 2.34 0 0 0-3.32-1.915 2.34 2.34 0 0 1-2.33-4.033 2.34 2.34 0 0 0 0-3.831A2.34 2.34 0 0 1 6.35 6.051a2.34 2.34 0 0 0 3.319-1.915" />
          <circle cx="12" cy="12" r="3" />
        </svg>
      </button>
      {/* Color scheme switcher */}
      <div ref={colorMenuRef} style={{ position: "relative" }}>
        <button
          onClick={() => setColorMenuOpen((v) => !v)}
          onMouseEnter={() => setHover("color-scheme")}
          onMouseLeave={() => setHover(null)}
          style={{
            width: 36,
            height: 36,
            borderRadius: 6,
            border: "none",
            background: hover === "color-scheme" ? "#e0e0e0" : "transparent",
            cursor: "pointer",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            transition: "background-color 0.15s",
          }}
          title={t("sidebar.colorScheme")}
          aria-label={t("sidebar.colorScheme")}
        >
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#666" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <circle cx="13.5" cy="6.5" r="1.5" />
            <circle cx="17.5" cy="10.5" r="1.5" />
            <circle cx="8.5" cy="7.5" r="1.5" />
            <circle cx="6.5" cy="12.5" r="1.5" />
            <path d="M12 2C6.5 2 2 6.5 2 12s4.5 10 10 10c.93 0 1.5-.7 1.5-1.5 0-.4-.15-.75-.4-1 .25-.4.4-.75.4-1 0-.8-.7-1.5-1.5-1.5H14c-3.3 0-6-2.7-6-6 0-1.1.3-2.1.8-3 .5-.4 1-.5 1.5-.5.8 0 1.5.7 1.5 1.5 0 .4-.15.75-.4 1 .25.4.4.75.4 1 0 .8.7 1.5 1.5 1.5h2.5c.8 0 1.5-.7 1.5-1.5 0-.4-.15-.75-.4-1 .25-.4.4-.75.4-1 0-.8-.7-1.5-1.5-1.5h-1c-.5 0-1-.1-1.5-.5-.5-.9-.8-1.9-.8-3 0-1.5.5-3 1.3-4.2.2-.3.5-.5.8-.5C17 2 12 2 12 2z" />
          </svg>
        </button>
        {colorMenuOpen && (
          <div
            style={{
              position: "absolute",
              left: 44,
              bottom: 0,
              backgroundColor: "#fff",
              borderRadius: 8,
              boxShadow: "0 4px 12px rgba(0,0,0,0.15)",
              padding: "4px 0",
              minWidth: 140,
              zIndex: 100,
              border: "1px solid #e0e0e0",
            }}
          >
            {COLOR_SCHEME_ORDER.map((s) => (
              <button
                key={s}
                onClick={() => handleSchemeSelect(s)}
                style={{
                  display: "flex",
                  alignItems: "center",
                  gap: 10,
                  width: "100%",
                  padding: "8px 12px",
                  border: "none",
                  background: scheme === s ? "#f0f7ff" : "transparent",
                  cursor: "pointer",
                  fontSize: 13,
                  fontFamily: "system-ui, -apple-system, sans-serif",
                  color: "#333",
                  textAlign: "left",
                }}
              >
                <span style={{ display: "flex", gap: 3 }}>
                  <span style={{ width: 14, height: 14, borderRadius: 3, backgroundColor: COLOR_SCHEMES[s].unvisited }} />
                  <span style={{ width: 14, height: 14, borderRadius: 3, backgroundColor: COLOR_SCHEMES[s].mastered }} />
                  <span style={{ width: 14, height: 14, borderRadius: 3, backgroundColor: COLOR_SCHEMES[s].need_review }} />
                  <span style={{ width: 14, height: 14, borderRadius: 3, backgroundColor: COLOR_SCHEMES[s].background, border: "1px solid #ddd" }} />
                  <span style={{ width: 14, height: 14, borderRadius: 3, backgroundColor: COLOR_SCHEMES[s].font, border: "1px solid #ddd" }} />
                </span>
                <span style={{ flex: 1 }}>{t(COLOR_SCHEME_LABEL_KEYS[s])}</span>
                {scheme === s && <span style={{ color: "#4a90d9", fontWeight: 600 }}>✓</span>}
              </button>
            ))}
          </div>
        )}
      </div>
      {/* Check for updates — desktop only; opens the GitHub releases page */}
      {deploymentMode === "desktop" && (
        <a
          href={GITHUB_RELEASES_URL}
          target="_blank"
          rel="noopener noreferrer"
          onMouseEnter={() => setHover("check-update")}
          onMouseLeave={() => setHover(null)}
          style={{
            width: 36,
            height: 36,
            borderRadius: 6,
            border: "none",
            background: hover === "check-update" ? "#e0e0e0" : "transparent",
            cursor: "pointer",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            transition: "background-color 0.15s",
            textDecoration: "none",
          }}
          title={t("sidebar.checkUpdate")}
          aria-label={t("sidebar.checkUpdate")}
        >
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#666" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <polyline points="23 4 23 10 17 10" />
            <path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10" />
          </svg>
        </a>
      )}
      {/* Feedback — opens the repository's GitHub Issues page */}
      <a
        href={GITHUB_ISSUES_URL}
        target="_blank"
        rel="noopener noreferrer"
        onMouseEnter={() => setHover("feedback")}
        onMouseLeave={() => setHover(null)}
        style={{
          width: 36,
          height: 36,
          borderRadius: 6,
          border: "none",
          background: hover === "feedback" ? "#e0e0e0" : "transparent",
          cursor: "pointer",
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          transition: "background-color 0.15s",
          textDecoration: "none",
        }}
        title={t("sidebar.feedback")}
        aria-label={t("sidebar.feedback")}
      >
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#666" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <path d="M4 4h16c1.1 0 2 .9 2 2v12c0 1.1-.9 2-2 2H4c-1.1 0-2-.9-2-2V6c0-1.1.9-2 2-2z" />
          <polyline points="22,6 12,13 2,6" />
        </svg>
      </a>
      </div>
    </div>
  );
}
