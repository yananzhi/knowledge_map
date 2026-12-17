/**
 * 73-edit-large-html-real.test.ts
 *
 * 端到端测试：用户要求修复大 HTML 页面中的筷子动画
 * 验证 Agent 能通过 search_html/explore_html 定位代码并调用 edit_html 修改
 *
 * 使用生产环境的真实 46KB refraction HTML fixture
 * 通过 case.json 的 html_content_file 字段引用外部 fixture 文件
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import fse from "fs-extra";
import { runRealCaseAndSaveOnPass, getUserDir, SkipCaseError, type RealMode } from "./_helpers.js";

const CASE_ID = "73-edit-large-html";

describe("73R: Edit large HTML file — fix chopstick animation (real LLM e2e)", () => {
  it("locates and edits animation code in 46KB HTML via search/explore tools", async (t) => {
    const realMode = (process.env.TEST_REAL_MODE ?? "mixed-cache-test") as RealMode;
    try {
      await runRealCaseAndSaveOnPass(CASE_ID, { realMode }, async (result) => {

      const userDir = getUserDir(result);
      const events = result.steps[0].sseEvents;

      // Find the intro page HTML
      const nodeId = "high-optics-geometric-refraction-intro";
      const htmlFilename = `${nodeId}.html`;
      const htmlPath = path.join(userDir, "nodes", nodeId, htmlFilename);
      const htmlAfter = await fse.readFile(htmlPath, "utf-8");

      // Read the original fixture for comparison
      const fixturePath = path.join(
        import.meta.dirname, "..", "test-cases", CASE_ID, "refraction-intro-large.html",
      );
      const fixtureContent = await fse.readFile(fixturePath, "utf-8");

      // Analyze tool calls
      const toolCallEnds = events.filter(e => e.type === "tool_call_end");
      const toolCalls = toolCallEnds.map(e => {
        const r = (e as Record<string, unknown>).result as Record<string, unknown> | undefined;
        return {
          tool_name: (r?.tool_name ?? "unknown") as string,
          result: (r?.result ?? "unknown") as string,
          display: (r?.display ?? "") as string,
        };
      });

      const searchHtmlCalls = toolCalls.filter(tc => tc.tool_name === "search_html");
      const exploreHtmlCalls = toolCalls.filter(tc => tc.tool_name === "explore_html");
      const readHtmlRangeCalls = toolCalls.filter(tc => tc.tool_name === "read_html_range");
      const editHtmlCalls = toolCalls.filter(tc => tc.tool_name === "edit_html");
      const successfulEdits = editHtmlCalls.filter(tc => tc.result === "success");

      const aiText = events
        .filter(e => e.type === "text")
        .map(e => (e as Record<string, unknown>).content ?? "")
        .join("");

      console.log("\n=== Tool Call Sequence ===");
      for (const tc of toolCalls) {
        console.log(`  ${tc.tool_name} -> ${tc.result} | ${tc.display}`);
      }
      console.log("=========================\n");
      console.log(`AI text: ${aiText.substring(0, 1000)}${aiText.length > 1000 ? "..." : ""}`);

      // 1. Agent must call edit_html (the critical assertion — this was the production bug)
      // Note: Agent may use get_node(truncated HTML), search_html, or explore_html
      // to locate the code — all are valid paths.
      assert.ok(
        editHtmlCalls.length > 0,
        `Agent must call edit_html to fix the animation, but only called: ${toolCalls.map(tc => tc.tool_name).join(", ")}`,
      );

      // 2. At least one edit_html should succeed
      assert.ok(
        successfulEdits.length > 0,
        `At least one edit_html should succeed, but results: ${JSON.stringify(editHtmlCalls)}`,
      );

      // 3. Verify the HTML file was actually modified on disk
      assert.ok(
        htmlAfter !== fixtureContent,
        "HTML file should be different after edit_html",
      );

      console.log(`\n✅ E2E test passed!`);
      console.log(`  search_html: ${searchHtmlCalls.length} calls`);
      console.log(`  explore_html: ${exploreHtmlCalls.length} calls`);
      console.log(`  read_html_range: ${readHtmlRangeCalls.length} calls`);
      console.log(`  edit_html: ${editHtmlCalls.length} calls (${successfulEdits.length} successful)`);
      });
    } catch (e) {
      if (e instanceof SkipCaseError) { t.skip(e.message); return; }
      throw e;
    }
  });
});
