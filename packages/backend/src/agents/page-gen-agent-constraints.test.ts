/**
 * page-gen-agent-constraints.test.ts — `constraints` 从 spec 到 page-gen 的**通道**金标。
 *
 * 真机事故取证（2026-10-05，`v5d-prebuild-ladder-real.test.ts` 跑出）：
 *   批次 `prebuild-muvbydtk-ho6ffw` 的 spec 里**明明带着** constraints
 *   （review 任务 spec 原样可见 `{node_type: "page:quiz", difficulty: "ladder"}`），
 *   但产出的 quiz 页：
 *     · node.json 的 node_type = `page:intro`（应为 page:quiz）
 *     · 只有 6 道题、单页无分档（页内四档段根本没渲染）
 *
 * 断点定位：page-gen 在 Orchestrator 里走**薄壳** `runPageGenAgent`，不是通用
 * `runSubAgent`。而
 *   · `orchestrator.ts` 调薄壳时只传 parentId/nodeId/task/acceptanceCriteria/taskId/batchId；
 *   · `PageGenAgentInput` 接口**压根没有 constraints 字段**；
 *   · 薄壳构造 SubAgentRunInput 时写死 `inputs: { parentId, nodeId }`。
 * 于是 page-gen 的 buildUserPrompt 看到 `constraints === undefined`：
 *   · `页面类型 node_type：page:intro（调用方未指定）` → create_node 漏传即落 schema 默认值；
 *   · `buildQuizPageSection` 首行 `if (!QUIZ_NODE_TYPES.has(nodeType)) return ""` → **整段题页规范与难度段都没注入**。
 *
 * 也就是说：page-gen 侧的「node_type 由 spec 强制」（page-gen-node-type.test.ts）与
 * 「页内四档梯度」（page-gen-ladder.test.ts）两道修复是对的，但**拿不到值**，等于空转。
 *
 * 金标契约：**薄壳必须把 spec 的 constraints 原样透传给子 agent**。
 * 本层用 mock model 驱动真实薄壳 + 真实 create_node 落盘，不碰真机 LLM。
 */

import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import fse from "fs-extra";
import { runPageGenAgent } from "./page-gen-agent.js";
import { createMockModel } from "./mock-llm.js";
import { TestContext } from "./test-context.js";
import { removeDirWithRetry } from "../_test-utils.js";
import { DIFFICULTY_TIERS, DEFAULT_MIN_QUESTIONS_PER_TIER } from "./skills/quiz/difficulty.js";

const TEST_DIR = path.join(process.cwd(), `data-test-pg-constraints-${process.pid}`);
const USER = "u1";

/**
 * mock model：第 1 轮调 create_node（**故意不传 node_type**，复刻真机漏传），第 2 轮收尾；
 * 同时用 onCallOptions 捕获真实收到的 prompt。
 */
function capturingModel(captured: string[], nodeId: string) {
  return createMockModel({
    onCallOptions: (opts) => {
      for (const p of (opts.prompt ?? []) as Array<{ role?: string; content?: unknown }>) {
        if (p.role !== "user") continue;
        // AI SDK 的 prompt content 可能是字符串，也可能是 parts 数组，两种都要抓
        if (typeof p.content === "string") captured.push(p.content);
        else if (p.content != null) captured.push(JSON.stringify(p.content));
      }
    },
    multiRound: [
      {
        toolCalls: [{
          toolName: "create_node",
          // 注：题页结构契约要求 quiz 正文含 data-q-id（零题会被拒）；本用例测的是 constraints 透传，给合规正文。
          args: { parent_id: "math", node_id: nodeId, label: "页面", html: "<div class='interactive'></div><div class='question' data-q-id='Q1'><p>题</p></div>" },
        }],
      },
      { text: "已完成" },
    ],
  });
}

