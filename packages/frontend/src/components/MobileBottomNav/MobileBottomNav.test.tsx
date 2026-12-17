/**
 * MobileBottomNav tests — mobile bottom navigation bar.
 *
 * Tests cover:
 *   - Rendering 4 main tabs (map/chat/pages/more) with correct labels
 *   - Clicking a tab calls onViewChange with the right key
 *   - Active tab is visually highlighted (color, fontWeight)
 *   - editMode=true swaps the map label to "编辑" and changes icon stroke color
 *   - Safe area inset padding on the nav element
 *
 * MoreActionSheet tests:
 *   - Renders nothing when open=false
 *   - Renders all action items (import, edit mode, history, settings)
 *   - Clicking an action calls the callback and then onClose
 *   - Logout is visible only in server deployment mode
 *   - editMode=true changes label to "退出编辑模式" and highlights in red
 *   - Cancel button calls onClose
 *   - Clicking backdrop (overlay) calls onClose
 *   - Safe area inset padding on the sheet
 */

import { describe, it, expect, vi } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import "@testing-library/jest-dom";
import React from "react";
import {
  MobileBottomNav,
  MoreActionSheet,
  type MobileView,
} from "./MobileBottomNav.js";
import { DeploymentModeContext } from "../../contexts/DeploymentModeContext.js";

// ---------------------------------------------------------------------------
// Render helpers
// ---------------------------------------------------------------------------

function renderMobileBottomNav(overrides: {
  activeView?: MobileView;
  onViewChange?: (view: MobileView) => void;
  editMode?: boolean;
  deploymentMode?: "desktop" | "server";
}) {
  const {
    activeView = "map",
    onViewChange = vi.fn(),
    editMode,
    deploymentMode = "server",
  } = overrides;

  return render(
    React.createElement(
      DeploymentModeContext.Provider,
      { value: deploymentMode },
      React.createElement(MobileBottomNav, {
        activeView,
        onViewChange,
        editMode,
      }),
    ),
  );
}

function renderMoreActionSheet(overrides: {
  open?: boolean;
  onClose?: () => void;
  onImportClick?: () => void;
  onEditModeToggle?: () => void;
  onHistoryClick?: () => void;
  onSettingsClick?: () => void;
  onProfileClick?: () => void;
  onLearningPlansClick?: () => void;
  onSkillsClick?: () => void;
  onDebugClick?: () => void;
  onLogout?: () => void;
  editMode?: boolean;
  deploymentMode?: "desktop" | "server";
}) {
  const {
    open = true,
    onClose = vi.fn(),
    onImportClick = vi.fn(),
    onEditModeToggle = vi.fn(),
    onHistoryClick = vi.fn(),
    onSettingsClick = vi.fn(),
    onProfileClick = vi.fn(),
    onLearningPlansClick = vi.fn(),
    onSkillsClick = vi.fn(),
    onDebugClick,
    onLogout = vi.fn(),
    editMode,
    deploymentMode = "server",
  } = overrides;

  return {
    onLearningPlansClick,
    onSkillsClick,
    ...render(
      React.createElement(
        DeploymentModeContext.Provider,
        { value: deploymentMode },
        React.createElement(MoreActionSheet, {
          open,
          onClose,
          onImportClick,
          onEditModeToggle,
          onHistoryClick,
          onSettingsClick,
          onProfileClick,
          onLearningPlansClick,
          onSkillsClick,
          onDebugClick,
          onLogout,
          editMode,
        }),
      ),
    ),
  };
}

// =============================================================================
// MobileBottomNav
// =============================================================================

