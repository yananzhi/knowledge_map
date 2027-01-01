import { useTranslation } from "react-i18next";
import { useDeploymentMode } from "../../contexts/DeploymentModeContext.js";
import { useColorScheme, COLOR_SCHEME_LABEL_KEYS } from "../../contexts/ColorSchemeContext.js";
import { GITHUB_ISSUES_URL } from "../../utils/release-links.js";
import React from "react";

export type MobileView = "map" | "chat" | "pages" | "settings" | "history" | "import" | "more";

interface MobileBottomNavProps {
  activeView: MobileView;
  onViewChange: (view: MobileView) => void;
  editMode?: boolean;
}

export function MobileBottomNav({ activeView, onViewChange, editMode }: MobileBottomNavProps) {
  const { t } = useTranslation();
  const deploymentMode = useDeploymentMode();

  const mainTabs: { key: MobileView; label: string; icon: React.ReactNode }[] = [
    {
      key: "map",
      label: editMode ? t("mobileNav.edit") : t("mobileNav.map"),
      icon: editMode ? (
        <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke={activeView === "map" ? "#4a90d9" : "#d32f2f"} strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <circle cx="6" cy="6" r="3" />
          <line x1="6" y1="9" x2="6" y2="21" />
          <path d="M6 18c3-2 6 0 6-3V9" />
          <path d="M14 4l5 5-5 5" />
        </svg>
      ) : (
        <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke={activeView === "map" ? "#4a90d9" : "#666"} strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <circle cx="12" cy="12" r="10" />
          <path d="M12 2a14.5 14.5 0 0 0 0 20 14.5 14.5 0 0 0 0-20" />
          <path d="M2 12h20" />
        </svg>
      ),
    },
    {
      key: "chat",
      label: t("mobileNav.chat"),
      icon: (
        <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke={activeView === "chat" ? "#4a90d9" : "#666"} strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
        </svg>
      ),
    },
    {
      key: "pages",
      label: t("mobileNav.pages"),
      icon: (
        <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke={activeView === "pages" ? "#4a90d9" : "#666"} strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
          <polyline points="14 2 14 8 20 8" />
          <line x1="16" y1="13" x2="8" y2="13" />
          <line x1="16" y1="17" x2="8" y2="17" />
          <polyline points="10 9 9 9 8 9" />
        </svg>
      ),
    },
    {
      key: "more",
      label: t("mobileNav.more"),
      icon: (
        <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke={activeView === "more" ? "#4a90d9" : "#666"} strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <circle cx="12" cy="12" r="1" />
          <circle cx="19" cy="12" r="1" />
          <circle cx="5" cy="12" r="1" />
        </svg>
      ),
    },
  ];

  return (
    <nav
      style={{
        display: "flex",
        height: 56,
        borderTop: "1px solid #e0e0e0",
        backgroundColor: "#fff",
        flexShrink: 0,
        paddingBottom: "env(safe-area-inset-bottom, 0px)",
      }}
    >
      {mainTabs.map((tab) => (
        <button
          key={tab.key}
          onClick={() => onViewChange(tab.key)}
          style={{
            flex: 1,
            display: "flex",
            flexDirection: "column",
            alignItems: "center",
            justifyContent: "center",
            gap: 2,
            border: "none",
            background: "transparent",
            cursor: "pointer",
            padding: 0,
            minWidth: 0,
            WebkitTapHighlightColor: "transparent",
          }}
        >
          {tab.icon}
          <span style={{
            fontSize: 10,
            color: activeView === tab.key ? "#4a90d9" : "#999",
            fontWeight: activeView === tab.key ? 600 : 400,
            fontFamily: "system-ui, -apple-system, sans-serif",
          }}>
            {tab.label}
          </span>
        </button>
      ))}
    </nav>
  );
}

/** "More" action sheet — bottom sheet with overflow menu items */
interface MoreActionSheetProps {
  open: boolean;
  onClose: () => void;
  onImportClick: () => void;
  onEditModeToggle: () => void;
  onHistoryClick: () => void;
  onSettingsClick: () => void;
  onProfileClick: () => void;
  profileDirty?: boolean;
  onLearningPlansClick: () => void;
  onSkillsClick: () => void;
  onDependencyGraphClick?: () => void;
  onLogout: () => void;
  onHelpClick?: () => void;
  onRefreshClick?: () => void;
  onDebugClick?: () => void;
  editMode?: boolean;
}

