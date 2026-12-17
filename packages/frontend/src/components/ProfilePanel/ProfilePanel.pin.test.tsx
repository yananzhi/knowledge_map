import { describe, it, expect } from "vitest";
import { render } from "@testing-library/react";
import { ProfilePanel } from "./ProfilePanel.js";

describe("BUG: ProfilePanel pinned closed must not cover LeftSidebar Rail", () => {
  it("pinned + closed 时 transform 包含 calc(-100% - 48px)，避免白板盖住 48px Rail", () => {
    const { container } = render(<ProfilePanel open={false} onClose={() => {}} pinned={true} />);
    // Find the fixed panel div (width 380, position fixed)
    const panel = container.querySelector('div[style*="position: fixed"]') as HTMLElement | null;
    expect(panel).toBeTruthy();
    const style = panel!.getAttribute("style") ?? "";
    // Before fix: transform was translateX(-100%) at left:48, which leaves 0-48 covered.
    // After fix: must be calc(-100% - 48px)
    expect(style).toContain("calc(-100% - 48px)");
    expect(style).toContain("left: 48px");
  });

  it("unpinned + closed 时也用 calc(-100% - 48px) at left:48（Dock 始终在 Rail 右侧，TabBar 跟钉住一样可见）", () => {
    const { container } = render(<ProfilePanel open={false} onClose={() => {}} pinned={false} />);
    const panel = container.querySelector('div[style*="position: fixed"]') as HTMLElement | null;
    expect(panel).toBeTruthy();
    const style = panel!.getAttribute("style") ?? "";
    expect(style).toContain("calc(-100% - 48px)");
    expect(style).toContain("left: 48px");
  });

  it("pinned + open 时 left 48 且 translateX(0)（Docked 可见，不盖 Center）", () => {
    const { container } = render(<ProfilePanel open={true} onClose={() => {}} pinned={true} />);
    const panel = container.querySelector('div[style*="width: 380"]') as HTMLElement | null;
    expect(panel).toBeTruthy();
    const style = panel!.getAttribute("style") ?? "";
    expect(style).toContain("left: 48px");
    expect(style).toContain("translateX(0)");
  });

  it("unpinned + open 时 left 48 且 TabBar 不被盖（跟钉住一致）", () => {
    const { container } = render(<ProfilePanel open={true} onClose={() => {}} pinned={false} />);
    // open 时有 backdrop + panel 两个 fixed，选带 width 的那个
    const panel = container.querySelector('div[style*="width: 380"]') as HTMLElement | null;
    expect(panel).toBeTruthy();
    const style = panel!.getAttribute("style") ?? "";
    expect(style).toContain("left: 48px");
    expect(style).toContain("translateX(0)");
  });
});