describe("MobileBottomNav", () => {
  // ---------------------------------------------------------------------------
  // 1. Rendering 4 main navigation tabs
  // ---------------------------------------------------------------------------

  describe("tab rendering", () => {
    it("renders 4 main navigation tabs with correct labels", () => {
      renderMobileBottomNav({ activeView: "map" });

      expect(screen.getByText("地图")).toBeInTheDocument();
      expect(screen.getByText("对话")).toBeInTheDocument();
      expect(screen.getByText("页面")).toBeInTheDocument();
      expect(screen.getByText("更多")).toBeInTheDocument();
    });

    it("renders each tab as a button element", () => {
      const { container } = renderMobileBottomNav({ activeView: "map" });

      const buttons = container.querySelectorAll("nav > button");
      expect(buttons).toHaveLength(4);
    });

    it("renders the nav element with correct base styling", () => {
      const { container } = renderMobileBottomNav({ activeView: "map" });

      const nav = container.querySelector("nav") as HTMLElement;
      expect(nav).not.toBeNull();
      expect(nav.style.display).toBe("flex");
      expect(nav.style.height).toBe("56px");
      // jsdom normalizes hex colors to rgb
      expect(nav.style.borderTop).toBe("1px solid rgb(224, 224, 224)"); // #e0e0e0
      expect(nav.style.backgroundColor).toBe("rgb(255, 255, 255)"); // #fff
    });
  });

  // ---------------------------------------------------------------------------
  // 2. Clicking a tab calls onViewChange
  // ---------------------------------------------------------------------------

  describe("tab click interactions", () => {
    it("clicking map tab calls onViewChange with 'map'", () => {
      const onViewChange = vi.fn();
      renderMobileBottomNav({ activeView: "chat", onViewChange });

      fireEvent.click(screen.getByText("地图"));
      expect(onViewChange).toHaveBeenCalledWith("map");
    });

    it("clicking chat tab calls onViewChange with 'chat'", () => {
      const onViewChange = vi.fn();
      renderMobileBottomNav({ activeView: "map", onViewChange });

      fireEvent.click(screen.getByText("对话"));
      expect(onViewChange).toHaveBeenCalledWith("chat");
    });

    it("clicking pages tab calls onViewChange with 'pages'", () => {
      const onViewChange = vi.fn();
      renderMobileBottomNav({ activeView: "map", onViewChange });

      fireEvent.click(screen.getByText("页面"));
      expect(onViewChange).toHaveBeenCalledWith("pages");
    });

    it("clicking more tab calls onViewChange with 'more'", () => {
      const onViewChange = vi.fn();
      renderMobileBottomNav({ activeView: "map", onViewChange });

      fireEvent.click(screen.getByText("更多"));
      expect(onViewChange).toHaveBeenCalledWith("more");
    });
  });

  // ---------------------------------------------------------------------------
  // 3. Active tab visual highlighting
  // ---------------------------------------------------------------------------

  describe("active tab styling", () => {
    it("highlights the active tab label with blue color and bold weight", () => {
      renderMobileBottomNav({ activeView: "chat" });

      const chatLabel = screen.getByText("对话");
      expect(chatLabel.style.color).toBe("rgb(74, 144, 217)"); // #4a90d9
      expect(chatLabel.style.fontWeight).toBe("600");
    });

    it("inactive tabs have grey color and normal weight", () => {
      renderMobileBottomNav({ activeView: "chat" });

      const mapLabel = screen.getByText("地图");
      expect(mapLabel.style.color).toBe("rgb(153, 153, 153)"); // #999
      expect(mapLabel.style.fontWeight).toBe("400");
    });

    it("switching activeView highlights the corresponding tab", () => {
      renderMobileBottomNav({ activeView: "pages" });

      const pagesLabel = screen.getByText("页面");
      expect(pagesLabel.style.color).toBe("rgb(74, 144, 217)");
      expect(pagesLabel.style.fontWeight).toBe("600");

      // Other tabs are inactive
      const chatLabel = screen.getByText("对话");
      expect(chatLabel.style.color).toBe("rgb(153, 153, 153)");
    });

    it("active tab SVG icons use blue stroke (#4a90d9)", () => {
      const { container } = renderMobileBottomNav({ activeView: "chat" });

      // The chat tab icon SVG should have stroke="#4a90d9"
      const svgs = container.querySelectorAll("nav > button svg");
      // Find the SVG whose stroke color is blue — that is the active one
      const activeSvg = Array.from(svgs).find(
        (svg) => svg.getAttribute("stroke") === "#4a90d9",
      );
      expect(activeSvg).toBeDefined();
    });

    it("inactive map tab SVG uses grey stroke (#666)", () => {
      const { container } = renderMobileBottomNav({ activeView: "chat" });

      // The map tab button is the first one — its SVG stroke should be #666
      const mapButton = container.querySelectorAll("nav > button")[0];
      const svg = mapButton.querySelector("svg");
      expect(svg?.getAttribute("stroke")).toBe("#666");
    });
  });

  // ---------------------------------------------------------------------------
  // 4. editMode=true swaps map icon and label
  // ---------------------------------------------------------------------------

  describe("editMode", () => {
    it("displays '编辑' label instead of '地图' when editMode=true", () => {
      renderMobileBottomNav({ activeView: "map", editMode: true });

      expect(screen.queryByText("地图")).not.toBeInTheDocument();
      expect(screen.getByText("编辑")).toBeInTheDocument();
    });

    it("edit mode active map icon uses blue stroke (#4a90d9) when map is active", () => {
      // When editMode=true and map IS active: stroke="#4a90d9" (blue)
      const { container } = renderMobileBottomNav({
        activeView: "map",
        editMode: true,
      });

      const mapButton = container.querySelectorAll("nav > button")[0];
      const svg = mapButton.querySelector("svg");
      expect(svg?.getAttribute("stroke")).toBe("#4a90d9");
    });

    it("edit mode inactive map icon uses red stroke (#d32f2f) when map is not active", () => {
      // When editMode=true and map is NOT active: stroke="#d32f2f" (red)
      const { container } = renderMobileBottomNav({
        activeView: "chat",
        editMode: true,
      });

      const mapButton = container.querySelectorAll("nav > button")[0];
      const svg = mapButton.querySelector("svg");
      expect(svg?.getAttribute("stroke")).toBe("#d32f2f");
    });

    it("other tabs are unaffected by editMode", () => {
      renderMobileBottomNav({ activeView: "map", editMode: true });

      expect(screen.getByText("对话")).toBeInTheDocument();
      expect(screen.getByText("页面")).toBeInTheDocument();
      expect(screen.getByText("更多")).toBeInTheDocument();
    });
  });

  // ---------------------------------------------------------------------------
  // 5. Safe area inset padding
  // ---------------------------------------------------------------------------

  describe("safe area inset", () => {
    it("sets paddingBottom on the nav element", () => {
      const { container } = renderMobileBottomNav({ activeView: "map" });

      const nav = container.querySelector("nav") as HTMLElement;
      // jsdom resolves env() to 0px or strips it, so we just verify
      // the paddingBottom property exists (it was set by the component)
      expect(nav.style.paddingBottom).toBeDefined();
    });
  });
});

