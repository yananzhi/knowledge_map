/**
 * LeftSidebar tests — desktop sidebar navigation.
 *
 * Tests cover:
 *   - Feedback entry: opens the repository's GitHub Issues page
 *   - Feedback entry: renders envelope SVG icon
 *   - Check-update entry: opens the GitHub Releases page in desktop mode
 */

import { describe, it, expect, vi } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import "@testing-library/jest-dom";
import React from "react";
import { LeftSidebar } from "./LeftSidebar.js";
import { DeploymentModeContext } from "../../contexts/DeploymentModeContext.js";
import { DeviceContext } from "../../contexts/DeviceContext.js";

// ---------------------------------------------------------------------------
// Render helper
// ---------------------------------------------------------------------------

interface LeftSidebarOverrides {
  onSettingsClick?: () => void;
  onHistoryClick?: () => void;
  onProfileClick?: () => void;
  onLearningPlansClick?: () => void;
  onSkillsClick?: () => void;
  onDebugClick?: () => void;
  onOpenInBrowser?: () => void;
  editMode?: boolean;
  onEditModeToggle?: () => void;
  onImportClick?: () => void;
  onSearchClick?: () => void;
  deploymentMode?: "desktop" | "server";
  isMobile?: boolean;
}

function renderLeftSidebar(overrides: LeftSidebarOverrides = {}) {
  const {
    onSettingsClick = vi.fn(),
    onHistoryClick = vi.fn(),
    onProfileClick = vi.fn(),
    onLearningPlansClick,
    onSkillsClick,
    onDebugClick,
    editMode,
    onEditModeToggle = vi.fn(),
    onImportClick = vi.fn(),
    onSearchClick = vi.fn(),
    onOpenInBrowser,
    deploymentMode = "desktop",
    isMobile = false,
  } = overrides;

  return render(
    React.createElement(
      DeviceContext.Provider,
      { value: isMobile ? "mobile" : "desktop" },
      React.createElement(
        DeploymentModeContext.Provider,
        { value: deploymentMode },
        React.createElement(LeftSidebar, {
          onSettingsClick,
          onHistoryClick,
          onProfileClick,
          onLearningPlansClick,
          onSkillsClick,
          onDebugClick,
          editMode,
          onEditModeToggle,
          onImportClick,
          onSearchClick,
          onOpenInBrowser,
        }),
      ),
    ),
  );
}

// =============================================================================
// LeftSidebar — Profile entry (V6)
// =============================================================================

describe("LeftSidebar profile entry (V6)", () => {
  it("renders a profile button with title on desktop", () => {
    renderLeftSidebar({ isMobile: false });
    const profileButton = screen.getByTitle("我的画像");
    expect(profileButton).toBeInTheDocument();
    expect(profileButton.tagName).toBe("BUTTON");
  });

  it("clicking profile button calls onProfileClick", () => {
    const onProfileClick = vi.fn();
    renderLeftSidebar({ isMobile: false, onProfileClick });

    fireEvent.click(screen.getByTitle("我的画像"));
    expect(onProfileClick).toHaveBeenCalledOnce();
  });
});

// =============================================================================
// LeftSidebar — Learning plans entry (09 增量 6)
// =============================================================================

describe("LeftSidebar learning plans entry", () => {
  it("renders a learning plans button with title when handler provided", () => {
    renderLeftSidebar({ isMobile: false, onLearningPlansClick: vi.fn() });
    const button = screen.getByTitle("学习计划");
    expect(button).toBeInTheDocument();
    expect(button.tagName).toBe("BUTTON");
  });

  it("does not render the button when handler omitted", () => {
    renderLeftSidebar({ isMobile: false });
    expect(screen.queryByTitle("学习计划")).not.toBeInTheDocument();
  });

  it("clicking learning plans button calls onLearningPlansClick", () => {
    const onLearningPlansClick = vi.fn();
    renderLeftSidebar({ isMobile: false, onLearningPlansClick });

    fireEvent.click(screen.getByTitle("学习计划"));
    expect(onLearningPlansClick).toHaveBeenCalledOnce();
  });
});

// =============================================================================
// LeftSidebar — Skill 管理独立入口（2026-09-18：从设置面板移出）
// =============================================================================

describe("LeftSidebar skills entry", () => {
  it("renders a skills button with title when handler provided", () => {
    renderLeftSidebar({ isMobile: false, onSkillsClick: vi.fn() });
    const button = screen.getByTitle("Skill 管理");
    expect(button).toBeInTheDocument();
    expect(button.tagName).toBe("BUTTON");
  });

  it("does not render the button when handler omitted", () => {
    renderLeftSidebar({ isMobile: false });
    expect(screen.queryByTitle("Skill 管理")).not.toBeInTheDocument();
  });

  it("clicking skills button calls onSkillsClick", () => {
    const onSkillsClick = vi.fn();
    renderLeftSidebar({ isMobile: false, onSkillsClick });

    fireEvent.click(screen.getByTitle("Skill 管理"));
    expect(onSkillsClick).toHaveBeenCalledOnce();
  });
});

