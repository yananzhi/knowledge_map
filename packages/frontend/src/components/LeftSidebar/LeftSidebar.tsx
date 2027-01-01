import { useState, useRef, useEffect } from "react";
import { useTranslation } from "react-i18next";
import { useDeploymentMode } from "../../contexts/DeploymentModeContext.js";
import { useColorScheme, COLOR_SCHEME_LABEL_KEYS, COLOR_SCHEME_ORDER, COLOR_SCHEMES, type ColorSchemeName } from "../../contexts/ColorSchemeContext.js";
import { GITHUB_ISSUES_URL, GITHUB_RELEASES_URL } from "../../utils/release-links.js";
import { SidebarIcon } from "./SidebarIcon.js";

interface LeftSidebarProps {
  onSettingsClick: () => void;
  onHistoryClick: () => void;
  onProfileClick?: () => void;
  profileDirty?: boolean;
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

export function LeftSidebar({ onSettingsClick, onHistoryClick, onProfileClick, profileDirty, onLearningPlansClick, onSkillsClick, onDependencyGraphClick, editMode, onEditModeToggle, onImportClick, onSearchClick, onHelpClick, onRefreshClick, onDebugClick, onOpenInBrowser }: LeftSidebarProps) {
  const { t } = useTranslation();
  const profileLabel = t(profileDirty ? "profile.unsavedLabel" : "sidebar.profile");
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
        <SidebarIcon name="search" />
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
        <SidebarIcon name="manual" />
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
          <SidebarIcon name="browser" />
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
          <SidebarIcon name="dependencyTree" />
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
          <SidebarIcon name="debug" />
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
          <SidebarIcon name="refresh" />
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
        <SidebarIcon name="importNodes" />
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
        <SidebarIcon name="edit" active={editMode} />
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
        <SidebarIcon name="history" />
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
            position: "relative",
            cursor: "pointer",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            transition: "background-color 0.15s",
          }}
          title={profileLabel}
          aria-label={profileLabel}
        >
          <SidebarIcon name="profile" />
          {profileDirty && <span aria-hidden style={{
            position: "absolute", right: 4, top: 4, width: 7, height: 7,
            borderRadius: "50%", background: "#e57712", border: "1px solid #fff",
          }} />}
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
          <SidebarIcon name="plans" />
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
          <SidebarIcon name="skills" />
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
        <SidebarIcon name="settings" />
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
          <SidebarIcon name="palette" />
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
          <SidebarIcon name="update" />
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
        <SidebarIcon name="feedback" />
      </a>
      </div>
    </div>
  );
}
