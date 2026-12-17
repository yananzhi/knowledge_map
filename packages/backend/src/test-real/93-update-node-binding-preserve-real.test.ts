/**
 * 93-update-node-binding-preserve-real.test.ts — 绑定漂移事故的真机回归。
 *
 * 为什么必须真机：本用例要验的不是"某个函数返回值"，而是**模型在真实提示词下选哪条路**——
 * 用户说「整章重写」（对应线上事故 #9 的原话意图），模型可能走 edit_html、也可能走
 * update_node(整页 html)；两条路都不许**新增页面文件**。mock 用例（tools.test.ts /
 * map-service-html-binding.test.ts）锁的是工具与数据层行为，锁不到"模型是否会传
 * html_filename"这件事——那正是事故的直接触发点（线上两次调用都没传，但也不该新增文件）。
 *
 * 断言口径（模糊，禁固定工具序列、禁 LLM 生成的文件名）：
 *   ① 真的动了 HTML（update_node / edit_html / search_html 至少一件被执行）；
 *   ② **不变量**：节点目录里 .html 文件仍然只有种子那一个（不新增页面）；
 *   ③ **不变量**：`findPrimaryHtmlFile` 结果仍是 `reading-intro.html`（显示页面没被换）；
 *   ④ 种子的页面文件内容确实变了（证明"重写"真的落地，不是纯文本自述——
 *      线上事故里就有"零工具调用却宣称成功"的 turn）。
 *
 * 刻意不做的断言：不锁新正文里出现了什么例子/小标题（LLM 写作自由度），不锁 html_files 顺序。
 *
 * 录制/回放：runRealCase 默认 mixed-cache-test；本用例的录制与其它存量录制一样，
 * 需要用 `TEST_REAL_MODE=force-real-and-record` 单独录一次（见
 * plan/tmp/2026-09-19-binding-drift-leftovers.md §1），录之前 `only-cached` 下会 SkipCaseError。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import fse from "fs-extra";
import { runRealCaseAndSaveOnPass, getUserDir, getCaseDir, SkipCaseError, assertFinalWorkspace } from "./_helpers.js";
import type { RealMode } from "./_helpers.js";
import { readTraceLog } from "../agents/trace.js";
import { findPrimaryHtmlFile } from "../services/map-service.js";
import type { CaseResult } from "../test-cases/_runner/run-case.js";

const CASE_ID = "93-update-node-binding-preserve";
const SEEDED_NODE_ID = "chinese-reading";
/** 种子 HTML 文件名（case.json 的 html_filename 决定，**故意不是 `{nodeId}.html`**）。 */
const SEEDED_HTML_FILE = "reading-intro.html";

/** 「真的动了 HTML」的工具集（含定位用的只读工具；silent 工具只在 trace 里）。 */
const HTML_ROUTE_TOOLS = [
  "update_node",
  "edit_html",
  "search_html",
  "read_html_range",
  "explore_html",
] as const;

/** 本 turn 的**全量**工具名（必须走 trace：search_html 等 silent 工具不进 SSE）。 */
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

