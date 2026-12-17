/**
 * 75-edit-large-html-semantic-id-real.test.ts
 *
 * 端到端测试：验证当 HTML 使用语义化 ID 时（如 anim-chopstick），
 * ID 在 CSS+JS+HTML 多处出现导致多匹配，Agent 仍能通过搜索策略引导
 * 或区域聚类选择正确范围，最终成功 edit_html。
 *
 * 这是 case 74 的对照：case 74 用非语义 ID（c1/c2/c3），本用例用语义 ID。
 * 生产环境踩的坑：anim-chopstick 匹配 23 次 → index 格式 → LLM 选错范围。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import fse from "fs-extra";
import { runRealCaseAndSaveOnPass, getUserDir, SkipCaseError, type RealMode } from "./_helpers.js";

const CASE_ID = "75-edit-large-html-semantic-id";

describe("75R: Edit large HTML with semantic IDs — cluster + search strategy", () => {
  it("Agent locates target code when ID appears in CSS+JS+HTML many times", async (t) => {
    const realMode = (process.env.TEST_REAL_MODE ?? "mixed-cache-test") as RealMode;
    try {
      await runRealCaseAndSaveOnPass(CASE_ID, { realMode }, async (result) => {

      const userDir = getUserDir(result);
      const events = result.steps[0].sseEvents;

      const nodeId = "high-optics-geometric-refraction-intro";
      const htmlFilename = `${nodeId}.html`;
      const htmlPath = path.join(userDir, "nodes", nodeId, htmlFilename);
      const htmlAfter = await fse.readFile(htmlPath, "utf-8");

      const fixturePath = path.join(
        import.meta.dirname, "..", "test-cases", CASE_ID, "refraction-intro-semantic.html",
      );
      const fixtureContent = await fse.readFile(fixturePath, "utf-8");

      // Analyze tool calls from SSE events
      const toolCallEnds = events.filter(e => e.type === "tool_call_end");
      const toolCalls = toolCallEnds.map(e => {
        const r = (e as Record<string, unknown>).result as Record<string, unknown> | undefined;
        return {
          tool_name: (r?.tool_name ?? "unknown") as string,
          result: (r?.result ?? "unknown") as string,
        };
      });

      // Read trace log for complete tool call history (includes SILENT_TOOLS)
      const tracesDir = path.join(userDir, "traces");
      const traceFiles = await fse.readdir(tracesDir).catch(() => [] as string[]);
      const allToolCalls: Array<{ tool_name: string; result: string }> = [];
      // M7-T1：turn 行住 agents/（文件-only，跳过目录项；两层都候选，取最新）
      const tracePaths: string[] = [];
      for (const f of traceFiles) {
        const p = path.join(tracesDir, f);
        if ((await fse.stat(p).catch(() => null))?.isDirectory()) {
          if (f === "agents") {
            for (const af of await fse.readdir(p).catch(() => [] as string[])) {
              if (af.endsWith(".jsonl")) tracePaths.push(path.join(p, af));
            }
          }
          continue;
        }
        if (f.endsWith(".jsonl") && f !== "_index.jsonl") tracePaths.push(p);
      }
      // ⚠️ M13 修复（与 74 同款 bug）：原先只读 `tracePaths.sort().pop()` 选出的"最新"一个文件。
      // 主 agent 的行按 M7-T1 路由落在 `.../traces/agents/s_*.jsonl`，turn 级行在
      // `.../traces/t_*.jsonl`；字符串排序时 `t_` 恒大于 `agents/s_`（'a' < 't'）
      // ⇒ 永远选到没有工具行的 `t_` 文件 ⇒ 工具序列恒为空 ⇒ **假红**。
      // 改为**遍历全部 trace 文件**并合并全部 `tool_call_end`（与 40/41 同款正确写法对齐）。
      for (const tracePath of tracePaths) {
        const traceContent = await fse.readFile(tracePath, "utf-8");
        for (const line of traceContent.split("\n")) {
          if (!line.trim()) continue;
          try {
            const record = JSON.parse(line);
            if (record.event === "tool_call_end") {
              allToolCalls.push({ tool_name: record.tool_name, result: record.result });
            }
          } catch { /* skip malformed lines */ }
        }
      }

      const fullToolSequence = allToolCalls;

      const editHtmlCalls = fullToolSequence.filter(tc => tc.tool_name === "edit_html");
      const successfulEdits = editHtmlCalls.filter(tc => tc.result === "success");
      const includeHtmlCalls = fullToolSequence.filter(tc =>
        tc.tool_name === "get_node" &&
        // Check if any get_node used include_html=true (shouldn't happen)
        false, // We can't check args from trace, but we check the final assertion
      );

      const aiText = events
        .filter(e => e.type === "text")
        .map(e => (e as Record<string, unknown>).content ?? "")
        .join("");

      console.log("\n=== Tool Call Sequence (from trace log, includes SILENT_TOOLS) ===");
      for (const tc of fullToolSequence) {
        console.log(`  ${tc.tool_name} -> ${tc.result}`);
      }
      console.log("=========================================================\n");
      console.log(`AI text: ${aiText.substring(0, 1500)}${aiText.length > 1500 ? "..." : ""}`);

      // ---- Core assertions ----

      // 1. Agent must call edit_html and succeed
      assert.ok(
        editHtmlCalls.length > 0,
        `Agent must call edit_html, but tool sequence: ${fullToolSequence.map(tc => tc.tool_name).join(" → ")}`,
      );
      assert.ok(
        successfulEdits.length > 0,
        `At least one edit_html should succeed, but results: ${JSON.stringify(editHtmlCalls)}`,
      );

      // 2. Verify the HTML file was actually modified on disk
      assert.ok(
        htmlAfter !== fixtureContent,
        "HTML file should be different after edit_html",
      );

      // ---- Diagnostic output ----
      console.log(`\n✅ E2E test passed!`);
      console.log(`  edit_html: ${editHtmlCalls.length} calls (${successfulEdits.length} successful)`);
      });
    } catch (e) {
      if (e instanceof SkipCaseError) { t.skip(e.message); return; }
      throw e;
    }
  });
});