describe("page-gen 薄壳的 constraints 透传（金标）", () => {
  beforeEach(async () => { await removeDirWithRetry(TEST_DIR); });
  afterEach(async () => { await removeDirWithRetry(TEST_DIR); });

  it("薄壳把 spec 的 node_type 送到 create_node（模型漏传也纠正为 page:quiz）", async () => {
    const ctx = new TestContext(TEST_DIR);
    await ctx.initUser(USER, [{ id: "math", label: "数学" }]);
    const captured: string[] = [];

    await runPageGenAgent({
      userId: USER,
      dataDir: TEST_DIR,
      parentId: "math",
      nodeId: "math-fraction-quiz",
      task: "为概念「分数」生成测验页",
      model: capturingModel(captured, "math-fraction-quiz"),
      selfCheckModeOverride: "off",
      // 这一段就是被丢掉的东西：Orchestrator 从 spec.inputs.constraints 取
      constraints: { node_type: "page:quiz", difficulty: "ladder" },
    } as Parameters<typeof runPageGenAgent>[0]);

    const node = await fse.readJson(path.join(TEST_DIR, USER, "nodes", "math-fraction-quiz", "node.json"));
    assert.equal(node.node_type, "page:quiz",
      "constraints 没送达时 create_node 拿不到 spec 体裁，落回 schema 默认的 page:intro");
  });

  it("薄壳把 difficulty=ladder 送到 user prompt（页内四档段真的渲染）", async () => {
    const ctx = new TestContext(TEST_DIR);
    await ctx.initUser(USER, [{ id: "math", label: "数学" }]);
    const captured: string[] = [];

    await runPageGenAgent({
      userId: USER,
      dataDir: TEST_DIR,
      parentId: "math",
      nodeId: "math-fraction-quiz",
      task: "为概念「分数」生成测验页",
      model: capturingModel(captured, "math-fraction-quiz"),
      selfCheckModeOverride: "off",
      constraints: { node_type: "page:quiz", difficulty: "ladder" },
    } as Parameters<typeof runPageGenAgent>[0]);

    const prompt = captured.join("\n");
    assert.ok(prompt.includes("页内四档梯度"),
      "user prompt 应含页内四档梯度段（缺 difficulty 时 buildQuizPageSection 直接返回空串）");
    assert.ok(prompt.includes(`每档至少 ${DEFAULT_MIN_QUESTIONS_PER_TIER} 题`));
    for (const t of DIFFICULTY_TIERS) {
      assert.ok(prompt.includes(t.pageTitle), `四档总览应含「${t.pageTitle}」`);
    }
    assert.ok(prompt.includes("页面类型 node_type：page:quiz"),
      "user prompt 应显式给出页面体裁，而不是「调用方未指定」");
  });

  it("讲解页不因 constraints 透传而背上题页规范（省 token 的行为不变）", async () => {
    const ctx = new TestContext(TEST_DIR);
    await ctx.initUser(USER, [{ id: "math", label: "数学" }]);
    const captured: string[] = [];

    await runPageGenAgent({
      userId: USER,
      dataDir: TEST_DIR,
      parentId: "math",
      nodeId: "math-fraction-intro",
      task: "为概念「分数」生成讲解页",
      model: capturingModel(captured, "math-fraction-intro"),
      selfCheckModeOverride: "off",
      constraints: { node_type: "page:intro" },
    } as Parameters<typeof runPageGenAgent>[0]);

    const prompt = captured.join("\n");
    assert.ok(!prompt.includes("本页题页规范"), "介绍页不该注入题页规范");
    const node = await fse.readJson(path.join(TEST_DIR, USER, "nodes", "math-fraction-intro", "node.json"));
    assert.equal(node.node_type, "page:intro");
  });

  it("不传 constraints 时保持旧行为（框架不猜体裁，不越权改写）", async () => {
    const ctx = new TestContext(TEST_DIR);
    await ctx.initUser(USER, [{ id: "math", label: "数学" }]);
    const captured: string[] = [];

    await runPageGenAgent({
      userId: USER,
      dataDir: TEST_DIR,
      parentId: "math",
      nodeId: "math-free-page",
      task: "生成一页自由内容",
      model: capturingModel(captured, "math-free-page"),
      selfCheckModeOverride: "off",
    } as Parameters<typeof runPageGenAgent>[0]);

    const node = await fse.readJson(path.join(TEST_DIR, USER, "nodes", "math-free-page", "node.json"));
    assert.equal(node.node_type, "page:intro", "无 constraints 时沿用 schema 默认，不改写");
  });
});
