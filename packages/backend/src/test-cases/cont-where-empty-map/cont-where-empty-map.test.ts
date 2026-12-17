import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { runCase } from "../_runner/run-case.js";
import { assertHasToolCall } from "../_runner/matchers.js";
import { getFullText } from "../../agents/sse-helpers.js";
import { readTraceLog } from "../../agents/trace.js";
import { getDirname } from "../_runner/path-helpers.js";

const caseDir = getDirname(import.meta.url);

describe("cont-where-empty-map (mock, B6 修A)", () => {
  it("空地图进度追问激活learning，查无计划后回落，不建页不建计划", async () => {
    const result = await runCase(caseDir, { forceMode: "mock" });

    const events = result.steps[0].sseEvents;

    // 选路：必须激活 learning（进度追问恒激活，空地图也不例外）
    assertHasToolCall(events, "activate_skill", "success");

    // 执行轮工具走 trace 断言（list_learning_plans 是 silent 工具，不发 SSE start；
    // 其 SSE tool_call_end 的 result 是字符串、无 tool_name；trace 行顶层有 tool_name）
    const done = events.find((e) => e.type === "done") as { trace_id?: string } | undefined;
    assert.ok(done?.trace_id, "done 应带 trace_id");
    const rows = await readTraceLog(result.dataDir, result.userId, done.trace_id!);
    const called = rows
      .filter((r) => (r as { event?: string }).event === "tool_call_end")
      .map((r) => String((r as { tool_name?: unknown }).tool_name));
    assert.ok(called.includes("list_learning_plans"), `run2 首步应查计划，实际: ${called.join(",")}`);
    for (const banned of ["create_node", "create_learning_plan", "decompose_learning_goal"]) {
      assert.ok(!called.includes(banned), `run2 不得调 ${banned}（回落禁建）`);
    }

    const fullText = getFullText(events);
    assert.ok(
      fullText.includes("没有正在学") || fullText.includes("还没有正在学") || fullText.includes("无在学"),
      `回落文案应说明无在学计划，实际: ${fullText.slice(0, 200)}`,
    );
  });
});
