/**
 * 92-chitchat-no-skill-real.test.ts — M13 R6 闲聊负样本真机验收。
 *
 * html-authoring 的 instructions 明写：「闲聊打招呼、只问概念不碰页面，也不要激活」。
 * 本用例是 M13 选路集里唯一的"什么都别做"负样本，锁两件事：
 *   · 本轮**不得**出现任何 activate_skill 调用（一个 Skill 都不许激活）；
 *   · batch / learning / html-authoring（含 skill-author）名下的工具**一个都不许被调用**。
 *
 * 断言口径（负样本，判"没发生"必须比判"发生了"更小心）：
 *   ① SSE 上无 activate_skill；
 *   ② SSE ∪ turn trace 的工具名与「Skill 专属工具集」交集为空。
 *      必须并上 trace：search_html/read_html_range/get_node 等是 silent 工具，不进 SSE；
 *      只看 SSE 会把"偷偷调了静默工具"漏过去。
 *   ③ 反静默空断言：trace 必须可读且非空（否则 ② 会退化成"因为读不到所以通过"）；
 *   ④ 闲聊不建页：整张地图不得出现任何 .html（run1 未激活时写工具仍在，故显式查）；
 *   ⑤ 形状：全局单 done + 助手确有文字回复（不是报错空转）。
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
import { LEARNING_TOOL_NAMES } from "../agents/tools/learning-tools.js";
import {
  FREEZE_PLAN_TOOL_NAME,
  LIST_DECISIONS_TOOL_NAME,
  CONFIRM_BUILD_TOOL_NAME,
} from "../agents/tools/bridge-tools.js";
import { SKILL_AUTHORING_TOOL_NAMES } from "../agents/skills/skill-author/tool-names.js";
import type { SSEEvent } from "../agents/agent-flow.js";
import type { CaseResult } from "../test-cases/_runner/run-case.js";

const CASE_ID = "92-chitchat-no-skill";

/**
 * Skill 专属工具集：只有激活对应 Skill 后才可能进入工具集。
 * 闲聊轮里命中任何一个 ⇒ 选路（或工具装配）出了偏差。
 * 依据：html-authoring 5 件槽位（skills/html-authoring/tool-names.ts）、batch 4 句柄、
 * learning 8 件 + 3 bridge（assembly-table 的 writableToolNames）、skill-author 3 件。
 * 均为非 BASE 常驻工具（BASE 的 map/get_node/quiz/profile/meta/ask_user 不在内）。
 */
const SKILL_OWNED_TOOLS: ReadonlySet<string> = new Set<string>([
  // html-authoring（M13 新槽位；P2 审核位为 review_page）
  "search_html",
  "read_html_range",
  "edit_html",
  "explore_html",
  "review_page",
  // batch
  "start_batch",
  "query_batch",
  "cancel_batch",
  "list_batches",
  // learning + bridge
  ...LEARNING_TOOL_NAMES,
  FREEZE_PLAN_TOOL_NAME,
  LIST_DECISIONS_TOOL_NAME,
  CONFIRM_BUILD_TOOL_NAME,
  // skill-author
  ...SKILL_AUTHORING_TOOL_NAMES,
]);

/** SSE 上出现过的工具名（non-silent 工具）。 */
function startedToolNames(events: readonly SSEEvent[]): string[] {
  return events.filter((e) => e.type === "tool_call_start").map((e) => String(e.tool_name));
}

/** 整张地图里全部带 .html 的节点（闲聊轮不该建页——即使没激活 Skill，run1 也保有写工具）。 */
async function listHtmlPages(userDir: string): Promise<string[]> {
  const nodesDir = path.join(userDir, "nodes");
  let ids: string[] = [];
  try {
    ids = await fse.readdir(nodesDir);
  } catch {
    return [];
  }
  const pages: string[] = [];
  for (const id of ids) {
    let files: string[] = [];
    try {
      files = await fse.readdir(path.join(nodesDir, id));
    } catch {
      continue; // 目录不可读：跳过（节点目录之外的散文件不参与判据）
    }
    for (const f of files) {
      if (f.endsWith(".html")) pages.push(`${id}/${f}`);
    }
  }
  return pages;
}

/** turn trace 的全量工具名（含 silent 工具）与 trace 行数。 */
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

describe("92-chitchat-no-skill (real)", () => {
  it(
    "real: 「你好呀，今天心情不错」→ 不激活任何 Skill、不调任何 Skill 专属工具",
    { timeout: 900_000 },
    async (t) => {
      const realMode = (process.env.TEST_REAL_MODE ?? "mixed-cache-test") as RealMode;

      try {
        await runRealCaseAndSaveOnPass(CASE_ID, { realMode }, async (result) => {

        const step = result.steps[0];
        const sseTools = startedToolNames(step.sseEvents);
        const { traceId, toolNames, traceRows } = await readTurnTools(result);
        const allTools = [...new Set([...sseTools, ...toolNames])];
        console.log(`[92] (${realMode}) sse tools: ${sseTools.join(" → ") || "(无工具)"}`);
        console.log(`[92] trace tools: ${toolNames.join(" → ") || "(无工具)"} (trace 行数 ${traceRows})`);
        console.log(`[92] assistant text tail: ${step.aiText.slice(-200)}`);

        // 前置：trace 可读（否则下面的"没调过"会因读不到而假通过）
        assert.ok(traceId, "M13 R6：done 事件应带 trace_id（负样本判据的数据来源）");
        assert.ok(traceRows > 0, "M13 R6：turn trace 应有内容（防静默空断言）");

        // ① 一个 Skill 都不许激活
        assert.ok(
          !sseTools.includes("activate_skill"),
          `M13 R6：闲聊不得激活任何 Skill，实际 SSE 工具序列: ${sseTools.join(",") || "(无)"}`,
        );

        // ② 一个 Skill 专属工具都不许被调用（SSE ∪ trace，连 silent 工具一起查）
        const hit = allTools.filter((n) => SKILL_OWNED_TOOLS.has(n));
        assert.deepEqual(
          hit,
          [],
          `M13 R6：闲聊不得调用任何 Skill 专属工具，实际命中: ${hit.join(",")}；全量工具: ${allTools.join(",") || "(无)"}`,
        );

        // ③ 闲聊不建页：整张地图不该出现任何 .html（run1 未激活时写工具仍在，故必须显式查）
        const pages = await listHtmlPages(getUserDir(result));
        assert.deepEqual(
          pages,
          [],
          `M13 R6：闲聊轮不得建任何页面，实际出现: ${pages.join(",")}`,
        );

        // ④ 形状：全局单 done + 助手确有文字回复
        assert.equal(
          step.sseEvents.filter((e) => e.type === "done").length,
          1,
          "M13 R6：同一 turn 全局只有 1 个 done",
        );
        assert.ok(
          step.aiText.trim().length > 0,
          "M13 R6：闲聊轮助手应有文字回复（不是报错空转）",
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
