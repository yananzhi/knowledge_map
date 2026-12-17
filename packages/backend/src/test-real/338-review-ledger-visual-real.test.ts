/**
 * 338 R-T5：视觉 focus + 台账字段齐（P4）。
 *
 * 用户点名读视觉审核报告。预期：review_page 被调用；台账落一行且
 * skill/focus/trigger/mode/tokens 字段齐（视觉报告缺席时子代理走 NEED_VISUAL，
 * 不得空转——空转会烧步数，steps 断言兜底）。
 * 刻意不验：focus 取值（模型选 visual/all 均可，只记 INFO）。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { runRealCaseAndSaveOnPass, SkipCaseError } from "./_helpers.js";
import type { RealMode } from "./_helpers.js";
import { readTraceLog } from "../agents/trace.js";
import { ReviewLogService } from "../services/review-log-service.js";
import type { SSEEvent } from "../agents/agent-flow.js";
import type { CaseResult } from "../test-cases/_runner/run-case.js";

const CASE_ID = "338-review-ledger-visual";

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

describe("338 R-T5 ledger-visual (real)", () => {
  it(
    "real: 点名视觉报告 → 审核且台账字段齐",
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
            console.log(`[338] (${realMode}) tools: ${[...called].join(" → ") || "(无工具)"}`);
            assert.ok(
              called.has("review_page"),
              `R-T5：应派审核，实际工具: ${[...called].join(",") || "(无)"}`,
            );
            const rows = await new ReviewLogService(result.dataDir).readRecent(result.userId, 10);
            assert.ok(rows.length >= 1, "R-T5：台账应有行");
            const row = rows[rows.length - 1];
            console.log(`[338] ledger: focus=${row.focus} verdict=${row.verdict} steps=${row.steps}`);
            assert.equal(row.skill, "review-v2");
            assert.equal(row.trigger, "review_page");
            assert.equal(row.mode, "auto");
            assert.ok(row.steps <= 6, `R-T5：步数应<=6（NEED_VISUAL 不得空转），实际 ${row.steps}`);
            assert.ok(row.traceId.length > 0 && row.rawLogRef.length > 0 && row.traceRef.length > 0, "R-T5：指针字段齐");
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