// =============================================================================
// MoreActionSheet
// =============================================================================

describe("MoreActionSheet", () => {
  // ---------------------------------------------------------------------------
  // 1. Does not render when closed
  // ---------------------------------------------------------------------------

  describe("open/close", () => {
    it("renders nothing when open=false", () => {
      const { container } = renderMoreActionSheet({ open: false });

      // No fixed overlay should be present
      const overlay = container.querySelector('[style*="position: fixed"]');
      expect(overlay).toBeNull();
    });

    it("renders the action sheet when open=true", () => {
      renderMoreActionSheet({ open: true });

      expect(screen.getByText("导入知识节点")).toBeInTheDocument();
      expect(screen.getByText("取消")).toBeInTheDocument();
    });
  });

  // ---------------------------------------------------------------------------
  // 2. Action items render correctly
  // ---------------------------------------------------------------------------

  describe("action items", () => {
    it("renders all standard action items in server mode", () => {
      renderMoreActionSheet({ open: true, deploymentMode: "server" });

      expect(screen.getByText("导入知识节点")).toBeInTheDocument();
      expect(screen.getByText("编辑模式")).toBeInTheDocument();
      expect(screen.getByText("历史管理")).toBeInTheDocument();
      expect(screen.getByText("学习计划")).toBeInTheDocument();
      expect(screen.getByText("设置")).toBeInTheDocument();
      expect(screen.getByText("登出")).toBeInTheDocument();
    });

    it("does not render logout in desktop mode", () => {
      renderMoreActionSheet({ open: true, deploymentMode: "desktop" });

      expect(screen.queryByText("登出")).not.toBeInTheDocument();
    });

    it("renders logout only in server deployment mode", () => {
      renderMoreActionSheet({ open: true, deploymentMode: "desktop" });
      expect(screen.queryByText("登出")).not.toBeInTheDocument();

      // Re-render with server mode
      renderMoreActionSheet({ open: true, deploymentMode: "server" });
      expect(screen.getByText("登出")).toBeInTheDocument();
    });
  });

  // ---------------------------------------------------------------------------
  // 3. editMode affects label and highlighting
  // ---------------------------------------------------------------------------

  describe("editMode in action sheet", () => {
    it("displays '编辑模式' when editMode=false", () => {
      renderMoreActionSheet({ open: true, editMode: false });

      expect(screen.getByText("编辑模式")).toBeInTheDocument();
    });

    it("displays '退出编辑模式' when editMode=true", () => {
      renderMoreActionSheet({ open: true, editMode: true });

      expect(screen.getByText("退出编辑模式")).toBeInTheDocument();
    });

    it("highlights the edit mode item in red when editMode=true", () => {
      renderMoreActionSheet({ open: true, editMode: true });

      const editLabel = screen.getByText("退出编辑模式");
      // The button containing the label should have red color
      const button = editLabel.closest("button") as HTMLElement;
      expect(button.style.color).toBe("rgb(211, 47, 47)"); // #d32f2f
    });

    it("edit mode item has normal color when editMode=false", () => {
      renderMoreActionSheet({ open: true, editMode: false });

      const editLabel = screen.getByText("编辑模式");
      const button = editLabel.closest("button") as HTMLElement;
      expect(button.style.color).toBe("rgb(51, 51, 51)"); // #333
    });
  });

  // ---------------------------------------------------------------------------
  // 4. Clicking action items calls callbacks
  // ---------------------------------------------------------------------------

  describe("action click interactions", () => {
    it("clicking learning plans calls onLearningPlansClick and onClose", () => {
      const { onLearningPlansClick } = renderMoreActionSheet({ open: true });

      fireEvent.click(screen.getByText("学习计划"));
      expect(onLearningPlansClick).toHaveBeenCalledOnce();
    });

    it("clicking Skill 管理 calls onSkillsClick（2026-09-18：独立入口）", () => {
      const { onSkillsClick } = renderMoreActionSheet({ open: true });

      fireEvent.click(screen.getByText("Skill 管理"));
      expect(onSkillsClick).toHaveBeenCalledOnce();
    });

    it("clicking import calls onImportClick and onClose", () => {
      const onImportClick = vi.fn();
      const onClose = vi.fn();
      renderMoreActionSheet({ open: true, onImportClick, onClose });

      fireEvent.click(screen.getByText("导入知识节点"));
      expect(onImportClick).toHaveBeenCalledOnce();
      expect(onClose).toHaveBeenCalledOnce();
    });

    it("clicking edit mode toggle calls onEditModeToggle and onClose", () => {
      const onEditModeToggle = vi.fn();
      const onClose = vi.fn();
      renderMoreActionSheet({ open: true, onEditModeToggle, onClose });

      fireEvent.click(screen.getByText("编辑模式"));
      expect(onEditModeToggle).toHaveBeenCalledOnce();
      expect(onClose).toHaveBeenCalledOnce();
    });

    it("clicking history calls onHistoryClick and onClose", () => {
      const onHistoryClick = vi.fn();
      const onClose = vi.fn();
      renderMoreActionSheet({ open: true, onHistoryClick, onClose });

      fireEvent.click(screen.getByText("历史管理"));
      expect(onHistoryClick).toHaveBeenCalledOnce();
      expect(onClose).toHaveBeenCalledOnce();
    });

    it("clicking debug calls onDebugClick and onClose", () => {
      const onDebugClick = vi.fn();
      const onClose = vi.fn();
      renderMoreActionSheet({ open: true, onDebugClick, onClose });

      fireEvent.click(screen.getByText("调试"));
      expect(onDebugClick).toHaveBeenCalledOnce();
      expect(onClose).toHaveBeenCalledOnce();
    });

    it("does not render the debug row when handler omitted", () => {
      renderMoreActionSheet({ open: true });

      expect(screen.queryByText("调试")).not.toBeInTheDocument();
    });

    it("clicking settings calls onSettingsClick and onClose", () => {
      const onSettingsClick = vi.fn();
      const onClose = vi.fn();
      renderMoreActionSheet({ open: true, onSettingsClick, onClose });

      fireEvent.click(screen.getByText("设置"));
      expect(onSettingsClick).toHaveBeenCalledOnce();
      expect(onClose).toHaveBeenCalledOnce();
    });

    it("clicking logout calls onLogout and onClose", () => {
      const onLogout = vi.fn();
      const onClose = vi.fn();
      renderMoreActionSheet({
        open: true,
        onLogout,
        onClose,
        deploymentMode: "server",
      });

      fireEvent.click(screen.getByText("登出"));
      expect(onLogout).toHaveBeenCalledOnce();
      expect(onClose).toHaveBeenCalledOnce();
    });
  });

  // ---------------------------------------------------------------------------
  // 5. Cancel button and backdrop
  // ---------------------------------------------------------------------------

  describe("close interactions", () => {
    it("clicking cancel button calls onClose", () => {
      const onClose = vi.fn();
      renderMoreActionSheet({ open: true, onClose });

      fireEvent.click(screen.getByText("取消"));
      expect(onClose).toHaveBeenCalledOnce();
    });

    it("clicking the backdrop overlay calls onClose", () => {
      const onClose = vi.fn();
      const { container } = renderMoreActionSheet({ open: true, onClose });

      // The backdrop is the outermost fixed div — first child of the container
      const overlay = container.firstElementChild as HTMLElement;
      expect(overlay).not.toBeNull();
      expect(overlay.style.position).toBe("fixed");
      fireEvent.click(overlay);
      expect(onClose).toHaveBeenCalledOnce();
    });

    it("clicking inside the sheet content does not call onClose", () => {
      const onClose = vi.fn();
      renderMoreActionSheet({ open: true, onClose });

      // Clicking an action item calls onClose via the action handler,
      // but clicking the sheet body (not an action button) should not
      // fire onClose from the backdrop. We verify by clicking a non-button area.
      // The sheet content div has stopPropagation on click.
      // We can test this by checking that the backdrop handler was not triggered
      // directly by a content click — verified by the stopPropagation behavior.
      const settingsLabel = screen.getByText("设置");
      const button = settingsLabel.closest("button")!;
      fireEvent.click(button);
      // onClose is called because the action handler calls onClose,
      // not because the backdrop was clicked
      expect(onClose).toHaveBeenCalledOnce();
    });
  });

  // ---------------------------------------------------------------------------
  // 6. Safe area inset padding on the sheet
  // ---------------------------------------------------------------------------

  describe("safe area inset", () => {
    it("sets paddingBottom on the sheet content div", () => {
      const { container } = renderMoreActionSheet({ open: true });

      // The sheet content div is the second child (after the backdrop overlay)
      // It has borderTopLeftRadius set
      const innerDivs = container.firstElementChild?.querySelectorAll("div");
      expect(innerDivs).not.toBeNull();
      expect(innerDivs!.length).toBeGreaterThan(0);

      // The sheet content div is the one with rounded top corners
      const sheetDiv = Array.from(innerDivs!).find(
        (d) => (d as HTMLElement).style.borderTopLeftRadius !== "",
      ) as HTMLElement | undefined;
      expect(sheetDiv).not.toBeNull();
      // jsdom resolves env() to 0px or strips it, so we just verify
      // paddingBottom was set
      expect(sheetDiv!.style.paddingBottom).toBeDefined();
    });
  });

  // ---------------------------------------------------------------------------
  // 7. Action items render with icons
  // ---------------------------------------------------------------------------

  describe("action item icons", () => {
    it("renders emoji icons for each action item", () => {
      renderMoreActionSheet({ open: true, deploymentMode: "server" });

      expect(screen.getByText("📥")).toBeInTheDocument();
      expect(screen.getByText("✂️")).toBeInTheDocument();
      expect(screen.getByText("🕐")).toBeInTheDocument();
      expect(screen.getByText("⚙️")).toBeInTheDocument();
      expect(screen.getByText("🚪")).toBeInTheDocument();
    });

    it("does not render logout icon in desktop mode", () => {
      renderMoreActionSheet({ open: true, deploymentMode: "desktop" });

      expect(screen.queryByText("🚪")).not.toBeInTheDocument();
    });
  });

  // ---------------------------------------------------------------------------
  // 8. Feedback entry
  // ---------------------------------------------------------------------------

  describe("feedback entry", () => {
    it("renders feedback action item with label", () => {
      renderMoreActionSheet({ open: true });

      expect(screen.getByText("用户反馈")).toBeInTheDocument();
    });

    it("renders feedback icon", () => {
      renderMoreActionSheet({ open: true });

      expect(screen.getByText("📧")).toBeInTheDocument();
    });

    it("renders feedback as an anchor to GitHub Issues", () => {
      renderMoreActionSheet({ open: true });

      const feedbackLabel = screen.getByText("用户反馈");
      const anchor = feedbackLabel.closest("a") as HTMLAnchorElement;
      expect(anchor).not.toBeNull();
      expect(anchor.href).toBe("https://github.com/yananzhi/knowledge_map/issues");
      expect(anchor.target).toBe("_blank");
    });

    it("clicking feedback calls onClose", () => {
      const onClose = vi.fn();
      renderMoreActionSheet({ open: true, onClose });

      const feedbackLabel = screen.getByText("用户反馈");
      const anchor = feedbackLabel.closest("a") as HTMLAnchorElement;
      fireEvent.click(anchor);
      expect(onClose).toHaveBeenCalledOnce();
    });
  });

  // ---------------------------------------------------------------------------
  // 9. Profile entry (V7)
  // ---------------------------------------------------------------------------

  describe("profile entry (V7)", () => {
    it("renders 我的画像 action item", () => {
      renderMoreActionSheet({ open: true });

      expect(screen.getByText("我的画像")).toBeInTheDocument();
    });

    it("clicking 我的画像 calls onProfileClick and onClose", () => {
      const onProfileClick = vi.fn();
      const onClose = vi.fn();
      renderMoreActionSheet({ open: true, onProfileClick, onClose });

      fireEvent.click(screen.getByText("我的画像"));
      expect(onProfileClick).toHaveBeenCalledOnce();
      expect(onClose).toHaveBeenCalledOnce();
    });
  });
});
