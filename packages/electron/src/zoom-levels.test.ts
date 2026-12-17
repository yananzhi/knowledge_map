import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { ZOOM_LEVELS, stepZoomFactor } from "./zoom-levels.js";

/**
 * 主进程键盘缩放的档位表与步进（与 preload.js 内联同款逻辑保持一致，
 * 改档位表时两处同步——这里的全表往返扫描锁定本文件的表）。
 */

describe("stepZoomFactor", () => {
  it("100% 放大 → 110%，缩小 → 90%", () => {
    assert.equal(stepZoomFactor(1, 1), 1.1);
    assert.equal(stepZoomFactor(1, -1), 0.9);
  });

  it("上下限钳制 25% / 500%", () => {
    assert.equal(stepZoomFactor(5, 1), 5);
    assert.equal(stepZoomFactor(0.25, -1), 0.25);
  });

  it("档位外起点就近归位：107% 放大到 110%、缩小到 100%", () => {
    assert.equal(stepZoomFactor(1.07, 1), 1.1);
    assert.equal(stepZoomFactor(1.07, -1), 1);
  });

  it("全表往返：从 25% 连放 16 档到 500%，再连缩 16 档回 25%", () => {
    const levels = [...ZOOM_LEVELS];
    let factor = levels[0] / 100;
    for (let i = 1; i < levels.length; i++) {
      factor = stepZoomFactor(factor, 1);
      assert.equal(factor, levels[i] / 100);
    }
    for (let i = levels.length - 2; i >= 0; i--) {
      factor = stepZoomFactor(factor, -1);
      assert.equal(factor, levels[i] / 100);
    }
  });
});
