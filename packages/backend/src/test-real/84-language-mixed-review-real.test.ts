import { describe, it } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import fse from "fs-extra";
import { runRealCaseAndSaveOnPass, getUserDir, SkipCaseError, assertHasHtmlFile } from "./_helpers.js";
import type { RealMode } from "./_helpers.js";
import { findEvent } from "../agents/sse-helpers.js";

/**
 * 84R: 中英文混用治理端到端（语言守则 + guard 两级检查 + review 语言清单）。
 *
 * Seed 页含 blatant 混用 span（"现实里 where 用到？"），用户要求检查并修复。
 * 断言：最终 HTML 不再含该 span，且页面关键内容（温度计主题、LaTeX 公式）保留。
 */
describe("84R: mixed-language review and fix (real LLM)", () => {
  it("agent detects and fixes the mixed-language span", async (t) => {
    const realMode = (process.env.TEST_REAL_MODE ?? "mixed-cache-test") as RealMode;
    try {
      await runRealCaseAndSaveOnPass("84-language-mixed-review", { realMode }, async (result) => {

      const userDir = getUserDir(result);
      const events = result.steps[0].sseEvents;

      const htmlFile = await assertHasHtmlFile(userDir, "science-temperature-intro");
      const htmlContent = await fse.readFile(
        path.join(userDir, "nodes", "science-temperature-intro", htmlFile),
        "utf-8",
      );
      // 坏 span 必须消失（允许 LLM 改写整句，但 where 不得残留）
      assert.ok(
        !htmlContent.includes("where 用到") && !htmlContent.includes("where用到"),
        `混用 span 应被修复，HTML 仍含 where：${htmlContent.slice(0, 300)}`,
      );
      // 页面主题内容保留（非破坏性改写）
      assert.ok(
        htmlContent.includes("温度"),
        "修复后页面应保留温度主题内容",
      );

      const doneEvent = findEvent(events, "done");
      assert.ok(doneEvent, "Should have done event");
      });
    } catch (e) {
      if (e instanceof SkipCaseError) { t.skip(e.message); return; }
      throw e;
    }
  });
});