describe("93-update-node-binding-preserve (real)", () => {
  it(
    "real: 「整章重写」非规范名页面节点 → 不新增页面、显示页面不变、正文确实更新",
    { timeout: 900_000 },
    async (t) => {
      const realMode = (process.env.TEST_REAL_MODE ?? "mixed-cache-test") as RealMode;

      try {
        // P0-2：断言包进回调——全过才写盘，方差失败不覆盖录制。
        // P1-6：strictToolResults——回放执行结果与录制不一致直接抛。
        await runRealCaseAndSaveOnPass(CASE_ID, { realMode, strictToolResults: true }, async (result) => {
          const step = result.steps[0];
          const userDir = getUserDir(result);
          const nodeDir = path.join(userDir, "nodes", SEEDED_NODE_ID);
          const seededPath = path.join(nodeDir, SEEDED_HTML_FILE);
          const { traceId, toolNames, traceRows } = await readTurnTools(result);
          console.log(`[93] (${realMode}) trace tools: ${toolNames.join(" → ") || "(无工具)"} (trace 行数 ${traceRows})`);
          console.log(`[93] assistant text tail: ${step.aiText.slice(-200)}`);

          // 前置：trace 可读（否则工具名断言会静默落空——不许静默空断言）
          assert.ok(traceId, "done 事件应带 trace_id（工具名断言的数据来源）");
          assert.ok(traceRows > 0, "turn trace 应有内容（防静默空断言）");

          // ① 真的动了 HTML（至少一件，不锁哪件、不锁序列）
          const hit = HTML_ROUTE_TOOLS.filter((n) => toolNames.includes(n));
          assert.ok(
            hit.length > 0,
            `应走 HTML 编辑/重写路（${HTML_ROUTE_TOOLS.join("/")} 至少一件），实际工具: ${toolNames.join(",") || "(无)"}`,
          );

          // ② 不变量：没有新增页面文件
          const htmlFiles = (await fse.readdir(nodeDir)).filter((f) => f.endsWith(".html")).sort();
          assert.deepEqual(
            htmlFiles,
            [SEEDED_HTML_FILE],
            `不得新增页面文件（本 bug 的根因）。实际: ${htmlFiles.join(",")}`,
          );

          // ③ 不变量：显示页面没有被换
          assert.equal(
            await findPrimaryHtmlFile(nodeDir, SEEDED_NODE_ID),
            SEEDED_HTML_FILE,
            "用户看到的页面必须仍是种子页面",
          );

          // ④ 「重写」真的落地了（防"零工具调用却宣称成功"）
          //    种子的 html 由 runCase 逐字写到磁盘（run-case.ts:208-212），所以可直接比对。
          const caseJson = (await fse.readJson(path.join(getCaseDir(CASE_ID), "case.json"))) as {
            initial_data?: Array<{ id: string; html?: string }>;
          };
          const seedHtml = caseJson.initial_data?.find((n) => n.id === SEEDED_NODE_ID)?.html;
          const rewritten = await fse.readFile(seededPath, "utf-8");
          assert.ok(rewritten.trim().length > 0, `种子页面不得为空: ${seededPath}`);
          assert.ok(seedHtml, "case.json 的种子 html 缺失（断言 ④ 需要它）");
          assert.notEqual(
            rewritten,
            seedHtml,
            "种子页面内容应被更新（否则说明这一轮没有真的写入）",
          );

          // P1-7：workspace 终态声明——断言 ②③（无新增页面/显示页不变）的
          // 文件树版本：整棵树精确声明，任何新增文件（第二页、viz 目录、
          // _validation.json 残留等）即红。
          await assertFinalWorkspace(getUserDir(result), {
            present: [
              "map.json",
              "nodes/_inbox.json",
              "nodes/_orphan.json",
              "nodes/_trash.json",
              "nodes/math/node.json",
              "nodes/math/mastery.json",
              "nodes/chinese/node.json",
              "nodes/chinese/mastery.json",
              "nodes/english/node.json",
              "nodes/english/mastery.json",
              "nodes/science/node.json",
              "nodes/science/mastery.json",
              "nodes/general/node.json",
              "nodes/general/mastery.json",
              "nodes/chinese-reading/node.json",
              "nodes/chinese-reading/mastery.json",
              "nodes/chinese-reading/reading-intro.html",
            ],
            identical: {
              "nodes/chinese-reading/node.json": `{
  "id": "chinese-reading",
  "label": "阅读理解",
  "parent": "chinese",
  "children": [],
  "level": "general",
  "tags": [],
  "status": "unvisited",
  "relations": [],
  "node_type": "page:intro",
  "html_files": [
    "reading-intro.html"
  ],
  "guidance": null,
  "primary_html_file": null,
  "link_target": null,
  "_version": 15
}
`,
            },
          });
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
