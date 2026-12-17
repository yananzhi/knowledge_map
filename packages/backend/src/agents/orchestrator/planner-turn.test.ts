/**
 * planner-turn.test.ts — planner system prompt A1+B2 约束单测 + planner turn 运行时错误传播单测。
 *
 * A1：plan 阶段 prompt 必须强约束 page-gen 子任务必填 parentId/nodeId/htmlFilename + 依赖排序。
 * B2：plan 阶段 prompt 必须要求为同批 page-gen 定统一 styleSpec 风格规格。
 * review 阶段不应含这些约束（review 只看报告决策，不写 spec）。
 *
 * 运行时错误传播（BUG 修复）：
 * runPlannerTurn 的 catch 块曾吞掉 LLM 错误（authorization failed / 429 等），返回
 * dispatchTriggered:false 的伪正常结果，导致 orchestrator 走正常流程结束但 batch.status
 * 永远停在 "planning"、root.status 停在 "running"（批次卡死假象）。修复后 runPlannerTurn
 * 应 re-throw，让 orchestrator 的 catch 块标 batch=failed + 发 batch_done status=failed。
 */

import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import fse from "fs-extra";
import { buildPlannerSystemPrompt, runPlannerTurn } from "./planner-turn.js";
import { createBatchRecord } from "./orchestrator.js";
import { TaskBatchService } from "../../services/task-batch-service.js";
import { createMockModel } from "../mock-llm.js";
import { rootSpan } from "../trace.js";
import { removeDirWithRetry } from "../../_test-utils.js";
import type { OrchestrationToolContext } from "./types.js";
import type { LLMConfig } from "../../services/llm/llm.js";
import type { LanguageModelV3 } from "@ai-sdk/provider";
import type { TraceSpanContext } from "../trace.js";

const TEST_DIR = path.join(process.cwd(), `data-test-planner-turn-${process.pid}-${Date.now()}`);

const MOCK_LLM_CONFIG: LLMConfig = {
  protocol: "openai",
  provider: "mock",
  model: "mock-model",
  api_key: "mock-key",
  base_url: "http://mock",
  max_tokens: 4096,
};

/** 构造最小 toolCtx（runPlannerTurn 用，streamText 抛错时工具 execute 不会被调） */
function makeToolCtx(model: LanguageModelV3, traceId: string): {
  ctx: OrchestrationToolContext;
  parentSpan: TraceSpanContext;
} {
  const parentSpan = rootSpan(traceId, "test-batch");
  const ctx: OrchestrationToolContext = {
    userId: "u-test",
    dataDir: TEST_DIR,
    batchId: "test-batch",
    model,
    llmConfig: MOCK_LLM_CONFIG,
    llmConfigMeta: {
      protocol: MOCK_LLM_CONFIG.protocol,
      model: MOCK_LLM_CONFIG.model,
      baseUrl: MOCK_LLM_CONFIG.base_url,
    },
    parentTraceCtx: parentSpan,
  };
  return { ctx, parentSpan };
}

