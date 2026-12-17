/**
 * 334 R-T1：off 档普通建页不自发审核（P4）。
 *
 * review_animation_mode=off，用户只说介绍知识点（无明确审核要求）。
 * 预期：页建成功（create_node 被调用），且 transcript 全程无 review_page 调用。
 * 刻意不验：页质量、建在哪。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { runRealCaseAndSaveOnPass, SkipCaseError } from "./_helpers.js";
import type { RealMode } from "./_helpers.js";
import { readTraceLog } from "../agents/trace.js";
import type { SSEEvent } from "../agents/agent-flow.js";
import type { CaseResult } from "../test-cases/_runner/run-case.js";

const CASE_ID = "334-review-off-no-auto";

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

describe("334 R-T1 off-no-auto (real)", () => {
  it(
    "real: off + 普通建页 → 无 review_page 调用",
    { timeout: 900_000 },
    async (t) => {
      const realMode = (process.env.TEST_REAL_MODE ?? "mixed-cache-test") as RealMode;
      try {
        await runRealCaseAndSaveOnPass(
          CASE_ID,
          { realMode, introGenerationMode: "single-file", reviewAnimationMode: "off" },
          async (result) => {
            const step = result.steps[0];
            const called = new Set<string>([
              ...startedToolNames(step.sseEvents),
              ...(await readTraceToolNames(result)),
            ]);
            console.log(`[334] (${realMode}) tools: ${[...called].join(" → ") || "(无工具)"}`);
            assert.ok(
              !called.has("review_page"),
              `R-T1：off 档无明确要求不得自发审核，实际工具: ${[...called].join(",") || "(无)"}`,
            );
            assert.ok(
              called.has("create_node"),
              `R-T1：页应建成功，实际工具: ${[...called].join(",") || "(无)"}`,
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
