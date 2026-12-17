import { describe, it, expect } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import { LinkBanner } from "./LinkBanner.js";

describe("LinkBanner", () => {
  const info = { linkId: "l1", linkLabel: "前置：密度", targetId: "density", targetLabel: "密度" };

  it("显示引用横幅文案", () => {
    render(<LinkBanner linkInfo={info} onJump={() => {}} />);
    expect(screen.getByTestId("link-banner").textContent).toContain("前置：密度");
    expect(screen.getByTestId("link-banner").textContent).toContain("密度");
  });

  it("点击跳转原文回调 targetId", () => {
    let jumped: string | null = null;
    render(<LinkBanner linkInfo={info} onJump={(id) => { jumped = id; }} />);
    fireEvent.click(screen.getByTestId("link-banner-jump"));
    expect(jumped).toBe("density");
  });
});
