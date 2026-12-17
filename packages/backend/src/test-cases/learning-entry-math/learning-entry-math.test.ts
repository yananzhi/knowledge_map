import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { runCase } from "../_runner/run-case.js";
import { assertHasToolCall } from "../_runner/matchers.js";
import { readTraceLog } from "../../agents/trace.js";
import { getDirname } from "../_runner/path-helpers.js";

const caseDir = getDirname(import.meta.url);

describe("learning-entry-math (mock, B6 F-R1-8A)", () => {
  it("学科整体一句话口语恒激活learning（不受口语条款限制）", async () => {
    const result = await runCase(caseDir, { forceMode: "mock" });

    const events = result.steps[0].sseEvents;
    assertHasToolCall(events, "activate_skill", "success");

    // 执行轮首步查计划（list 是 silent 工具，走 trace 断言，顶层 tool_name 口径）
    const done = events.find((e) => e.type === "done") as { trace_id?: string } | undefined;
    assert.ok(done?.trace_id, "done 应带 trace_id");
    const rows = await readTraceLog(result.dataDir, result.userId, done.trace_id!);
    const called = rows
      .filter((r) => (r as { event?: string }).event === "tool_call_end")
      .map((r) => String((r as { tool_name?: unknown }).tool_name));
    assert.ok(called.includes("list_learning_plans"), `执行轮首步应查计划，实际: ${called.join(",")}`);
  });
});