describe("planner-turn system prompt (A1+B2)", () => {
  const planPrompt = buildPlannerSystemPrompt("plan");
  const reviewPrompt = buildPlannerSystemPrompt("review");

  it("主 Agent 任务需要明确工具验证、依赖以及删除确认边界", () => {
    assert.ok(planPrompt.includes("main-agent"));
    assert.ok(planPrompt.includes("constraints.verification"));
    assert.ok(planPrompt.includes("delete_node"));
    assert.ok(planPrompt.includes("force"));
  });

  it("Review 必须把 capability_missing 当作不可重试失败并保留给后续处理", () => {
    assert.match(reviewPrompt, /capability_missing/);
    assert.match(reviewPrompt, /不得.*重试|不可重试/);
    assert.match(reviewPrompt, /主 Agent|用户/);
  });

  it("A1: plan 阶段 prompt 含 page-gen 必填字段 parentId/nodeId", () => {
    assert.ok(planPrompt.includes("page-gen"), "应含 page-gen");
    assert.ok(planPrompt.includes("parentId"), "应含 parentId");
    assert.ok(planPrompt.includes("nodeId"), "应含 nodeId");
    assert.ok(planPrompt.includes("htmlFilename"), "应含 htmlFilename");
    assert.ok(planPrompt.includes("直接拒绝") || planPrompt.includes("直接标 failed"), "应说明缺字段会被拒绝/failed");
  });

  it("A1: plan 阶段 prompt 含 node-id 格式约束（kebab-case，禁大写）", () => {
    assert.ok(planPrompt.includes("小写"), "应要求小写");
    assert.ok(planPrompt.includes("kebab-case"), "应提 kebab-case");
    assert.ok(planPrompt.includes("禁大写") || planPrompt.includes("不要用大写"), "应禁大写");
  });

  it("A3: plan 阶段 prompt 含 dependsOn 依赖排序说明", () => {
    assert.ok(planPrompt.includes("dependsOn"), "应含 dependsOn");
    assert.ok(planPrompt.includes("主页") || planPrompt.includes("主页面"), "应说明主页面/子页层级");
  });

  it("B2: plan 阶段 prompt 含 styleSpec 风格规格要求", () => {
    assert.ok(planPrompt.includes("styleSpec"), "应含 styleSpec");
    assert.ok(planPrompt.includes("风格"), "应含风格要求");
    assert.ok(planPrompt.includes("配色") || planPrompt.includes("配色方案"), "应提配色");
  });

  it("B3: plan 阶段 prompt 含 styleReferenceNodeId 参考页面提示", () => {
    assert.ok(planPrompt.includes("styleReferenceNodeId"), "应含 styleReferenceNodeId");
    assert.ok(planPrompt.includes("get_node"), "应提示用 get_node 读基准");
  });

  it("review 阶段 prompt 不含 page-gen 必填字段约束（避免污染 review 决策）", () => {
    // review 阶段只看报告决策，不应塞 page-gen 字段约束（pageGenConstraints 仅 plan 阶段注入）
    assert.ok(!reviewPrompt.includes("必填字段"), "review 阶段不应含必填字段约束");
    assert.ok(!reviewPrompt.includes("styleSpec"), "review 阶段不应含 styleSpec");
    // 但基础工具说明仍应有
    assert.ok(reviewPrompt.includes("finalize_batch"), "review 阶段应含 finalize_batch");
    assert.ok(reviewPrompt.includes("read_subtask_result"), "review 阶段应含 read_subtask_result");
  });

  // ===========================================================================
  // D1：题页难度分册（「批量出题偏简单」的修复处）
  //
  // 修复前：planner 只被要求填 constraints.node_type，题页难度无人负责——
  // 子 agent 拿不到难度信号就出最简单那几道。现在：约束字段 + 默认四页分册都写进 plan prompt。
  // ===========================================================================

  it("D1: plan prompt 要求题页填 constraints.difficulty 四档", () => {
    assert.ok(planPrompt.includes("constraints.difficulty"), "应要求填 constraints.difficulty");
    for (const level of ["basic", "intermediate", "advanced", "challenge"]) {
      assert.ok(planPrompt.includes(`"${level}"`), `难度档应列出 ${level}`);
    }
    assert.ok(
      planPrompt.includes("题页必填"),
      "应写明题页必填 difficulty（介绍页留空）",
    );
  });

  it("D1: plan prompt 写明默认四页分册（没提难度就拆四页，不合并成一页）", () => {
    assert.match(planPrompt, /默认四页递进/, "应写明默认四页递进");
    assert.match(planPrompt, /完全没提难度/, "应覆盖「用户没提难度」这一默认情形");
    for (const suffix of ["-exercise-basic", "-exercise-intermediate", "-exercise-advanced", "-exercise-challenge"]) {
      assert.ok(planPrompt.includes(suffix), `应给出四页 node_id 命名 ${suffix}`);
    }
    assert.match(planPrompt, /难度逐页递增/, "应说明逐页递增");
    assert.match(planPrompt, /不要合并成一页/, "应禁止把练习压成一页");
    assert.match(planPrompt, /偏简单/, "应点名「出的题偏简单」这个失败模式");
  });

  it("D1: plan prompt 提示把 ask_user 选到的难度经 user_request 传下来", () => {
    assert.match(planPrompt, /难度=中等/, "应示范 user_request 里带难度的写法");
  });

  it("D1: review 阶段不含难度分册约束（不污染审核决策）", () => {
    assert.ok(!reviewPrompt.includes("constraints.difficulty"), "review 阶段不应含难度约束");
    assert.ok(!reviewPrompt.includes("默认四页递进"), "review 阶段不应含分册规划");
  });
});

