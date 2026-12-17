/**
 * skill-learning-wiring.test.ts — C1 学习 Skill opt-in 接线（TDD 先行）。
 *
 * C1 只做一件事：skillLearning=true 时把 LEARNING_SKILL 注册到 skillBatch 同源
 * registry，让 run1 的 activate_skill 能解析 learning。不混入新工具
 * （8 学习工具仍走 guidedLearning 旧路径，C2 才懒加载）；缺省关闭零影响。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { createAgentTools } from "./index.js";
import { createSkillRegistry } from "../skills/loader.js";
import { ACTIVATE_SKILL_TOOL_NAME } from "../skills/activate-skill-tool.js";
import { BATCH_SKILL } from "../skills/batch/definition.js";
import { LEARNING_SKILL } from "../skills/learning/definition.js";
import type { LLMConfig } from "../../services/llm/llm.js";
import type { SkillActivation } from "../skills/types.js";

const TEST_DIR = path.join(process.cwd(), `data-test-c1-${process.pid}-${Date.now()}`);

const MOCK_LLM_CONFIG: LLMConfig = {
  protocol: "openai", provider: "mock", model: "mock-model",
  api_key: "mock-key", base_url: "http://mock", max_tokens: 4096,
};

/** 前 13 参（selectedNodeId 12 位 + skillBatch 13 位），第 14 位 skillLearning 按需追加（Phase6） */
function batchWiring(registry?: ReturnType<typeof createSkillRegistry>) {
  return {
    ...(registry ? { registry } : {}),
    batchJobDeps: { userId: "u1", dataDir: TEST_DIR, llmConfig: MOCK_LLM_CONFIG },
  };
}

describe("C1 wiring switch", () => {
  it("缺省关闭：activate_skill(learning) 报未知 Skill（仅可用 batch）", async () => {
    const tools = createAgentTools("u1", TEST_DIR,
      undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
      batchWiring());
    const result = await tools[ACTIVATE_SKILL_TOOL_NAME].execute({ skill: "learning", reason: "系统学" });
    assert.equal(result.success, false);
    assert.ok((result.display ?? "").includes("batch"), "错误文案应提示可用 batch");
  });

  it("开启：第 14 位 true → activate_skill(learning) 成功且回调触发，工具集 +0", async () => {
    const off = createAgentTools("u1", TEST_DIR,
      undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
      batchWiring());
    const activated: SkillActivation[] = [];
    const on = createAgentTools("u1", TEST_DIR,
      undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
      { ...batchWiring(), onSkillActivated: (a) => { activated.push(a); } },
      true);
    // 工具集 keys 完全一致（C1 不混入新工具）
    assert.deepEqual(Object.keys(on).sort(), Object.keys(off).sort());
    const result = await on[ACTIVATE_SKILL_TOOL_NAME].execute({ skill: "learning", reason: "系统学勾股定理" });
    assert.equal(result.success, true);
    assert.deepEqual(activated.map((a) => a.skill), ["learning"]);
    // batch 激活不受影响
    const batchResult = await on[ACTIVATE_SKILL_TOOL_NAME].execute({ skill: "batch", reason: "批量建页" });
    assert.equal(batchResult.success, true);
  });

  it("skillLearning=true 但无 skillBatch → 大声抛错（防静默误配）", () => {
    assert.throws(
      () => createAgentTools("u1", TEST_DIR,
        undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
        undefined, true),
      /skillBatch/,
    );
  });

  it("异义 LEARNING guard：外注 registry 已有不同 learning 定义 → 拒绝静默沿用", () => {
    const registry = createSkillRegistry();
    registry.register(BATCH_SKILL);
    registry.register({
      manifest: { name: "learning", description: "被篡改的描述", version: 1 },
      instructions: "fake",
    });
    assert.throws(
      () => createAgentTools("u1", TEST_DIR,
        undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
        batchWiring(registry), true),
      /learning/,
    );
  });

  it("外注 registry 预注册双 Skill → 直接复用不重复注册", async () => {
    const registry = createSkillRegistry();
    registry.register(BATCH_SKILL);
    registry.register(LEARNING_SKILL);
    const tools = createAgentTools("u1", TEST_DIR,
      undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
      batchWiring(registry), true);
    const result = await tools[ACTIVATE_SKILL_TOOL_NAME].execute({ skill: "learning", reason: "复用" });
    assert.equal(result.success, true);
  });

  it("loadLearningTools 懒加载不受 skillLearning 缺省影响（8 工具照常）", () => {
    const tools = createAgentTools("u1", TEST_DIR,
      undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
      undefined,
      { ...batchWiring(), loadLearningTools: true });
    assert.ok(tools.decompose_learning_goal);
    assert.ok(tools.advance_learning_plan);
    assert.ok(tools[ACTIVATE_SKILL_TOOL_NAME]);
  });
});
