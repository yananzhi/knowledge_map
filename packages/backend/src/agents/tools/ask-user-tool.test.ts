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
import type { ToolContext, NoteToolWiring } from "./context.js";
import { createNoteTurnReadState } from "./context.js";

function makeCtx(userId = "u-ask", sessionId = "s-ask", abortSignal?: AbortSignal): ToolContext {
  return {
    userId,
    dataDir: "/tmp/ask-user-test",
    rawLog: { sessionId, sessionTitle: null },
    ...(abortSignal ? { abortSignal } : {}),
  } as unknown as ToolContext;
}

describe("ask_user tool", () => {
  beforeEach(() => {
    _clearPendingAsks();
  });

  it("单选：挂起后 resolve 成功并回显所选", async () => {
    const tools = makeAskUserTools(makeCtx());
    const p = tools[ASK_USER_TOOL_NAME].execute({
      question: "挂到哪个学科？",
      options: ["数学", "物理"],
    });
    assert.equal(pendingAskCount(), 1);
    const pending = getPendingAskForSession("u-ask", "s-ask");
    assert.ok(pending);
    const r = resolveAskResponse("u-ask", "s-ask", pending.ask_id, {
      selected_options: ["物理"],
      free_text: "",
    });
    assert.equal(r, true);
    const out = await p;
    assert.equal(out.success, true);
    assert.deepEqual((out.data as { selected_options: string[] }).selected_options, ["物理"]);
    assert.equal(pendingAskCount(), 0);
  });

  it("多选：多个选项透传", async () => {
    const tools = makeAskUserTools(makeCtx());
    const p = tools[ASK_USER_TOOL_NAME].execute({
      question: "想学哪几块？",
      options: ["分数", "小数", "百分数"],
      option_mode: "multiple",
    });
    const pending = getPendingAskForSession("u-ask", "s-ask");
    assert.ok(pending);
    resolveAskResponse("u-ask", "s-ask", pending.ask_id, {
      selected_options: ["分数", "百分数"],
    });
    const out = await p;
    assert.deepEqual((out.data as { selected_options: string[] }).selected_options, ["分数", "百分数"]);
  });

  it("仅文本：无 options + allow_free_text 可挂起", async () => {
    const tools = makeAskUserTools(makeCtx());
    const p = tools[ASK_USER_TOOL_NAME].execute({
      question: "补充一下你的年级？",
      allow_free_text: true,
    });
    const pending = getPendingAskForSession("u-ask", "s-ask");
    assert.ok(pending);
    assert.deepEqual(pending.options, []);
    resolveAskResponse("u-ask", "s-ask", pending.ask_id, { free_text: "初一" });
    const out = await p;
    assert.equal((out.data as { free_text: string }).free_text, "初一");
    assert.ok(out.display?.includes("初一"));
  });

  it("required=false 的跳过回答带 skipped 标记", async () => {
    const tools = makeAskUserTools(makeCtx());
    const p = tools[ASK_USER_TOOL_NAME].execute({
      question: "要不要顺手建练习页？",
      options: ["要", "不要"],
      required: false,
    });
    const pending = getPendingAskForSession("u-ask", "s-ask");
    assert.ok(pending);
    resolveAskResponse("u-ask", "s-ask", pending.ask_id, { skipped: true });
    const out = await p;
    assert.equal((out.data as { skipped?: boolean }).skipped, true);
    assert.ok(out.display?.includes("跳过"));
  });

  it("空 question 被拒", async () => {
    const tools = makeAskUserTools(makeCtx());
    const out = await tools[ASK_USER_TOOL_NAME].execute({ question: "" });
    assert.equal(out.success, false);
    assert.equal(pendingAskCount(), 0);
  });

  it("options 与 free_text 双空被拒", async () => {
    const tools = makeAskUserTools(makeCtx());
    const out = await tools[ASK_USER_TOOL_NAME].execute({ question: "选一个？" });
    assert.equal(out.success, false);
    assert.equal(pendingAskCount(), 0);
  });

  it("options 超 6 项被拒（边界）", async () => {
    const tools = makeAskUserTools(makeCtx());
    const out = await tools[ASK_USER_TOOL_NAME].execute({
      question: "选一个？",
      options: ["a", "b", "c", "d", "e", "f", "g"],
    });
    assert.equal(out.success, false);
    assert.equal(pendingAskCount(), 0);
  });

  it("无 sessionId 时直接报错不挂起", async () => {
    const tools = makeAskUserTools({ userId: "u", dataDir: "/tmp" } as unknown as ToolContext);
    const out = await tools[ASK_USER_TOOL_NAME].execute({ question: "q", options: ["a", "b"] });
    assert.equal(out.success, false);
    assert.equal(pendingAskCount(), 0);
  });

  it("超时后以 timed_out:true 自动续跑", async () => {
    const tools = makeAskUserTools(makeCtx(), { timeoutMs: 30 });
    const out = await tools[ASK_USER_TOOL_NAME].execute({ question: "选？", options: ["a", "b"] });
    assert.equal(out.success, true);
    assert.equal((out.data as { timed_out: boolean }).timed_out, true);
    assert.equal(pendingAskCount(), 0);
  });

  it("abort 触发 reject 并清理 map", async () => {
    const controller = new AbortController();
    const tools = makeAskUserTools(makeCtx("u-ab", "s-ab", controller.signal));
    const p = tools[ASK_USER_TOOL_NAME].execute({ question: "选？", options: ["a", "b"] });
    // 让 execute 先注册挂起
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(pendingAskCount(), 1);
    controller.abort();
    await assert.rejects(p, /aborted/);
    assert.equal(pendingAskCount(), 0);
  });

  it("未知 ask_id 返回 not-found（幂等：第二次提交无挂起）", async () => {
    const tools = makeAskUserTools(makeCtx());
    const p = tools[ASK_USER_TOOL_NAME].execute({ question: "选？", options: ["a", "b"] });
    const pending = getPendingAskForSession("u-ask", "s-ask");
    assert.ok(pending);
    assert.equal(resolveAskResponse("u-ask", "s-ask", pending.ask_id, {}), true);
    assert.equal(resolveAskResponse("u-ask", "s-ask", pending.ask_id, {}), "not-found");
    assert.equal(resolveAskResponse("u-ask", "s-ask", "m_nope", {}), "not-found");
    await p;
  });

  it("toModelOutput：timed_out 指示自动选最优", async () => {
    const tools = makeAskUserTools(makeCtx(), { timeoutMs: 20 });
    const def = tools[ASK_USER_TOOL_NAME];
    const out = await def.execute({ question: "选？", options: ["a", "b"] });
    const text = await def.toModelOutput!({ output: out });
    assert.equal(text.type, "text");
    assert.ok(text.value.includes("timed_out"));
  });

  it("工具元数据：readOnly 且描述含使用指引", () => {
    const tools = makeAskUserTools(makeCtx());
    const def = tools[ASK_USER_TOOL_NAME];
    assert.equal(def.readOnly, true);
    assert.ok(def.description.includes("ask_user") || def.description.includes("timed_out"));
    assert.ok(def.description.includes("必须调用 ask_user"), "描述应为硬规则");
    assert.ok(def.description.includes("禁止在正文里列选项"), "描述应禁止纯文本提问");
    assert.ok(def.description.includes("至少其一为真"), "描述应点名 options/自由文本至少其一（空卡教训）");
  });

  it("timeout_mode 缺省为 short：短超时照常超时", async () => {
    const tools = makeAskUserTools(makeCtx(), { timeoutMs: 30 });
    const out = await tools[ASK_USER_TOOL_NAME].execute({ question: "选？", options: ["a", "b"] });
    assert.equal((out.data as { timed_out: boolean }).timed_out, true);
    assert.equal(pendingAskCount(), 0);
  });

  it("timeout_mode:none 永不超时：超过注入超时仍挂起，回答后成功", async () => {
    const tools = makeAskUserTools(makeCtx(), { timeoutMs: 30 });
    const p = tools[ASK_USER_TOOL_NAME].execute({
      question: "Q1？",
      options: ["a", "b"],
      timeout_mode: "none",
    });
    // 超过注入的 30ms 超时：若 timer 照设，此处已 timed_out 结算。
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(pendingAskCount(), 1);
    const pending = getPendingAskForSession("u-ask", "s-ask");
    assert.ok(pending);
    assert.equal((pending as { timeout_mode?: string }).timeout_mode, "none");
    resolveAskResponse("u-ask", "s-ask", pending.ask_id, { selected_options: ["a"] });
    const out = await p;
    assert.equal(out.success, true);
    assert.equal((out.data as { timed_out: boolean }).timed_out, false);
    assert.deepEqual((out.data as { selected_options: string[] }).selected_options, ["a"]);
    assert.equal(pendingAskCount(), 0);
  });

  it("timeout_mode:none 下 abort 照常 reject 并清理", async () => {
    const controller = new AbortController();
    const tools = makeAskUserTools(makeCtx("u-ab2", "s-ab2", controller.signal), { timeoutMs: 30 });
    const p = tools[ASK_USER_TOOL_NAME].execute({
      question: "Q1？",
      options: ["a", "b"],
      timeout_mode: "none",
    });
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(pendingAskCount(), 1);
    controller.abort();
    await assert.rejects(p, /aborted/);
    assert.equal(pendingAskCount(), 0);
  });

  it("工具描述声明 timeout_mode 语义（short 时长 / none 永不超时）", async () => {
    const tools = makeAskUserTools(makeCtx());
    const def = tools[ASK_USER_TOOL_NAME];
    assert.ok(def.description.includes("timeout_mode"), "描述应声明 timeout_mode");
    assert.ok(def.description.includes("none"), "描述应说明 none 永不超时");
  });

  it("AskUser 确认整篇重写：只对已有可写 note 目标置 rewriteApprovedByUser，否定回答不置位", async () => {
    const userId = "u-ask-rewrite";
    const sessionId = "s-ask-rewrite";
    const wiring: NoteToolWiring = {
      service: {} as NoteToolWiring["service"],
      target: {
        kind: "existing",
        nodeId: "n1",
        noteUid: "00000000-0000-4000-8000-000000000001",
        revision: "r1",
        source: "page",
        intent: "append",
        readOnly: false,
        requestId: "00000000-0000-4000-8000-000000000002",
      },
      requestId: "00000000-0000-4000-8000-000000000002",
      readState: createNoteTurnReadState(),
    };
    const ctx: ToolContext = { ...makeCtx(userId, sessionId), noteTools: wiring };
    const tools = makeAskUserTools(ctx);

    // 否定回答：不授权
    const p1 = tools[ASK_USER_TOOL_NAME].execute({
      question: "整篇重写会覆盖当前笔记的全部正文，是否确认？",
      options: ["确认，按上述方式重写并覆盖全文", "暂不覆盖，先保留原文"],
    });
    const pending1 = getPendingAskForSession(userId, sessionId);
    assert.ok(pending1);
    resolveAskResponse(userId, sessionId, pending1.ask_id, { selected_options: ["暂不覆盖，先保留原文"] });
    await p1;
    assert.equal(wiring.readState.rewriteApprovedByUser, false);

    // 肯定回答：授权
    const p2 = tools[ASK_USER_TOOL_NAME].execute({
      question: "整篇重写会覆盖当前笔记的全部正文，是否确认？",
      options: ["确认，按上述方式重写并覆盖全文", "暂不覆盖，先保留原文"],
    });
    const pending2 = getPendingAskForSession(userId, sessionId);
    assert.ok(pending2);
    resolveAskResponse(userId, sessionId, pending2.ask_id, { selected_options: ["确认，按上述方式重写并覆盖全文"] });
    await p2;
    assert.equal(wiring.readState.rewriteApprovedByUser, true);
  });
});
