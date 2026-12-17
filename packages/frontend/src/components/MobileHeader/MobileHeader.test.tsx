/**
 * MobileHeader tests — mobile top header bar (44px height).
 *
 * Tests cover:
 *   - Renders correct title for each mobileView
 *   - Header container has 44px height and shared base styles
 *   - Map view: reset focus button appears only when hasFocus=true
 *   - Map view: clicking reset focus button calls onResetFocus
 *   - Map view: no reset focus button when hasFocus=false/undefined
 *   - Chat view: displays session title or fallback "AI 对话"
 *   - Chat view: session picker button fires onSessionPickerOpen
 *   - Chat view: new session button fires onNewSession
 *   - Pages view without pageTitle: shows "学习页面"
 *   - Pages view with pageTitle: shows back button and page title
 *   - Pages view: back button fires onPageBack
 *   - Settings/history/import views: back button fires onBack
 *   - Settings/history/import views: display correct title text
 *   - "more" view renders null
 */

import { describe, it, expect, vi } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import "@testing-library/jest-dom";
import React from "react";
import { MobileHeader } from "./MobileHeader.js";
import type { MobileView } from "../MobileBottomNav/MobileBottomNav.js";

// ---------------------------------------------------------------------------
// Render helper
// ---------------------------------------------------------------------------

interface MobileHeaderOverrides {
  activeView?: MobileView;
  sessionTitle?: string;
  pageTitle?: string;
  onSessionPickerOpen?: () => void;
  onNewSession?: () => void;
  onPageBack?: () => void;
  onBack?: () => void;
  onResetFocus?: () => void;
  hasFocus?: boolean;
}

function renderMobileHeader(overrides: MobileHeaderOverrides = {}) {
  const {
    activeView = "map",
    sessionTitle,
    pageTitle,
    onSessionPickerOpen = vi.fn(),
    onNewSession = vi.fn(),
    onPageBack = vi.fn(),
    onBack = vi.fn(),
    onResetFocus = vi.fn(),
    hasFocus,
  } = overrides;

  return render(
    React.createElement(MobileHeader, {
      activeView,
      sessionTitle,
      pageTitle,
      onSessionPickerOpen,
      onNewSession,
      onPageBack,
      onBack,
      onResetFocus,
      hasFocus,
    }),
  );
}

// =============================================================================
// MobileHeader
// =============================================================================

