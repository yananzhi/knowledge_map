/**
 * b4-isolation-review.test.ts — Phase6 重写（原 B4 路由/互斥侧评审）。
 *
 * 旧 batchMode 早返分支已删，互斥关系不复存在。本文件锁定新形状：
 * - agent-flow 无 batchMode 早返（源码无 if (input.batchMode)）
 * - 生产路由无 batchMode/guidedLearning 接线（恒 skillBatch: true）
 * - shared batch_mode 字段已删（仅注释可变 → 现字段定义行消失）
 * - 旧双 true 组合改走 Skill 主循环（行为级证明）
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fse from "fs-extra";
import path from "node:path";
import { executeAgentFlow, type AgentFlowInput } from "../agents/agent-flow.js";
import { createMockModel } from "../agents/mock-llm.js";
import { TestContext } from "../agents/test-context.js";
import { removeDirWithRetry } from "../_test-utils.js";
import type { SSEEvent } from "@knowledge-world/shared";

const TEST_DIR = path.join(process.cwd(), `data-test-b4-routes-${process.pid}`);
const routeSrcPath = path.join(process.cwd(), "src", "routes", "chat-send-routes.ts");
const flowSrcPath = path.join(process.cwd(), "src", "agents", "agent-flow.ts");
const configSchemaPath = path.join(process.cwd(), "..", "shared", "src", "schemas", "config.ts");

describe("B4-review (Phase6): 旧早返与互斥已删除", () => {
  it("agent-flow 源码无 batchMode 早返", async () => {
    const src = await fse.readFile(flowSrcPath, "utf8");
    assert.ok(!src.includes("if (input.batchMode)"), "早返分支应删除");
    assert.ok(!src.includes("batchMode?:"), "AgentFlowInput.batchMode 字段应删除");
  });
});

describe("B4-review (Phase6): 路由接线与字段定义", () => {
  it("生产路由 skillBatch 常开且无旧开关接线", async () => {
    const src = await fse.readFile(routeSrcPath, "utf8");
    assert.ok(src.includes("skillBatch: true"), "生产路由应硬编码 skillBatch: true");
    assert.ok(!src.includes("async function resolveBatchMode"), "resolveBatchMode 应删除");
    assert.ok(!src.includes("async function resolveGuidedLearning"), "resolveGuidedLearning 应删除");
    assert.ok(!src.includes("batchMode: await"), "batchMode 接线应删除");
    assert.ok(!src.includes("guidedLearning: await"), "guidedLearning 接线应删除");
  });

  it("shared batch_mode/guided_learning 字段定义已删", async () => {
    const src = await fse.readFile(configSchemaPath, "utf8");
    assert.ok(!src.includes("batch_mode: z.boolean()"), "batch_mode 字段应删除");
    assert.ok(!src.includes("guided_learning: z.boolean()"), "guided_learning 字段应删除");
    assert.ok(src.includes("Phase6"), "应留 Phase6 删除史注释");
  });
});

describe("B4-review (Phase6 行为): 纯 skillBatch 走主循环（旧双 true 组合无旧分支可走）", () => {
  beforeEach(async () => { await removeDirWithRetry(TEST_DIR); });
  afterEach(async () => { await removeDirWithRetry(TEST_DIR); });

  it("skillBatch:true + mock 文本 → 主循环 done，无旧分支", async () => {
    const ctx = new TestContext(TEST_DIR);
    await ctx.mapService.initUser("u-b4", [{ id: "math", label: "数学" }]);
    const model = createMockModel({ text: "普通的 skill 路回复" });
    const input = {
      userId: "u-b4", userMessage: "批量探索", dataDir: TEST_DIR,
      llmConfig: {
        protocol: "openai", provider: "mock", model: "mock-model",
        api_key: "test-key", base_url: "http://localhost",
      },
      modelOverride: model as never,
      skillBatch: true,
    } satisfies AgentFlowInput;
    const events: SSEEvent[] = [];
    for await (const e of executeAgentFlow(input)) events.push(e);
    assert.ok(events.some((e) => e.type === "done"), "主循环应有 done 事件");
  });
});
