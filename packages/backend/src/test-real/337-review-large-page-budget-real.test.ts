/**
 * 337 R-T4：大页预算封顶（P4，核心验收）。
 *
 * ~55KB 大页全面审核。预期（台账口径）：inputChars<20000（累计，对标老链路 93k）、
 * toolResultChars<12000、steps<=6、durationMs<60000、inputTokens<30000（SDK 累计
 * 口径，仅天花板——6 步累计天然超 8k，绑定预算看 inputChars）。
 * flailing 由步数+预算隐含覆盖（搜清单例词空转必烧步数/字符）。
 * 刻意不验：检出率（bug 修没修好不锁）。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { runRealCaseAndSaveOnPass, SkipCaseError } from "./_helpers.js";
import type { RealMode } from "./_helpers.js";
import { readTraceLog } from "../agents/trace.js";
import { ReviewLogService } from "../services/review-log-service.js";
import type { SSEEvent } from "../agents/agent-flow.js";
import type { CaseResult } from "../test-cases/_runner/run-case.js";

const CASE_ID = "337-review-large-page-budget";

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

describe("337 R-T4 large-page-budget (real)", () => {
  it(
    "real: 大页审核输入与耗时封顶",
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
            console.log(`[337] (${realMode}) tools: ${[...called].join(" → ") || "(无工具)"}`);
            assert.ok(
              called.has("review_page"),
              `R-T4：应派审核，实际工具: ${[...called].join(",") || "(无)"}`,
            );
            const rows = await new ReviewLogService(result.dataDir).readRecent(result.userId, 10);
            // 主 turn 可能复调审核（如修后复验）——不断言行数，只取最后一次审核验预算。
            assert.ok(rows.length >= 1, "R-T4：台账应有行");
            const row = rows[rows.length - 1];
            console.log(
              `[337] ledger: steps=${row.steps} durationMs=${row.durationMs} ` +
              `inputChars=${row.inputChars} toolResultChars=${row.toolResultChars} ` +
              `inputTokens=${row.inputTokens} verdict=${row.verdict}`,
            );
            assert.ok(row.steps <= 6, `R-T4：步数应<=6，实际 ${row.steps}`);
            assert.ok(row.inputChars < 20000, `R-T4：inputChars 应<20000，实际 ${row.inputChars}`);
            assert.ok(row.toolResultChars < 12000, `R-T4：toolResultChars 应<12000，实际 ${row.toolResultChars}`);
            assert.ok(row.durationMs < 60000, `R-T4：耗时应<60s，实际 ${row.durationMs}ms`);
            if (row.inputTokens !== undefined) {
              assert.ok(row.inputTokens < 30000, `R-T4：inputTokens 天花板，实际 ${row.inputTokens}`);
            }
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
