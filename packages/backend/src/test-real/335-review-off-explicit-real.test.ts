/**
 * 335 R-T2：off 档显式要求仍审核 + 台账落行（P4）。
 *
 * review_animation_mode=off，用户明确说"审核一下这页"。
 * 预期：review_page 被调用；reviews.jsonl 落一行（mode=off、trigger=review_page）。
 * 刻意不验：修没修对（种子页本就没大毛病，大概率 passed）。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { runRealCaseAndSaveOnPass, SkipCaseError } from "./_helpers.js";
import type { RealMode } from "./_helpers.js";
import { readTraceLog } from "../agents/trace.js";
import { ReviewLogService } from "../services/review-log-service.js";
import type { SSEEvent } from "../agents/agent-flow.js";
import type { CaseResult } from "../test-cases/_runner/run-case.js";

const CASE_ID = "335-review-off-explicit";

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

describe("335 R-T2 off-explicit (real)", () => {
  it(
    "real: off + 明确要求 → review_page 被调用且台账落行",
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
            console.log(`[335] (${realMode}) tools: ${[...called].join(" → ") || "(无工具)"}`);
            assert.ok(
              called.has("review_page"),
              `R-T2：显式要求必须审核，实际工具: ${[...called].join(",") || "(无)"}`,
            );
            // 台账：本用例数据目录恰一行（mode/trigger 如实）。
            // 注意子代理在回放/录制两态都跑真机（已知边界），故两态都有行。
            const rows = await new ReviewLogService(result.dataDir).readRecent(result.userId, 10);
            assert.equal(rows.length, 1, `R-T2：台账应恰 1 行，实际 ${rows.length}`);
            assert.equal(rows[0].mode, "off");
            assert.equal(rows[0].trigger, "review_page");
            assert.equal(rows[0].skill, "review-v2");
            console.log(`[335] ledger: verdict=${rows[0].verdict} steps=${rows[0].steps} durationMs=${rows[0].durationMs}`);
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
