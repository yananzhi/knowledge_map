import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { tool as aiTool, zodSchema } from "ai";
import { z } from "zod";
import type { LanguageModelV3 } from "@ai-sdk/provider";
import { createMockModel } from "../mock-llm.js";
import { removeDirWithRetry } from "../../_test-utils.js";
import type { SubAgentSpec, SubAgentRunInput } from "./types.js";
import type { TraceSpanContext } from "../trace.js";
import { runSubAgentLoop } from "./runner.js";
import { currentSpan } from "../trace-span-als.js";
import { rootSpan, generateTraceId } from "../trace.js";
import { readTraceLog } from "../trace.js";

/**
 * S2 SubAgentRunner 核心循环测试。用 createMockModel 造 stub LLM，
 * 不依赖真实 LLM（那是 S3/S4 收编后 test-real 的事）。
 * 验证：隔离/计时/raw-log/trace 嵌套/onTiming/thinking/异常路径。
 */

const TEST_DIR = path.join(process.cwd(), "data-test-subagent-runner");
const USER_ID = "user1";

// stub 工具：echo，记录被调用
const echoSchema = z.object({ msg: z.string() });

function buildEchoTools(callLog: { toolName: string; args: unknown }[]) {
  return {
    echo: aiTool({
      description: "echo back the input",
      inputSchema: zodSchema(echoSchema),
      execute: async (args: z.infer<typeof echoSchema>) => {
        callLog.push({ toolName: "echo", args });
        return `echo: ${args.msg}`;
      },
    }),
  };
}

// stub spec：echo，只读，不嵌套
function buildEchoSpec(opts?: Partial<SubAgentSpec>): SubAgentSpec {
  return {
    type: "explore",
    buildSystemPrompt: () => "you are an echo sub-agent",
    buildTools: () => ({}),
    maxSteps: 3,
    allowNesting: false,
    thinkingMode: "disabled",
    readOnly: true,
    ...opts,
  };
}

// stub input
function buildInput(overrides?: Partial<SubAgentRunInput>): SubAgentRunInput {
  return {
    taskId: "task-1",
    type: "explore",
    description: "echo hello",
    inputs: {},
    ctx: { userId: USER_ID, dataDir: TEST_DIR },
    model: createMockModel({ text: "done" }),
    ...overrides,
  };
}

