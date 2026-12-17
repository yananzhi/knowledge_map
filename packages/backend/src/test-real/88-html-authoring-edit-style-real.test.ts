/**
 * 88-html-authoring-edit-style-real.test.ts — M13 R2 改页（改样式）真机验收。
 *
 * 为什么必须真机：M13 后，改页面样式的 5 件工具只在 `html-authoring` 激活后才有。
 * 本用例锁「明确的修改意图」这条选路（与 R3 的「找问题 → 派 review」互为对照）：
 *   用户对已有 HTML 的节点说「把那一页的背景颜色改成淡蓝色」
 *   ⇒ 必须激活 html-authoring，且执行轮真的动了 HTML；
 *   ⇒ 且**不得**激活 learning（「改样式」不是系统学习，是 M13 manifest 的显式负样本）。
 *
 * 断言口径（模糊，禁固定工具序列、禁 LLM 生成的文件名）：
 *   ① activate_skill(args.skill === "html-authoring") 出现过；
 *   ② 走了 HTML 编辑路：edit_html / search_html / read_html_range / explore_html / update_node
 *      至少一个**真的被执行**过。注意 search_html / read_html_range / explore_html 是 silent 工具，
 *      不进 SSE ⇒ 工具名一律从 turn trace 读（trace 的 tool_call_end 恒记录全量工具，silent 亦在内）；
 *   ③ 不得激活 learning（M13 反重叠负样本）；
 *   ④ 种子页面没被弄丢：种子文件名的 .html 仍存在且非空（HTML 保留规则；文件名来自 case.json，
 *      不依赖 LLM 生成名）。
 *
 * 刻意**不做**的断言（诚实记录，勿当已覆盖）：不断言最终 CSS 颜色值。
 * 「淡蓝色」的合法写法无穷（lightblue / #ADD8E6 / #E3F2FD / 中文注释……），且模型可能
 * 新增规则而非删旧规则——对 LLM 写的 CSS 做字符串断言必假红。本用例的职责是**路由**，
 * 内容层面的正确性由 80/81/82/83 号 review 用例与人工抽查覆盖。
 *
 * 录制/回放：runRealCase 默认 mixed-cache-test；only-cached 无录制时框架抛 SkipCaseError ⇒ t.skip。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import fse from "fs-extra";
import { runRealCaseAndSaveOnPass, getUserDir, SkipCaseError } from "./_helpers.js";
import type { RealMode } from "./_helpers.js";
import { readTraceLog } from "../agents/trace.js";
import type { SSEEvent } from "../agents/agent-flow.js";
import type { CaseResult } from "../test-cases/_runner/run-case.js";

const CASE_ID = "88-html-authoring-edit-style";
/** case.json initial_data 种下的页面节点（也是 selected_node_id）。 */
const SEEDED_NODE_ID = "science-photosynthesis";
/** 种子 HTML 文件名（case.json 的 html_filename 决定，不是 LLM 生成的）。 */
const SEEDED_HTML_FILE = "science-photosynthesis.html";

/** M13 R2 的「HTML 编辑路」工具集：改样式的正常路径（含定位用的只读工具）。 */
const HTML_ROUTE_TOOLS = [
  "edit_html",
  "search_html",
  "read_html_range",
  "explore_html",
  "update_node",
] as const;

/** activate_skill 的 args.skill 列表（读 tool_call_start 透传的 args）。 */
function activatedSkills(events: readonly SSEEvent[]): string[] {
  const skills: string[] = [];
  for (const e of events) {
    if (e.type !== "tool_call_start" || e.tool_name !== "activate_skill") continue;
    const skill = (e.args as { skill?: unknown } | undefined)?.skill;
    if (typeof skill === "string") skills.push(skill);
  }
  return skills;
}

/**
 * 本 turn 的**全量**工具名 + trace 行数。
 * 必须走 trace：search_html / read_html_range / explore_html 是 silent 工具，SSE 上不出现
 * tool_call_start，只看 SSE 会把「走了编辑路」误判成没走。
 */
