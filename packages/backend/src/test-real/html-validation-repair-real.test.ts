import { describe, it } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import fse from "fs-extra";
import { getUserDir, runRealCaseAndSaveOnPass, type RealMode } from "./_helpers.js";
import { validateHtmlWithPlaywright } from "../agents/validate-html.js";
import type { SSEEvent } from "../agents/agent-flow.js";

describe("HTML 结构校验真实聊天回归", () => {
  it("真实主模型编辑→缺属性→真实修复→Chromium→done", { timeout: 600_000 }, async () => {
    const events: SSEEvent[] = [];
    let injected = 0;
    await runRealCaseAndSaveOnPass("html-validation-repair", {
      realMode: (process.env.TEST_REAL_MODE ?? "mixed-cache-test") as RealMode,
      introGenerationMode: "single-file", reviewAnimationMode: "always", visualReviewMode: "auto",
      onEvent: event => { events.push(event); },
      onToolExecuted: async (info, ctx) => {
        if (info.toolName !== "edit_html" || !info.success) return;
        const file = path.join(ctx.dataDir, ctx.userId, "nodes/physics-metric-check/physics-metric-check.html");
        const html = await fse.readFile(file, "utf8");
        // Deterministic fault injection after the main edit, only in isolated test data.
        await fse.writeFile(file, html.replace(/\sdata-viz-(?:intent|kind)="[^"]*"/g, ""));
        injected++;
      },
    }, async result => {
      const file = path.join(getUserDir(result), "nodes/physics-metric-check/physics-metric-check.html");
      const html = await fse.readFile(file, "utf8");
      assert.ok(injected > 0, "主模型必须实际编辑，夹具才注入缺陷");
      assert.match(html, /<h1[^>]*>[^<]*终稿/);
      assert.match(html, /data-viz-intent="[^"\s][^"]+/);
      assert.ok(html.includes('id="keep-coordinate"') && html.includes('id="keep-length"'));
      assert.ok(html.includes('id="keep-conclusion"'));
      assert.equal(await fse.pathExists(path.join(path.dirname(file), "_validation.json")), false);
      const fixed = events.findIndex(e => e.type === "html_validation_warning" && e.source === "html" && e.status === "fixed");
      assert.ok(fixed >= 0 && fixed < events.findIndex(e => e.type === "done"), "正式后置修复必须在 done 前完成");
      const check = await validateHtmlWithPlaywright(file, { requireVizIntent: true });
      assert.equal(check.passed, true, JSON.stringify(check));
    });
  });
});