// ===========================================================================
// BUG 修复：planner turn LLM 失败必须 re-throw（不能吞异常返回伪正常结果）
//
// 根因：runPlannerTurn 的 catch 块曾吞掉所有异常（authorization failed / 429 / 网络错误），
// 返回 { dispatchTriggered: false, ... } 的伪正常结果。orchestrator 收到这个结果后
// 走正常流程（Phase 4），发 batch_done status=planning，但 batch.status/root.status
// 永远停在初始值（planning/running），批次卡死假象。trace 里能看到 planner_turn_end
// status=failed + orchestrator_end status=planning（而非 failed），就是这个 bug 的指纹。
//
// 修复：catch 块 re-throw，让 orchestrator 的 catch 块（orchestrator.ts:550）标
// batch=failed + 发 batch_done status=failed。
// ===========================================================================

describe("planner-turn 运行时错误传播 (BUG 修复)", () => {
  beforeEach(async () => { await removeDirWithRetry(TEST_DIR); });
  afterEach(async () => { await removeDirWithRetry(TEST_DIR); });

  it("BUG: planner turn LLM authorization failed 时应抛出异常（不能吞异常返回伪正常结果）", async () => {
    // mock model 的 doStream 直接抛 auth error（模拟 127.0.0.1:11434 本地代理授权失败）
    const model = createMockModel({
      error: { type: "auth_error", message: "authorization failed" },
    });
    const { ctx, parentSpan } = makeToolCtx(model, "t_test_auth_fail");

    // 期望：runPlannerTurn 抛出异常（携带 authorization failed 信息）
    // 修复前：catch 块吞异常，返回 { dispatchTriggered: false }，测试失败
    await assert.rejects(
      () => runPlannerTurn("plan", ctx, model, parentSpan, "测试请求"),
      (err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        assert.ok(
          msg.includes("authorization failed"),
          `异常信息应含 authorization failed，实际: ${msg}`,
        );
        return true;
      },
    );
  });

  it("BUG: planner turn LLM 429 rate_limit 时应抛出异常", async () => {
    const model = createMockModel({
      error: { type: "rate_limit", message: "rate limit exceeded (429)" },
    });
    const { ctx, parentSpan } = makeToolCtx(model, "t_test_429");

    await assert.rejects(
      () => runPlannerTurn("plan", ctx, model, parentSpan, "测试请求"),
      (err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        assert.ok(
          msg.includes("rate limit"),
          `异常信息应含 rate limit，实际: ${msg}`,
        );
        return true;
      },
    );
  });

  it("BUG: review 阶段 LLM 失败也应抛出异常（review turn 失败同样要标 batch=failed）", async () => {
    const model = createMockModel({
      error: { type: "provider_error", message: "upstream connection reset" },
    });
    const { ctx, parentSpan } = makeToolCtx(model, "t_test_review_fail");

    await assert.rejects(
      () => runPlannerTurn("review", ctx, model, parentSpan, "审核子任务"),
      (err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        assert.ok(
          msg.includes("connection reset"),
          `异常信息应含 connection reset，实际: ${msg}`,
        );
        return true;
      },
    );
  });

  it("finalize_batch 成功后立刻结束 turn，不再请求 transcript 外的模型轮次", async () => {
    const { batchId } = await createBatchRecord({
      userId: "u-test",
      dataDir: TEST_DIR,
      userRequest: "结束测试批次",
      parentSessionId: "session-test",
      traceId: "t_test_finalize_stop",
    });
    const taskService = new TaskBatchService(TEST_DIR);
    const batch = await taskService.readBatch("u-test", batchId);
    batch.status = "reviewing";
    await taskService.writeBatch("u-test", batch);

    const model = createMockModel({
      multiRound: [{ toolCalls: [{ toolName: "finalize_batch", args: {} }] }],
      strictReplay: true,
    });
    const { ctx, parentSpan } = makeToolCtx(model, "t_test_finalize_stop");
    ctx.batchId = batchId;
    ctx.model = model;

    const result = await runPlannerTurn("review", ctx, model, parentSpan, "审核后结束");
    assert.equal(result.finalizeTriggered, true);
    assert.equal(result.stepCount, 1);
    assert.equal((await taskService.readBatch("u-test", batchId)).status, "completed");
  });
});

