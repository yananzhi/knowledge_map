import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import {
  makeAskUserTools,
  resolveAskResponse,
  getPendingAskForSession,
  pendingAskCount,
  _clearPendingAsks,
  ASK_USER_TOOL_NAME,
} from "./ask-user-tool.js";
import { AskUserArgsSchema } from "@knowledge-world/shared";
import type { ToolContext } from "./context.js";

function makeCtx(userId = "u-rev", sessionId = "s-rev", abortSignal?: AbortSignal): ToolContext {
  return {
    userId,
    dataDir: "/tmp/ask-user-review",
    rawLog: { sessionId, sessionTitle: null },
    ...(abortSignal ? { abortSignal } : {}),
  } as unknown as ToolContext;
}

describe("ask_user stranger-review", () => {
  beforeEach(() => {
    _clearPendingAsks();
  });

  // S1 [boundary]: 6 项通过 / 7 项拒绝；question 500 通过 / 501 拒绝；单元素通过
  it("S1 boundary: options/ question 上下界", () => {
    const six = AskUserArgsSchema.safeParse({ question: "q", options: ["a", "b", "c", "d", "e", "f"] });
    assert.equal(six.success, true);
    const seven = AskUserArgsSchema.safeParse({ question: "q", options: ["a", "b", "c", "d", "e", "f", "g"] });
    assert.equal(seven.success, false);
    const q500 = AskUserArgsSchema.safeParse({ question: "x".repeat(500), options: ["a"] });
    assert.equal(q500.success, true);
    const q501 = AskUserArgsSchema.safeParse({ question: "x".repeat(501), options: ["a"] });
    assert.equal(q501.success, false);
    const one = AskUserArgsSchema.safeParse({ question: "q", options: ["only"] });
    assert.equal(one.success, true);
    // 空数组 + 无 free_text 仍被拒（refine 生效）
    const empty = AskUserArgsSchema.safeParse({ question: "q", options: [] });
    assert.equal(empty.success, false);
  });

  // S2 [exception]: 已 abort 的 signal 应立即 reject，不应等到超时走 timed_out
  it("S2 pre-aborted signal 立即 reject（不等待超时）", async () => {
    const controller = new AbortController();
    controller.abort();
    const tools = makeAskUserTools(makeCtx("u-s2", "s-s2", controller.signal), { timeoutMs: 5000 });
    await assert.rejects(
      tools[ASK_USER_TOOL_NAME].execute({ question: "选？", options: ["a", "b"] }),
      /aborted/,
    );
    assert.equal(pendingAskCount(), 0);
  });

  // S4 [state]: _clearPendingAsks 必须 settle 挂起的 execute（否则 ToolExecutionQueue 被永久持有）
  it("S4 clear settles 挂起的 execute（不永久悬挂）", async () => {
    const tools = makeAskUserTools(makeCtx("u-s4", "s-s4"), { timeoutMs: 60_000 });
    const p = tools[ASK_USER_TOOL_NAME].execute({ question: "选？", options: ["a", "b"] });
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(pendingAskCount(), 1);
    _clearPendingAsks();
    const settled = await Promise.race([
      p.then(
        () => "settled" as const,
        () => "settled" as const,
      ),
      new Promise((r) => setTimeout(() => r("hung"), 500)),
    ]);
    assert.equal(settled, "settled");
    assert.equal(pendingAskCount(), 0);
  });

  // S6 [inconsistency]: 重复提交语义统一为 not-found（无死 "duplicate" 分支）
  it("S6 重复提交返回 not-found", async () => {
    const tools = makeAskUserTools(makeCtx("u-s6", "s-s6"));
    const p = tools[ASK_USER_TOOL_NAME].execute({ question: "选？", options: ["a", "b"] });
    await new Promise((r) => setTimeout(r, 10));
    const pending = getPendingAskForSession("u-s6", "s-s6");
    assert.ok(pending);
    assert.equal(resolveAskResponse("u-s6", "s-s6", pending.ask_id, {}), true);
    assert.equal(resolveAskResponse("u-s6", "s-s6", pending.ask_id, {}), "not-found");
    await p;
  });

  // S7 [exception]: required 空提交当前直通（前端强制，后端按默认假设继续）——回归锁定
  it("S7 required 空回答直通成功（toModelOutput 给默认假设提示）", async () => {
    const tools = makeAskUserTools(makeCtx("u-s7", "s-s7"));
    const p = tools[ASK_USER_TOOL_NAME].execute({ question: "选？", options: ["a", "b"] });
    await new Promise((r) => setTimeout(r, 10));
    const pending = getPendingAskForSession("u-s7", "s-s7");
    assert.ok(pending);
    assert.equal(resolveAskResponse("u-s7", "s-s7", pending.ask_id, {}), true);
    const out = await p;
    assert.equal(out.success, true);
    const text = await tools[ASK_USER_TOOL_NAME].toModelOutput!({ output: out });
    assert.ok(text.value.includes("默认假设"));
  });
});