describe("MobileHeader", () => {
  // ---------------------------------------------------------------------------
  // 1. Correct title for each mobileView
  // ---------------------------------------------------------------------------

  describe("title per view", () => {
    it("shows '知识地图' for map view", () => {
      renderMobileHeader({ activeView: "map" });
      expect(screen.getByText("知识地图")).toBeInTheDocument();
    });

    it("shows session title for chat view when provided", () => {
      renderMobileHeader({ activeView: "chat", sessionTitle: "我的会话" });
      expect(screen.getByText("我的会话")).toBeInTheDocument();
    });

    it("shows fallback 'AI 对话' for chat view when sessionTitle is undefined", () => {
      renderMobileHeader({ activeView: "chat" });
      expect(screen.getByText("AI 对话")).toBeInTheDocument();
    });

    it("shows '学习页面' for pages view without pageTitle", () => {
      renderMobileHeader({ activeView: "pages" });
      expect(screen.getByText("学习页面")).toBeInTheDocument();
    });

    it("shows pageTitle for pages view when provided", () => {
      renderMobileHeader({ activeView: "pages", pageTitle: "React Hooks" });
      expect(screen.getByText("React Hooks")).toBeInTheDocument();
    });

    it("shows '设置' for settings view", () => {
      renderMobileHeader({ activeView: "settings" });
      expect(screen.getByText("设置")).toBeInTheDocument();
    });

    it("shows '历史管理' for history view", () => {
      renderMobileHeader({ activeView: "history" });
      expect(screen.getByText("历史管理")).toBeInTheDocument();
    });

    it("shows '导入知识' for import view", () => {
      renderMobileHeader({ activeView: "import" });
      expect(screen.getByText("导入知识")).toBeInTheDocument();
    });

    it("renders nothing for 'more' view", () => {
      const { container } = renderMobileHeader({ activeView: "more" });
      expect(container.innerHTML).toBe("");
    });
  });

  // ---------------------------------------------------------------------------
  // 2. Header container height and base styles
  // ---------------------------------------------------------------------------

  describe("header container styles", () => {
    it("has 44px height", () => {
      const { container } = renderMobileHeader({ activeView: "map" });
      const header = container.firstElementChild as HTMLElement;
      expect(header).not.toBeNull();
      expect(header.style.height).toBe("44px");
    });

    it("uses flex display with center alignment", () => {
      const { container } = renderMobileHeader({ activeView: "map" });
      const header = container.firstElementChild as HTMLElement;
      expect(header.style.display).toBe("flex");
      expect(header.style.alignItems).toBe("center");
    });

    it("has bottom border and background color", () => {
      const { container } = renderMobileHeader({ activeView: "map" });
      const header = container.firstElementChild as HTMLElement;
      // jsdom normalizes hex colors to rgb
      expect(header.style.borderBottom).toBe("1px solid rgb(224, 224, 224)"); // #e0e0e0
      expect(header.style.backgroundColor).toBe("rgb(245, 245, 245)"); // #f5f5f5
    });

    it("does not shrink (flexShrink: 0)", () => {
      const { container } = renderMobileHeader({ activeView: "map" });
      const header = container.firstElementChild as HTMLElement;
      expect(header.style.flexShrink).toBe("0");
    });
  });

  // ---------------------------------------------------------------------------
  // 3. Map view — reset focus button
  // ---------------------------------------------------------------------------

  describe("map view reset focus button", () => {
    it("shows reset focus button when hasFocus=true", () => {
      renderMobileHeader({ activeView: "map", hasFocus: true });
      const button = screen.getByTitle("回到全景");
      expect(button).toBeInTheDocument();
    });

    it("does not show reset focus button when hasFocus=false", () => {
      renderMobileHeader({ activeView: "map", hasFocus: false });
      expect(screen.queryByTitle("回到全景")).not.toBeInTheDocument();
    });

    it("does not show reset focus button when hasFocus is undefined", () => {
      renderMobileHeader({ activeView: "map" });
      expect(screen.queryByTitle("回到全景")).not.toBeInTheDocument();
    });

    it("clicking reset focus button calls onResetFocus", () => {
      const onResetFocus = vi.fn();
      renderMobileHeader({ activeView: "map", hasFocus: true, onResetFocus });

      fireEvent.click(screen.getByTitle("回到全景"));
      expect(onResetFocus).toHaveBeenCalledOnce();
    });
  });

  // ---------------------------------------------------------------------------
  // 4. Chat view — session picker and new session
  // ---------------------------------------------------------------------------

  describe("chat view interactions", () => {
    it("clicking session title button fires onSessionPickerOpen", () => {
      const onSessionPickerOpen = vi.fn();
      renderMobileHeader({ activeView: "chat", onSessionPickerOpen });

      fireEvent.click(screen.getByTitle("切换会话"));
      expect(onSessionPickerOpen).toHaveBeenCalledOnce();
    });

    it("clicking new session button fires onNewSession", () => {
      const onNewSession = vi.fn();
      renderMobileHeader({ activeView: "chat", onNewSession });

      fireEvent.click(screen.getByTitle("新建会话"));
      expect(onNewSession).toHaveBeenCalledOnce();
    });
  });

  // ---------------------------------------------------------------------------
  // 5. Pages view — back button
  // ---------------------------------------------------------------------------

  describe("pages view back button", () => {
    it("does not show back button when no pageTitle is provided", () => {
      renderMobileHeader({ activeView: "pages" });
      expect(screen.queryByTitle("返回页面列表")).not.toBeInTheDocument();
    });

    it("shows back button when pageTitle is provided", () => {
      renderMobileHeader({ activeView: "pages", pageTitle: "Some Page" });
      expect(screen.getByTitle("返回页面列表")).toBeInTheDocument();
    });

    it("clicking back button in pages view fires onPageBack", () => {
      const onPageBack = vi.fn();
      renderMobileHeader({ activeView: "pages", pageTitle: "Some Page", onPageBack });

      fireEvent.click(screen.getByTitle("返回页面列表"));
      expect(onPageBack).toHaveBeenCalledOnce();
    });
  });

  // ---------------------------------------------------------------------------
  // 6. Settings / history / import views — back button
  // ---------------------------------------------------------------------------

  describe("settings/history/import back button", () => {
    const backViews: MobileView[] = ["settings", "history", "import"];

    backViews.forEach((view) => {
      it(`shows back button in ${view} view`, () => {
        renderMobileHeader({ activeView: view });
        expect(screen.getByTitle("返回")).toBeInTheDocument();
      });

      it(`clicking back button in ${view} view fires onBack`, () => {
        const onBack = vi.fn();
        renderMobileHeader({ activeView: view, onBack });

        fireEvent.click(screen.getByTitle("返回"));
        expect(onBack).toHaveBeenCalledOnce();
      });
    });
  });
});