describe("planner-turn 对话历史注入（学习场景上下文）", () => {
  it("无历史时提示词即原请求（向后兼容）", async () => {
    const { buildPlanUserPrompt } = await import("./planner-turn.js");
    assert.equal(buildPlanUserPrompt("生成 3 个页面", []), "生成 3 个页面");
  });

  it("有历史时原请求置顶、历史按序附后（带角色）", async () => {
    const { buildPlanUserPrompt } = await import("./planner-turn.js");
    const out = buildPlanUserPrompt("把页面都列出来吧", [
      { role: "user", content: "我想学习一下圆" },
      { role: "assistant", content: "好，计划已建好" },
    ]);
    assert.ok(out.startsWith("把页面都列出来吧"), "原请求置顶");
    assert.ok(out.includes("我想学习一下圆"), "含用户历史");
    assert.ok(out.includes("好，计划已建好"), "含助手历史");
    assert.ok(out.indexOf("把页面都列出来吧") < out.indexOf("我想学习一下圆"), "请求在前历史在后");
  });

  it("超长历史截断最早消息并标记（保最新）", async () => {
    const { buildPlanUserPrompt } = await import("./planner-turn.js");
    const history = Array.from({ length: 10 }, (_, i) => ({
      role: i % 2 === 0 ? "user" : "assistant",
      content: `消息${i}-${"x".repeat(20000)}`,
    }));
    const out = buildPlanUserPrompt("req", history);
    assert.ok(out.includes("已省略"), "应标记省略");
    assert.ok(out.includes("消息9-"), "最新消息保留");
    assert.ok(!out.includes("消息0-"), "最早消息被截");
  });
});

describe("planner-turn 可信父节（E-plumbing）", () => {
  it("物理精讲允许在选中节点下创建知识点及其子页面", async () => {
    const { buildPlannerSystemPrompt } = await import("./planner-turn.js");
    const out = buildPlannerSystemPrompt("plan", {
      parentNodeId: "physics",
      skillSnapshot: { version: 1, always: "", manifest: [], manifestVersion: "test", inherited: [{ name: "physics-station-teaching", instructions: "精讲" }] },
    });
    assert.ok(out.includes("允许在该知识点下创建精讲子页面"));
    assert.ok(!out.includes("所有 page-gen 子任务的 inputs.parentId 一律填它"));
  });
  it("有 parentNodeId → 可信父节（含节点 id + 禁自建 hub）", async () => {
    const { buildPlannerSystemPrompt } = await import("./planner-turn.js");
    const out = buildPlannerSystemPrompt("plan", { parentNodeId: "math-quadratic-equation" });
    assert.ok(out.includes("math-quadratic-equation"), "应含可信父 id");
    assert.ok(out.includes("禁止自建父 hub"), "应禁自建 hub");
    assert.ok(out.includes("已存在，可信"), "应声明可信");
  });

  it("无 parentNodeId → 无可信父节（旧路字节不变）", async () => {
    const { buildPlannerSystemPrompt } = await import("./planner-turn.js");
    const out = buildPlannerSystemPrompt("plan", { existingRootIds: ["math"] });
    assert.ok(!out.includes("禁止自建父 hub"), "旧路不得出现可信父节");
    assert.ok(!out.includes("用户选中的挂载父节点"), "旧路不得出现选中节");
  });

  it("review 阶段不受可信父节污染", async () => {
    const { buildPlannerSystemPrompt } = await import("./planner-turn.js");
    const out = buildPlannerSystemPrompt("review", { parentNodeId: "math-quadratic-equation" });
    assert.ok(!out.includes("用户选中的挂载父节点"), "review 不塞 page-gen 约束");
  });
});
