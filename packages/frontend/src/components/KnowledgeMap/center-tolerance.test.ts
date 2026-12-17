import { describe, it, expect } from "vitest";
import {
  projectToScreen,
  isWithinCenterTolerance,
} from "./center-tolerance.js";

const VIEWPORT = { width: 800, height: 600 };
const RATIO = 0.15; // 容差：120px（宽） / 90px（高）

describe("projectToScreen", () => {
  it("identity 变换下屏幕坐标等于布局坐标", () => {
    expect(projectToScreen({ x: 400, y: 300 }, { x: 0, y: 0, k: 1 })).toEqual({ x: 400, y: 300 });
  });

  it("缩放 + 平移按 d3 语义投影（x + k*px）", () => {
    expect(projectToScreen({ x: 200, y: 150 }, { x: 0, y: 0, k: 2 })).toEqual({ x: 400, y: 300 });
    expect(projectToScreen({ x: 10, y: 20 }, { x: 100, y: 50, k: 1.5 })).toEqual({ x: 115, y: 80 });
  });
});

describe("isWithinCenterTolerance", () => {
  it("节点正落在视口中心 → true", () => {
    expect(isWithinCenterTolerance({ x: 400, y: 300 }, { x: 0, y: 0, k: 1 }, VIEWPORT, RATIO)).toBe(true);
  });

  it("放大 2 倍但仍在中心 → true（居中与否与缩放级别无关）", () => {
    expect(isWithinCenterTolerance({ x: 200, y: 150 }, { x: 0, y: 0, k: 2 }, VIEWPORT, RATIO)).toBe(true);
  });

  it("节点在原点（远离中心）→ false", () => {
    expect(isWithinCenterTolerance({ x: 0, y: 0 }, { x: 0, y: 0, k: 1 }, VIEWPORT, RATIO)).toBe(false);
  });

  it("边界：恰好等于容差 → true；超出 1px → false", () => {
    // 中心 x=400，容差 120 ⇒ 520 命中、521 不命中
    expect(isWithinCenterTolerance({ x: 520, y: 300 }, { x: 0, y: 0, k: 1 }, VIEWPORT, RATIO)).toBe(true);
    expect(isWithinCenterTolerance({ x: 521, y: 300 }, { x: 0, y: 0, k: 1 }, VIEWPORT, RATIO)).toBe(false);
    // 中心 y=300，容差 90 ⇒ 390 命中、391 不命中
    expect(isWithinCenterTolerance({ x: 400, y: 390 }, { x: 0, y: 0, k: 1 }, VIEWPORT, RATIO)).toBe(true);
    expect(isWithinCenterTolerance({ x: 400, y: 391 }, { x: 0, y: 0, k: 1 }, VIEWPORT, RATIO)).toBe(false);
  });

  it("视口尺寸无效（0）→ false（视为不居中）", () => {
    expect(isWithinCenterTolerance({ x: 0, y: 0 }, { x: 0, y: 0, k: 1 }, { width: 0, height: 0 }, RATIO)).toBe(false);
    expect(isWithinCenterTolerance({ x: 0, y: 0 }, { x: 0, y: 0, k: 1 }, { width: 800, height: 0 }, RATIO)).toBe(false);
  });
});