// =============================================================================
// LeftSidebar — Debug entry
// =============================================================================

describe("LeftSidebar debug entry", () => {
  it("renders a debug button with title when handler provided", () => {
    renderLeftSidebar({ isMobile: false, onDebugClick: vi.fn() });
    const button = screen.getByTitle("调试");
    expect(button).toBeInTheDocument();
    expect(button.tagName).toBe("BUTTON");
  });

  it("does not render the button when handler omitted", () => {
    renderLeftSidebar({ isMobile: false });
    expect(screen.queryByTitle("调试")).not.toBeInTheDocument();
  });

  it("clicking debug button calls onDebugClick", () => {
    const onDebugClick = vi.fn();
    renderLeftSidebar({ isMobile: false, onDebugClick });

    fireEvent.click(screen.getByTitle("调试"));
    expect(onDebugClick).toHaveBeenCalledOnce();
  });
});

// =============================================================================
// LeftSidebar — 在浏览器中打开（网页版入口）
// =============================================================================

describe("LeftSidebar open-in-browser entry", () => {
  const TITLE = "在浏览器中打开（网页版）";

  it("renders a browser button with title in desktop mode", () => {
    renderLeftSidebar({ isMobile: false, onOpenInBrowser: vi.fn() });
    const button = screen.getByTitle(TITLE);
    expect(button).toBeInTheDocument();
    expect(button.tagName).toBe("BUTTON");
  });

  it("renders a globe-shaped SVG icon consistent with other entries", () => {
    renderLeftSidebar({ isMobile: false, onOpenInBrowser: vi.fn() });
    const svg = screen.getByTitle(TITLE).querySelector("svg");
    expect(svg).not.toBeNull();
    expect(svg?.getAttribute("width")).toBe("20");
    expect(svg?.getAttribute("stroke")).toBe("#666");
  });

  it("does not render the button when handler omitted", () => {
    renderLeftSidebar({ isMobile: false });
    expect(screen.queryByTitle(TITLE)).not.toBeInTheDocument();
  });

  it("does not render the button in server (web) mode — already in a browser", () => {
    renderLeftSidebar({ isMobile: false, deploymentMode: "server", onOpenInBrowser: vi.fn() });
    expect(screen.queryByTitle(TITLE)).not.toBeInTheDocument();
  });

  it("clicking the button calls onOpenInBrowser", () => {
    const onOpenInBrowser = vi.fn();
    renderLeftSidebar({ isMobile: false, onOpenInBrowser });

    fireEvent.click(screen.getByTitle(TITLE));
    expect(onOpenInBrowser).toHaveBeenCalledOnce();
  });
});

// =============================================================================
// LeftSidebar — Feedback entry
// =============================================================================

describe("LeftSidebar feedback entry", () => {
  it("renders a link to the repository's GitHub Issues page on mobile", () => {
    renderLeftSidebar({ isMobile: true });
    const feedbackLink = screen.getByTitle("用户反馈") as HTMLAnchorElement;
    expect(feedbackLink.tagName).toBe("A");
    expect(feedbackLink.href).toBe("https://github.com/yananzhi/knowledge_map/issues");
    expect(feedbackLink.target).toBe("_blank");
  });

  it("renders a link to the repository's GitHub Issues page on desktop", () => {
    renderLeftSidebar({ isMobile: false });
    const feedbackLink = screen.getByTitle("用户反馈") as HTMLAnchorElement;
    expect(feedbackLink.tagName).toBe("A");
    expect(feedbackLink.href).toBe("https://github.com/yananzhi/knowledge_map/issues");
  });

  it("renders an envelope SVG icon inside the link", () => {
    renderLeftSidebar({ isMobile: true });
    const feedbackLink = screen.getByTitle("用户反馈");
    const svg = feedbackLink.querySelector("svg");
    expect(svg).not.toBeNull();
  });
});

// =============================================================================
// LeftSidebar — Check for updates
// =============================================================================

describe("LeftSidebar check-for-updates entry", () => {
  it("opens the GitHub Releases page in desktop mode", () => {
    renderLeftSidebar({ deploymentMode: "desktop" });
    const updateLink = screen.getByTitle("检查更新") as HTMLAnchorElement;
    expect(updateLink.tagName).toBe("A");
    expect(updateLink.href).toBe("https://github.com/yananzhi/knowledge_map/releases");
    expect(updateLink.target).toBe("_blank");
  });

  it("stays hidden in server mode", () => {
    renderLeftSidebar({ deploymentMode: "server" });
    expect(screen.queryByTitle("检查更新")).toBeNull();
  });
});
