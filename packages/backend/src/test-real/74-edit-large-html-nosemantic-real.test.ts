/**
 * 74-edit-large-html-nosemantic-real.test.ts
 *
 * 端到端测试：验证当 HTML 使用非语义化 ID 时，Agent 必须走
 * search_html / explore_html 路径定位代码，而非依赖骨架快路径。
 *
 * Fixture 特点：
 * - 原始语义化 ID 已替换为 c1/c2/c3 等无意义名称
 * - get_node(include_structure=true) 骨架只显示 <div id="c1">，
 *   LLM 无法从骨架判断 c1 就是筷子动画
 * - 中文文本"筷子""折射"仍保留，search_html 可搜到
 * - 目标：修改 rotate(-12deg) 为更小的角度
 *
 * LLM 工具决策有偶发性（有时不调工具直接文本回复），单次运行可能
 * 不满足断言。用循环重试直到满足测试目的（search/explore + edit_html
 * 成功修改 HTML），runRealCase 每次会清理 data-test，重试互不影响。
 * 迁移 runRealCaseAndSaveOnPass：仅满足目的的 attempt 写盘（回调抛错不保存），
 * 未满足时回调抛 AssertionError 触发重试，重试语义与原来一致。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import fse from "fs-extra";
import { runRealCaseAndSaveOnPass, getUserDir, SkipCaseError, type RealMode } from "./_helpers.js";

const CASE_ID = "74-edit-large-html-nosemantic";
const MAX_ATTEMPTS = 3;

describe("74R: Edit large HTML with non-semantic IDs - search/explore path", () => {
  it("Agent uses search_html or explore_html when skeleton IDs are non-semantic", async (t) => {
    const realMode = (process.env.TEST_REAL_MODE ?? "mixed-cache-test") as RealMode;

    let lastDiag = "";
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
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
            import.meta.dirname, "..", "test-cases", CASE_ID, "refraction-intro-nosemantic.html",
          );
          const fixtureContent = await fse.readFile(fixturePath, "utf-8");

          // Analyze tool calls from SSE events (note: SILENT_TOOLS like search_html/read_html_range
          // are NOT emitted as SSE events, so we also check trace log for complete picture)
          const toolCallEnds = events.filter(e => e.type === "tool_call_end");
          const toolCalls = toolCallEnds.map(e => {
            const r = (e as Record<string, unknown>).result as Record<string, unknown> | undefined;
            return {
              tool_name: (r?.tool_name ?? "unknown") as string,
              result: (r?.result ?? "unknown") as string,
              display: (r?.display ?? "") as string,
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
          // ⚠️ M13 修复：原先只读 `tracePaths.sort().pop()` 选出的"最新"一个文件。
          // 但主 agent 的行按 M7-T1 路由落在 `.../traces/agents/s_*.jsonl`，而 turn 级行在
          // `.../traces/t_*.jsonl`；两者做字符串排序时 **`t_` 恒大于 `agents/s_`**（'a' < 't'），
          // 于是永远选到只有 `chat_guidance_generated` 的 `t_` 文件 ⇒ 工具序列恒为空 ⇒ **假红**。
          // （真机 trace 实测工具调用齐全：activate_skill → search_html×3 → read_html_range → edit_html，
          //   且 HTML 确实被修改，见 plan/tmp/2026-09-18-m13-implement.log.md 的 T10 章节。）
          // 改为**遍历全部 trace 文件**并合并全部 `tool_call_end`——与 40/41 的同款正确写法对齐。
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

          const sseVisibleTools = toolCalls;
          const fullToolSequence = allToolCalls;

          const getNodeCalls = fullToolSequence.filter(tc => tc.tool_name === "get_node");
          const searchHtmlCalls = fullToolSequence.filter(tc => tc.tool_name === "search_html");
          const exploreHtmlCalls = fullToolSequence.filter(tc => tc.tool_name === "explore_html");
          const readHtmlRangeCalls = fullToolSequence.filter(tc => tc.tool_name === "read_html_range");
          const editHtmlCalls = fullToolSequence.filter(tc => tc.tool_name === "edit_html");
          const successfulEdits = editHtmlCalls.filter(tc => tc.result === "success");

          const aiText = events
            .filter(e => e.type === "text")
            .map(e => (e as Record<string, unknown>).content ?? "")
            .join("");

          console.log("\n=== Tool Call Sequence (from trace log, includes SILENT_TOOLS) ===");
          for (const tc of fullToolSequence) {
            console.log(`  ${tc.tool_name} -> ${tc.result}`);
          }
          console.log("(SSE-visible only):", sseVisibleTools.map(tc => `${tc.tool_name}(${tc.result})`).join(", "));
          console.log("=========================================================\n");
          console.log(`AI text: ${aiText.substring(0, 1500)}${aiText.length > 1500 ? "..." : ""}`);

          // ---- Check test purpose: search/explore + edit_html + HTML modified ----
          const usedSearchOrExplore = searchHtmlCalls.length > 0 || exploreHtmlCalls.length > 0;
          const htmlModified = htmlAfter !== fixtureContent;
          const satisfied =
            editHtmlCalls.length > 0 &&
            successfulEdits.length > 0 &&
            usedSearchOrExplore &&
            htmlModified;

          lastDiag =
            `edit_html=${editHtmlCalls.length}(${successfulEdits.length} successful), ` +
            `search_html=${searchHtmlCalls.length}, explore_html=${exploreHtmlCalls.length}, ` +
            `read_html_range=${readHtmlRangeCalls.length}, get_node=${getNodeCalls.length}, ` +
            `htmlModified=${htmlModified}`;
          console.log(`\n--- attempt ${attempt}/${MAX_ATTEMPTS}: ${lastDiag} ---`);
          assert.ok(
            satisfied,
            `attempt ${attempt}/${MAX_ATTEMPTS} 未满足测试目的（需要 search_html/explore_html + edit_html 成功 + HTML 修改）。${lastDiag}`,
          );
          console.log(`\n✅ E2E test passed on attempt ${attempt}/${MAX_ATTEMPTS}!`);
          console.log(`  get_node: ${getNodeCalls.length} calls`);
          console.log(`  search_html: ${searchHtmlCalls.length} calls`);
          console.log(`  explore_html: ${exploreHtmlCalls.length} calls`);
          console.log(`  read_html_range: ${readHtmlRangeCalls.length} calls`);
          console.log(`  edit_html: ${editHtmlCalls.length} calls (${successfulEdits.length} successful)`);
          console.log(`  Used search/explore path: YES`);
        });
        return; // 回调通过即已写盘，直接 pass
      } catch (e) {
        if (e instanceof SkipCaseError) { t.skip(e.message); return; }
        const isLast = attempt === MAX_ATTEMPTS;
        if (!isLast && e instanceof assert.AssertionError) {
          console.log(`attempt ${attempt}/${MAX_ATTEMPTS} 未满足（${lastDiag}），重试...\n`);
          continue;
        }
        throw e;
      }
    }
  });
});