describe("SubAgentRunner runSubAgentLoop (S2)", () => {
  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });
  afterEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  it("T2: stub LLM 直接返回文本，1 步完成 → completed", async () => {
    const model = createMockModel({ text: "hello world" });
    const spec = buildEchoSpec();
    const result = await runSubAgentLoop(buildInput({ model }), spec);
    assert.equal(result.status, "completed");
    assert.equal(result.report, "hello world");
    assert.equal(result.metrics.steps, 1);
  });

  it("T3: stub LLM 调一次工具再结束 → toolCalls 收集 + steps=2", async () => {
    const callLog: { toolName: string; args: unknown }[] = [];
    const model = createMockModel({
      multiRound: [
        { toolCalls: [{ toolName: "echo", args: { msg: "hi" } }] },
        { text: "done after tool" },
      ],
    });
    const spec = buildEchoSpec({
      buildTools: () => buildEchoTools(callLog),
    });
    const result = await runSubAgentLoop(buildInput({ model }), spec);
    assert.equal(result.status, "completed");
    assert.equal(result.report, "done after tool");
    assert.equal(result.metrics.steps, 2);
    assert.equal(callLog.length, 1);
    assert.equal(callLog[0].toolName, "echo");
  });

  it("T4: 连续调工具 → steps 受 maxSteps 约束", async () => {
    const callLog: { toolName: string; args: unknown }[] = [];
    // 给 5 轮 toolCalls，但 maxSteps=2，stepCountIs 应在 2 步后停止
    const model = createMockModel({
      multiRound: [
        { toolCalls: [{ toolName: "echo", args: { msg: "r1" } }] },
        { toolCalls: [{ toolName: "echo", args: { msg: "r2" } }] },
        { toolCalls: [{ toolName: "echo", args: { msg: "r3" } }] },
        { toolCalls: [{ toolName: "echo", args: { msg: "r4" } }] },
        { toolCalls: [{ toolName: "echo", args: { msg: "r5" } }] },
      ],
    });
    const spec = buildEchoSpec({
      maxSteps: 2,
      buildTools: () => buildEchoTools(callLog),
    });
    const result = await runSubAgentLoop(buildInput({ model }), spec);
    // 步数应受 maxSteps=2 约束（不会跑到 5）
    assert.ok(result.metrics.steps <= 2 + 1, `steps=${result.metrics.steps} 应受 maxSteps=2 约束`);
    assert.ok(callLog.length >= 1, "至少调了一次工具");
  });

  it("T5: 隔离 — runner 内 currentSpan 是子 span，runner 外不是", async () => {
    const model = createMockModel({ text: "done" });
    const spec = buildEchoSpec();
    let spanInside: TraceSpanContext | undefined;
    // 在 onTiming 回调里取 currentSpan（回调在 runSpan 内执行）
    const input = buildInput({
      model,
      onTiming: () => { spanInside = currentSpan(); },
    });
    await runSubAgentLoop(input, spec);
    assert.ok(spanInside, "runner 内应能取到子 span");
    assert.match(spanInside!.spanId, /^s_/);
    // runner 外 currentSpan 应为 undefined（未在 runSpan 内）
    assert.equal(currentSpan(), undefined);
  });

  it("T6: parentTraceCtx 传入 → trace 记录含 parent_span_id + depth=父+1", async () => {
    const model = createMockModel({ text: "done" });
    const spec = buildEchoSpec();
    const parentSpan = rootSpan(generateTraceId(), "parent-task");
    const input = buildInput({
      model,
      ctx: { userId: USER_ID, dataDir: TEST_DIR, parentTraceCtx: parentSpan },
    });
    await runSubAgentLoop(input, spec);
    // 读 trace 文件，断言有 subagent_start 含 parent_span_id=parentSpan.spanId, depth=1
    const records = await readTraceLog(TEST_DIR, USER_ID, parentSpan.traceId);
    const startRec = records.find(r => r.event === "subagent_start");
    assert.ok(startRec, "应有 subagent_start 事件");
    assert.equal(startRec.parent_span_id, parentSpan.spanId);
    assert.equal(startRec.depth, 1);
    assert.equal(startRec.task_id, "task-1");
  });

  it("T7: rawLog 传入 → llm-raw-log 文件写入", async () => {
    const model = createMockModel({ text: "raw test" });
    const spec = buildEchoSpec({ callType: "SUBAGENT_EXPLORE" });
    const input = buildInput({
      model,
      rawLog: { sessionId: "sess-1", sessionTitle: "test session", traceId: "t-raw-1" },
      llmConfigMeta: { protocol: "openai", model: "mock-model", baseUrl: "http://mock" },
    });
    await runSubAgentLoop(input, spec);
    // raw-log 文件应在 data-test/raw-logs/sess-1-*.log
    const fs = await import("node:fs/promises");
    const rawDir = path.join(TEST_DIR, USER_ID, "llm-raw-logs");
    const files = await fs.readdir(rawDir);
    const logFile = files.find(f => f.startsWith("sess-1"));
    assert.ok(logFile, `raw-log 文件应存在，实际: ${files.join(",")}`);
    const content = await fs.readFile(path.join(rawDir, logFile!), "utf-8");
    assert.ok(content.includes("SUBAGENT_EXPLORE"), "raw-log 应含 callType=SUBAGENT_EXPLORE");
    assert.ok(content.includes("trace: t-raw-1"), "raw-log 应含 traceId");
  });

  it("T8: model 抛错 → catch → onTiming 仍回调 + status=failed", async () => {
    const model = createMockModel({ error: { type: "provider_error", message: "boom" } });
    const spec = buildEchoSpec();
    let timingCalled = false;
    const input = buildInput({
      model,
      onTiming: () => { timingCalled = true; },
    });
    const result = await runSubAgentLoop(input, spec);
    assert.equal(result.status, "failed");
    assert.ok(result.report.includes("子代理执行失败"), `report 应含失败信息，实际: ${result.report}`);
    assert.ok(timingCalled, "异常路径 onTiming 仍应回调");
  });

  it("T9: thinkingMode=disabled + protocol≠anthropic → streamText 收到 providerOptions.anthropic.thinking", async () => {
    let receivedOptions: Record<string, unknown> = {};
    const model = createMockModel({
      text: "thinking test",
      onCallOptions: (opts) => { receivedOptions = opts; },
    });
    const spec = buildEchoSpec({ thinkingMode: "disabled" });
    // 非 anthropic 协议 → 走 providerOptions.anthropic.thinking 分支（会透传到 model）
    const input = buildInput({
      model,
      llmConfigMeta: { protocol: "openai", model: "mock", baseUrl: "http://mock" },
    });
    await runSubAgentLoop(input, spec);
    const po = receivedOptions.providerOptions as { anthropic?: { thinking?: { type?: string } } } | undefined;
    assert.ok(po?.anthropic?.thinking, "应收到 providerOptions.anthropic.thinking");
    assert.equal(po.anthropic.thinking.type, "disabled");
    // 注：anthropic 协议的 experimental_thinking 顶层分支由真实 LLM 测试（S3/S4）覆盖，
    // AI SDK 会消费该顶层参数不透传给 model，mock 测不到
  });

  it("T10: onTiming.toolName = spec.toolNameForTiming", async () => {
    const model = createMockModel({ text: "done" });
    const spec = buildEchoSpec({ toolNameForTiming: "custom_tool_name" });
    let receivedToolName: string | undefined;
    const input = buildInput({
      model,
      onTiming: (b) => { receivedToolName = b.toolName; },
    });
    await runSubAgentLoop(input, spec);
    assert.equal(receivedToolName, "custom_tool_name");
  });

  it("T1 回归: resultParser 自定义 → 产出自定义 result", async () => {
    const model = createMockModel({ text: "审核通过" });
    const spec = buildEchoSpec({
      type: "review",
      resultParser: ({ text }) => ({
        status: "completed",
        report: text,
        artifacts: { updatedNodeIds: ["node-x"], files: ["page.html"] },
        metrics: { steps: 1, durationMs: 0, tokens: { inputTokens: 1, outputTokens: 2 } },
      }),
    });
    const result = await runSubAgentLoop(buildInput({ model, type: "review" }), spec);
    assert.equal(result.status, "completed");
    assert.deepEqual(result.artifacts.updatedNodeIds, ["node-x"]);
    assert.deepEqual(result.artifacts.files, ["page.html"]);
    assert.equal(result.metrics.tokens?.inputTokens, 1);
  });
});
