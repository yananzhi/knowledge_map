/**
 * browser-pending-state.test.ts — 探测未完成态必须是**有类型、可判别**的状态。
 *
 * 背景（2026-10-05 审查）：`routes/debug-routes.ts` 的 `/api/debug/process` 在
 * 尚未探测完时返回一个**手写的字面量**占位：
 *   `browser: cached ?? { available: false, reason: "probing", hint: "..." }`
 * 但 `BrowserUnavailableReason` 只描述失败层（playwright-missing /
 * browser-runtime-missing / browser-launch-failed）
 * （`browser-availability.ts:24` → "playwright-missing" | "browser-launch-failed"）。
 * 于是该端点向外发出一个**落在声明 union 之外**的 `reason`，而且 `available: false`
 * 让"还没探测完"与"两层失败"在下游无法区分——违反"判别联合必须可靠"的约定，
 * 也让只在 `available` 上窄化的消费者把瞬时态当成能力缺失。
 *
 * 正确形态：未完成态是独立成员（带显式判别位 `probing: true`，且**没有** reason），
 * 失败态则必须来自 BROWSER_HINTS 那张表（旧的两层失败语义不变）。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { BROWSER_HINTS, BROWSER_PROBE_PENDING, classifyBrowserProbe } from "./browser-availability.js";

describe("browser-availability 探测未完成态", () => {
  it("BUG: process 端点的 browser 占位态必须有显式判别位，且不伪造 union 之外的 reason", () => {
    assert.equal(BROWSER_PROBE_PENDING.available, false);
    assert.equal(
      BROWSER_PROBE_PENDING.probing,
      true,
      "未探测完成必须可判别（probing:true），否则与两层失败混同",
    );
    assert.equal(
      "reason" in BROWSER_PROBE_PENDING,
      false,
      "未完成不是失败，不得带 reason —— 'probing' 不在 BrowserUnavailableReason 里",
    );
    assert.ok(BROWSER_PROBE_PENDING.hint.length > 0, "仍必须给出面向用户的说明");
  });

  it("失败态 reason 与 BROWSER_HINTS 一一对应（两层失败语义不变）", () => {
    const noPlaywright = classifyBrowserProbe({ importOk: false, launchOk: false, detail: "x" });
    assert.equal(noPlaywright.available, false);
    assert.ok(
      noPlaywright.available === false && Object.keys(BROWSER_HINTS).includes(noPlaywright.reason),
      "playwright 缺失必须归为 playwright-missing",
    );

    const noBrowser = classifyBrowserProbe({ importOk: true, launchOk: false, detail: "y" });
    assert.ok(
      noBrowser.available === false && Object.keys(BROWSER_HINTS).includes(noBrowser.reason),
      "浏览器起不来必须归为 browser-launch-failed",
    );
  });
});