export function MoreActionSheet({
  open, onClose, onImportClick, onEditModeToggle, profileDirty,
  onHistoryClick, onSettingsClick, onProfileClick, onLearningPlansClick, onSkillsClick, onDependencyGraphClick, onLogout, onHelpClick, onRefreshClick, onDebugClick, editMode,
}: MoreActionSheetProps) {
  const { t } = useTranslation();
  const deploymentMode = useDeploymentMode();
  const { scheme, cycleScheme } = useColorScheme();

  if (!open) return null;

  const actions = [
    { label: t("sidebar.importNodes"), icon: "📥", action: onImportClick },
    { label: editMode ? t("sidebar.exitEditMode") : t("mobileNav.editMode"), icon: "✂️", action: onEditModeToggle, highlight: editMode },
    ...(onRefreshClick ? [{ label: t("sidebar.refreshMap"), icon: "🔄", action: onRefreshClick as () => void }] : []),
    { label: t("sidebar.history"), icon: "🕐", action: onHistoryClick },
    { label: t(profileDirty ? "profile.unsavedLabel" : "sidebar.profile"), icon: "👤", action: onProfileClick },
    { label: t("sidebar.learningPlans"), icon: "📋", action: onLearningPlansClick },
    { label: t("sidebar.skills"), icon: "🧩", action: onSkillsClick },
    ...(onDependencyGraphClick ? [{ label: t("sidebar.dependencyGraph"), icon: "🌲", action: onDependencyGraphClick as () => void }] : []),
    { label: t("mobileNav.switchColorScheme", { scheme: t(COLOR_SCHEME_LABEL_KEYS[scheme]) }), icon: "🎨", action: cycleScheme },
    { label: t("sidebar.settings"), icon: "⚙️", action: onSettingsClick },
    ...(onHelpClick ? [{ label: t("sidebar.userManual"), icon: "📖", action: onHelpClick as () => void }] : []),
    ...(onDebugClick ? [{ label: t("sidebar.debug"), icon: "🐞", action: onDebugClick as () => void }] : []),
    { label: t("sidebar.feedback"), icon: "📧", href: GITHUB_ISSUES_URL },
    ...(deploymentMode === "server" ? [{ label: t("mobileNav.logout"), icon: "🚪", action: onLogout }] : []),
  ];

  return (
    <div
      style={{
        position: "fixed", inset: 0, zIndex: 1100,
        background: "rgba(0,0,0,0.4)",
        display: "flex", flexDirection: "column",
        justifyContent: "flex-end",
      }}
      onClick={onClose}
    >
      <div
        style={{
          backgroundColor: "#fff",
          borderTopLeftRadius: 16,
          borderTopRightRadius: 16,
          padding: "8px 0",
          paddingBottom: "calc(8px + env(safe-area-inset-bottom, 0px))",
          maxHeight: "60vh",
          overflowY: "auto",
          overscrollBehavior: "contain",
        }}
        onClick={(e) => e.stopPropagation()}
      >
        {actions.map((a, i) => {
          const sharedStyle: React.CSSProperties = {
            display: "flex",
            alignItems: "center",
            gap: 12,
            width: "100%",
            padding: "14px 20px",
            border: "none",
            background: "transparent",
            cursor: "pointer",
            fontSize: 16,
            fontFamily: "system-ui, -apple-system, sans-serif",
            color: a.highlight ? "#d32f2f" : "#333",
            textAlign: "left",
            WebkitTapHighlightColor: "transparent",
          };
          if ("action" in a && typeof a.action === "function") {
            return (
              <button
                key={i}
                onClick={() => { a.action(); onClose(); }}
                style={sharedStyle}
              >
                <span style={{ fontSize: 20 }}>{a.icon}</span>
                <span>{a.label}</span>
              </button>
            );
          }
          // href-based action (e.g. GitHub Issues feedback link)
          const href = (a as { href?: string }).href;
          return (
            <a
              key={i}
              href={href}
              target="_blank"
              rel="noopener noreferrer"
              onClick={onClose}
              style={{ ...sharedStyle, textDecoration: "none" }}
            >
              <span style={{ fontSize: 20 }}>{a.icon}</span>
              <span>{a.label}</span>
            </a>
          );
        })}
        <div style={{ height: 8, borderTop: "1px solid #e0e0e0", margin: "0 16px" }} />
        <button
          onClick={onClose}
          style={{
            display: "block",
            width: "100%",
            padding: "14px 20px",
            border: "none",
            background: "transparent",
            cursor: "pointer",
            fontSize: 16,
            fontFamily: "system-ui, -apple-system, sans-serif",
            color: "#999",
            textAlign: "center",
            WebkitTapHighlightColor: "transparent",
          }}
        >
          {t("common.cancel")}
        </button>
      </div>
    </div>
  );
}
