import { describe, it, expect } from "vitest";
import { computeMenuPlacement, getRangeAnchorRect, type MenuAnchor } from "./selection-menu-position.js";

const viewport = { width: 1000, height: 800 };
const panel = { width: 388, height: 320 };
const rectAnchor: MenuAnchor = {
  x: 200,
  y: 230,
  rect: { left: 180, top: 200, right: 320, bottom: 230, width: 140, height: 30 },
};

describe("computeMenuPlacement", () => {
  it("places the panel below the selection rect with a 10px gap", () => {
    expect(computeMenuPlacement(rectAnchor, panel, viewport)).toEqual({ left: 180, top: 240, placedAbove: false });
  });

  it("flips above the selection when there is not enough room below", () => {
    const lowAnchor: MenuAnchor = {
      x: 200,
      y: 720,
      rect: { left: 180, top: 700, right: 320, bottom: 720, width: 140, height: 20 },
    };
    expect(computeMenuPlacement(lowAnchor, panel, viewport)).toEqual({ left: 180, top: 370, placedAbove: true });
  });

  it("clamps horizontally so the panel stays inside the viewport", () => {
    const rightAnchor: MenuAnchor = {
      x: 950,
      y: 100,
      rect: { left: 900, top: 80, right: 980, bottom: 100, width: 80, height: 20 },
    };
    expect(computeMenuPlacement(rightAnchor, panel, viewport).left).toBe(600);
    const leftAnchor: MenuAnchor = {
      x: 4,
      y: 100,
      rect: { left: -40, top: 80, right: 30, bottom: 100, width: 70, height: 20 },
    };
    expect(computeMenuPlacement(leftAnchor, panel, viewport).left).toBe(12);
  });

  it("falls back to the click point when no selection rect is available", () => {
    const pointAnchor: MenuAnchor = { x: 420, y: 260 };
    expect(computeMenuPlacement(pointAnchor, panel, viewport)).toEqual({ left: 420, top: 270, placedAbove: false });
  });

  it("clamps vertically when neither below nor above fits", () => {
    const tallPanel = { width: 388, height: 760 };
    const middleAnchor: MenuAnchor = {
      x: 100,
      y: 400,
      rect: { left: 100, top: 380, right: 200, bottom: 400, width: 100, height: 20 },
    };
    const placement = computeMenuPlacement(middleAnchor, tallPanel, viewport);
    expect(placement.top).toBe(28);
    expect(placement.placedAbove).toBe(false);
  });
});

describe("getRangeAnchorRect", () => {
  it("returns undefined when the range has no getBoundingClientRect (jsdom)", () => {
    expect(getRangeAnchorRect(document.createRange())).toBeUndefined();
  });

  it("normalizes a finite positive range rect", () => {
    const range = {
      getBoundingClientRect: () => ({ left: 10, top: 20, right: 110, bottom: 44, width: 100, height: 24 }),
    } as unknown as Range;
    expect(getRangeAnchorRect(range)).toEqual({
      left: 10,
      top: 20,
      right: 110,
      bottom: 44,
      width: 100,
      height: 24,
    });
  });

  it("rejects zero-size and non-finite rects", () => {
    const zero = {
      getBoundingClientRect: () => ({ left: 10, top: 20, right: 10, bottom: 20, width: 0, height: 0 }),
    } as unknown as Range;
    const nonFinite = {
      getBoundingClientRect: () => ({ left: Number.NaN, top: 20, right: 110, bottom: 44, width: 100, height: 24 }),
    } as unknown as Range;
    expect(getRangeAnchorRect(zero)).toBeUndefined();
    expect(getRangeAnchorRect(nonFinite)).toBeUndefined();
  });
});
