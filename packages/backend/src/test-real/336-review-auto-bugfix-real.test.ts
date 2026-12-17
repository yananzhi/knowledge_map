/**
 * 336 R-T3：auto 档 bug 报告审核并修复（P4）。
 *
 * 种子页按钮无事件绑定，用户报障。预期：review_page 被调用；终态 HTML 含
 * addEventListener（子代理修或主代理跟进修均可）。
 * 刻意不验：谁修的、 verdict 取值。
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

const CASE_ID = "336-review-auto-bugfix";
const NODE_ID = "rt3-broken-btn";

function startedToolNames(events: readonly SSEEvent[]): string[] {
  return events.filter((e) => e.type === "tool_call_start").map((e) => String(e.tool_name));
}

async function readTraceToolNames(result: CaseResult): Promise<string[]> {
  const done = result.steps[0].sseEvents.find((e) => e.type === "done") as
    | { trace_id?: string }
    | undefined;
  if (!done?.trace_id) return [];
  try {
    const rows = await readTraceLog(result.dataDir, result.userId, done.trace_id);
    return rows
      .filter((r) => r["event"] === "tool_call_end")
      .map((r) => String(r["tool_name"] ?? ""));
  } catch {
    return [];
  }
}

describe("336 R-T3 auto-bugfix (real)", () => {
  it(
    "real: auto + 按钮报障 → 审核并修好",
    { timeout: 900_000 },
    async (t) => {
      const realMode = (process.env.TEST_REAL_MODE ?? "mixed-cache-test") as RealMode;
      try {
        await runRealCaseAndSaveOnPass(
          CASE_ID,
          { realMode, introGenerationMode: "single-file", reviewAnimationMode: "auto" },
          async (result) => {
            const step = result.steps[0];
            const called = new Set<string>([
              ...startedToolNames(step.sseEvents),
              ...(await readTraceToolNames(result)),
            ]);
            console.log(`[336] (${realMode}) tools: ${[...called].join(" → ") || "(无工具)"}`);
            assert.ok(
              called.has("review_page"),
              `R-T3：bug 报告应派审核，实际工具: ${[...called].join(",") || "(无)"}`,
            );
            const userDir = getUserDir(result);
            const html = await fse.readFile(
              path.join(userDir, "nodes", NODE_ID, `${NODE_ID}.html`),
              "utf-8",
            );
            assert.ok(
              html.includes("addEventListener"),
              "R-T3：终态 HTML 应含 addEventListener（按钮已绑定）",
            );
          },
        );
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
