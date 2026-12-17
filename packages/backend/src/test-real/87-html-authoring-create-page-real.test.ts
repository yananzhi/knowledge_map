/**
 * 87-html-authoring-create-page-real.test.ts — M13 R1 主路径（建页）真机验收。
 *
 * 为什么必须真机（CLAUDE.md「Agent 改动的端到端验证」）：M13 把「创建/修改页面 HTML」的
 * 5 件工具（search_html / read_html_range / edit_html / explore_html / review_page）
 * 从 BASE 常驻挪进 `html-authoring` Skill 的懒加载槽位。mock 只能证明「激活后工具集里有」，
 * 证不了真 LLM 看见 manifest 描述后**会不会选它**。本用例锁的就是这条选路：
 * 「介绍一下光合作用」（不改地图结构、不批量、不系统学）⇒ 必须激活 html-authoring，
 * 并且执行轮真的落下一页 HTML。
 *
 * 断言口径（模糊，禁固定工具序列、禁 LLM 生成的文件名）：
 *   ① activate_skill(args.skill === "html-authoring") 出现过（读 args，非推测）；
 *   ② 被选中节点的子树内出现 ≥1 个 .html 且内容非空（节点自身被 update_node 写入，
 *      或新建 page 子节点，两条路都算——故用 assertHasHtmlInTree 而非固定文件名）；
 *   ③ 全局单 done（turn 形状未被 run 委托弄坏）。
 *
 * 录制/回放：runRealCase 默认 mixed-cache-test（有录制回放 / 无录制真机 + 录）；
 * TEST_REAL_MODE=only-cached 且无录制时框架抛 SkipCaseError ⇒ t.skip（0 token）。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import fse from "fs-extra";
import { runRealCaseAndSaveOnPass, getUserDir, SkipCaseError, assertHasHtmlInTree } from "./_helpers.js";
import type { RealMode } from "./_helpers.js";
import type { SSEEvent } from "../agents/agent-flow.js";
import type { CaseResult } from "../test-cases/_runner/run-case.js";

const CASE_ID = "87-html-authoring-create-page";
/** case.json initial_data 种下的知识节点（也是 selected_node_id）：页面必须落在它的子树里。 */
const SEEDED_NODE_ID = "science-photosynthesis";

/** activate_skill 的 args.skill 列表（读 tool_call_start 透传的 args，非猜测）。 */
function activatedSkills(events: readonly SSEEvent[]): string[] {
  const skills: string[] = [];
  for (const e of events) {
    if (e.type !== "tool_call_start" || e.tool_name !== "activate_skill") continue;
    const skill = (e.args as { skill?: unknown } | undefined)?.skill;
    if (typeof skill === "string") skills.push(skill);
  }
  return skills;
}

/** SSE 上出现过的工具名（仅 non-silent 工具——get_node/search_html 等静默工具不在此列，仅作诊断）。 */
function startedToolNames(events: readonly SSEEvent[]): string[] {
  return events.filter((e) => e.type === "tool_call_start").map((e) => String(e.tool_name));
}

/** 诊断用：列出用户目录下全部带 .html 的节点（断言失败时用来判断页面到底落到哪儿了）。 */
async function listHtmlPages(userDir: string): Promise<string> {
  const nodesDir = path.join(userDir, "nodes");
  let ids: string[] = [];
  try {
    ids = await fse.readdir(nodesDir);
  } catch {
    return "(nodes/ 不存在)";
  }
  const pages: string[] = [];
  for (const id of ids) {
    let files: string[] = [];
    try {
      files = await fse.readdir(path.join(nodesDir, id));
    } catch {
      continue; // 目录不可读：跳过（诊断辅助，不参与断言）
    }
    const html = files.filter((f) => f.endsWith(".html"));
    if (html.length > 0) pages.push(`${id}:[${html.join(",")}]`);
  }
  return pages.join(" ") || "(无任何 .html)";
}

describe("87-html-authoring-create-page (real)", () => {
  it(
    "real: 「介绍一下光合作用」→ 激活 html-authoring 且落下一页 HTML（模糊断言）",
    { timeout: 900_000 },
    async (t) => {
      const realMode = (process.env.TEST_REAL_MODE ?? "mixed-cache-test") as RealMode;

      try {
        await runRealCaseAndSaveOnPass(CASE_ID, { realMode }, async (result) => {

        const step = result.steps[0];
        const skills = activatedSkills(step.sseEvents);
        const tools = startedToolNames(step.sseEvents);
        const userDir = getUserDir(result);
        console.log(`[87] (${realMode}) tools: ${tools.join(" → ") || "(无工具)"}`);
        console.log(`[87] activated skills: ${skills.join(",") || "(无)"}`);
        console.log(`[87] assistant text tail: ${step.aiText.slice(-200)}`);

        // ① 选路：必须激活 html-authoring（逐字比对 args.skill，不看措辞）
        assert.ok(
          skills.includes("html-authoring"),
          `M13 R1：「介绍一下光合作用」应激活 html-authoring，实际激活: ${skills.join(",") || "(无)"}`,
        );

        // ② 落袋：被选中节点的子树内出现 .html，且内容非空
        console.log(`[87] 现存页面: ${await listHtmlPages(userDir)}`);
        const found = await assertHasHtmlInTree(userDir, SEEDED_NODE_ID);
        const htmlPath = path.join(userDir, "nodes", found.nodeId, found.htmlFile);
        const html = await fse.readFile(htmlPath, "utf-8");
        console.log(`[87] 页面落点: nodes/${found.nodeId}/${found.htmlFile} (${html.length} 字符)`);
        assert.ok(html.trim().length > 0, `页面 HTML 不得为空: ${htmlPath}`);

        // ③ 形状：全局单 done
        assert.equal(
          step.sseEvents.filter((e) => e.type === "done").length,
          1,
          "M13 R1：同一 turn 全局只有 1 个 done",
        );
        });
      } catch (err) {
        // only-cached：无录制或 prompt_hash 失配 ⇒ 框架抛 SkipCaseError，0 token 跳过。
        if (err instanceof SkipCaseError) {
          t.skip(err.message);
          return;
        }
        throw err;
      }
    },
  );
});