async function readTurnTools(
  result: CaseResult,
): Promise<{ traceId: string | undefined; toolNames: string[]; traceRows: number }> {
  const done = result.steps[0].sseEvents.find((e) => e.type === "done") as
    | { trace_id?: string }
    | undefined;
  if (!done?.trace_id) return { traceId: undefined, toolNames: [], traceRows: 0 };
  const rows = await readTraceLog(result.dataDir, result.userId, done.trace_id);
  const toolNames = rows
    .filter((r) => r["event"] === "tool_call_end")
    .map((r) => String(r["tool_name"] ?? ""));
  return { traceId: done.trace_id, toolNames, traceRows: rows.length };
}

describe("88-html-authoring-edit-style (real)", () => {
  it(
    "real: 「把那一页的背景颜色改成淡蓝色」→ 激活 html-authoring 走 HTML 编辑路，不激活 learning",
    { timeout: 900_000 },
    async (t) => {
      const realMode = (process.env.TEST_REAL_MODE ?? "mixed-cache-test") as RealMode;

      try {
        await runRealCaseAndSaveOnPass(CASE_ID, { realMode }, async (result) => {

        const step = result.steps[0];
        const sseTools = step.sseEvents
          .filter((e) => e.type === "tool_call_start")
          .map((e) => String(e.tool_name));
        const skills = activatedSkills(step.sseEvents);
        const { traceId, toolNames, traceRows } = await readTurnTools(result);
        console.log(`[88] (${realMode}) sse tools: ${sseTools.join(" → ") || "(无工具)"}`);
        console.log(`[88] trace tools: ${toolNames.join(" → ") || "(无工具)"} (trace 行数 ${traceRows})`);
        console.log(`[88] activated skills: ${skills.join(",") || "(无)"}`);
        console.log(`[88] assistant text tail: ${step.aiText.slice(-200)}`);

        // 前置：trace 可读（否则工具名断言会静默落空——不许静默空断言）
        assert.ok(traceId, "M13 R2：done 事件应带 trace_id（工具名断言的数据来源）");
        assert.ok(traceRows > 0, "M13 R2：turn trace 应有内容（防静默空断言）");

        // ① 选路：必须激活 html-authoring
        assert.ok(
          skills.includes("html-authoring"),
          `M13 R2：「改样式」应激活 html-authoring，实际激活: ${skills.join(",") || "(无)"}`,
        );

        // ② 真的走了 HTML 编辑路（至少一件，不锁序列、不锁具体哪件）
        const hit = HTML_ROUTE_TOOLS.filter((n) => toolNames.includes(n));
        assert.ok(
          hit.length > 0,
          `M13 R2：应走 HTML 编辑路（${HTML_ROUTE_TOOLS.join("/")} 至少一件），实际工具: ${toolNames.join(",") || "(无)"}`,
        );

        // ③ 负样本：不得激活 learning
        assert.ok(
          !skills.includes("learning"),
          `M13 R2：「改样式」不是系统学习，不得激活 learning，实际激活: ${skills.join(",")}`,
        );

        // ④ 种子页面没被弄丢（HTML 保留规则；文件名来自 case.json）
        const userDir = getUserDir(result);
        const seededPath = path.join(userDir, "nodes", SEEDED_NODE_ID, SEEDED_HTML_FILE);
        const seededHtml = await fse.readFile(seededPath, "utf-8");
        assert.ok(
          seededHtml.trim().length > 0,
          `M13 R2：种子页面应仍在且非空: ${seededPath}`,
        );
        const lightBlueHints = [/lightblue/i, /#add8e6/i, /#e[0-9a-f]f/i, /淡蓝/];
        console.log(
          `[88] INFO（不作断言）：种子 HTML 是否命中淡蓝色线索 = ${lightBlueHints.some((re) => re.test(seededHtml))}，` +
          `是否仍含原背景声明 = ${seededHtml.includes("background: #ffffff")}`,
        );

        // ⑤ 形状：全局单 done
        assert.equal(
          step.sseEvents.filter((e) => e.type === "done").length,
          1,
          "M13 R2：同一 turn 全局只有 1 个 done",
        );
        });
      } catch (err) {
        if (err instanceof SkipCaseError) {
          t.skip(err.message);
          return;
        }
        throw err;
      }
    },
  );
});
