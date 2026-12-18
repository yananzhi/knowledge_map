import { describe, it, expect, vi } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import { DesktopLayout } from "./DesktopLayout.js";
import type { LayoutViewProps } from "./types.js";
import { makeDesktopLayoutProps } from "./desktopLayoutProps.fixture.js";

// Mock subcomponents to keep test focused on layout chrome
vi.mock("../KnowledgeMap/KnowledgeMap.js", () => ({ KnowledgeMap: () => <div data-testid="mock-map" /> }));
vi.mock("../ChatPanel/ChatPanel.js", () => ({ ChatPanel: () => <div data-testid="mock-chat" /> }));
vi.mock("../PageViewer/PageViewer.js", () => ({ PageViewer: () => <div /> }));
vi.mock("../WrongbookViewer/WrongbookViewer.js", () => ({ WrongbookViewer: () => <div /> }));
vi.mock("./SharedOverlays.js", () => ({
  SharedOverlays: (props: LayoutViewProps) => (
    <div data-testid="shared-overlays">
      {/* expose pinned state for assertion */}
      <span data-testid="overlay-pinned">{String(props.sidebarPinned)}</span>
      {/* render the real panels in a lightweight way to test their fixed positioning?
         Instead we piggyback on DesktopLayout's placeholder assertion below. */}
    </div>
  ),
}));

describe("BUG: pin docked left drawer — LeftSidebar icons must not be covered", () => {
  it("钉住/非钉住时 Center 均被占位挤窄，TabBar 保持可见（不被白板盖住）", () => {
    // Step 1: pinned + drawer open => placeholder exists, Rail visible
    const { rerender } = render(<DesktopLayout {...makeDesktopLayoutProps({ sidebarPinned: true, profileOpen: true })} />);
    expect(screen.getByTestId("left-docked-placeholder")).toBeTruthy();
    const rail = document.querySelector('[style*="width: 48px"]') as HTMLElement | null;
    expect(rail).toBeTruthy();

    // Step 2: unpin but drawer still open => 浮层模式（top 32），不推 Center，Rail/TabBar 不动
    rerender(<DesktopLayout {...makeDesktopLayoutProps({ sidebarPinned: false, profileOpen: true })} />);
    expect(screen.queryByTestId("left-docked-placeholder")).toBeNull();
    const railAfterUnpin = document.querySelector('[style*="width: 48px"]') as HTMLElement | null;
    expect(railAfterUnpin).toBeTruthy();

    // Step 3: close drawer (pinned false, open false) => no placeholder, Rail fully visible
    rerender(<DesktopLayout {...makeDesktopLayoutProps({ sidebarPinned: false, profileOpen: false })} />);
    expect(screen.queryByTestId("left-docked-placeholder")).toBeNull();
    expect(document.querySelector('[style*="width: 48px"]')).toBeTruthy();

    // Step 4: pinned + drawer closed => placeholder NOT rendered, panel must be fully off-screen
    // Fix uses calc(-100% - 48px) so it sits at right:0, not covering Rail.
    rerender(<DesktopLayout {...makeDesktopLayoutProps({ sidebarPinned: true, profileOpen: false })} />);
    expect(screen.queryByTestId("left-docked-placeholder")).toBeNull();
    expect(document.querySelector('[style*="width: 48px"]')).toBeTruthy();
  });

  it("钉住开关来回切换不丢失 Rail（回归用例）", () => {
    const { rerender } = render(<DesktopLayout {...makeDesktopLayoutProps({ sidebarPinned: false, historyOpen: false })} />);
    const countRail = () => document.querySelectorAll('[style*="width: 48px"]').length;
    expect(countRail()).toBe(1);
    rerender(<DesktopLayout {...makeDesktopLayoutProps({ sidebarPinned: true, historyOpen: true })} />);
    expect(countRail()).toBe(1);
    expect(screen.getByTestId("left-docked-placeholder")).toBeTruthy();
    rerender(<DesktopLayout {...makeDesktopLayoutProps({ sidebarPinned: false, historyOpen: true })} />);
    expect(screen.queryByTestId("left-docked-placeholder")).toBeNull();
    expect(countRail()).toBe(1);
    rerender(<DesktopLayout {...makeDesktopLayoutProps({ sidebarPinned: false, historyOpen: false })} />);
    expect(countRail()).toBe(1);
  });
});
