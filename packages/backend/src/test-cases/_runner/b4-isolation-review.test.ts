/**
 * b4-isolation-review.test.ts — Phase6 重写（原 B4 runner/hash 侧评审）。
 *
 * Phase6 后：computeCurrentPromptHash 恒生产 run1 形状（无 flag），新增
 * computeCurrentLearningPromptHash（run2-learning 形状）；旧 guidedLearning
 * 整组装配与 skillBatch flag 均已删除。以下锁定新语义。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fse from "fs-extra";
import path from "node:path";
import os from "node:os";
import { computeCurrentPromptHash, computeCurrentLearningPromptHash } from "./run-case.js";
import { createAgentTools, type SkillBatchWiring } from "../../agents/tools/index.js";
import { createSkillRegistry } from "../../agents/skills/loader.js";
import { ACTIVATE_SKILL_TOOL_NAME } from "../../agents/skills/activate-skill-tool.js";
import { BATCH_SKILL } from "../../agents/skills/batch/definition.js";
import { LEARNING_SKILL } from "../../agents/skills/learning/definition.js";
import type { LLMConfig } from "../../services/llm/llm.js";

const MOCK_LLM: LLMConfig = {
  protocol: "openai", provider: "mock", model: "mock-model",
  api_key: "mock-key", base_url: "http://mock", max_tokens: 4096,
};
const DEPS = { userId: "u-b4", dataDir: "d-b4", llmConfig: MOCK_LLM };

/** 与 run-case.ts run1 hash 内联调用同形状（生产装配：双 Skill 注册 + activate 混入）。 */
function toolsForHash(batch?: SkillBatchWiring): ReturnType<typeof createAgentTools> {
  return createAgentTools("u-b4", "d-b4",
    undefined, undefined, undefined, undefined, undefined, undefined,
    undefined, undefined, undefined, undefined, batch);
}

async function withTmpDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await fse.mkdtemp(path.join(os.tmpdir(), "b4-rev-"));
  try {
    await fn(dir);
  } finally {
    await fse.remove(dir);
  }
}

describe("B4-review (1)边界 B1: run1/learning 双 hash 各自确定且互异", () => {
  it("同输入同 hash；run1 != learning（渐进披露）", async () => {
    await withTmpDir(async (dir) => {
      const a = await computeCurrentPromptHash("u-b4", dir);
      const b = await computeCurrentPromptHash("u-b4", dir);
      assert.equal(a, b);
      const l1 = await computeCurrentLearningPromptHash("u-b4", dir);
      const l2 = await computeCurrentLearningPromptHash("u-b4", dir);
      assert.equal(l1, l2);
      assert.notEqual(a, l1);
      assert.ok(a.startsWith("sha256:") && l1.startsWith("sha256:"));
    });
  });
});

describe("B4-review (2)遗漏错误路径 E1: 双 hash 不引入新抛错源", () => {
  it("双 hash 均不抛；异义 registry 抛错仅影响外注路径", async () => {
    await withTmpDir(async (dir) => {
      await assert.doesNotReject(() => computeCurrentPromptHash("u-b4", dir));
      await assert.doesNotReject(() => computeCurrentLearningPromptHash("u-b4", dir));
    });
    const stale = createSkillRegistry();
    stale.register({
      manifest: { name: "batch", description: "stale 描述", version: 9 },
      instructions: "stale 指令",
    });
    assert.throws(() => toolsForHash({ registry: stale, batchJobDeps: DEPS }), /batch/);
  });
});

describe("B4-review (3)类型安全 T1: 接线开关只多 activate_skill，deps 不影响定义", () => {
  it("未接线无 activate_skill；接线有；dummy 与真 deps 的 tool schema 一致", () => {
    const off = toolsForHash(undefined);
    assert.equal(off[ACTIVATE_SKILL_TOOL_NAME], undefined);
    const onDummy = toolsForHash({ batchJobDeps: DEPS });
    assert.ok(onDummy[ACTIVATE_SKILL_TOOL_NAME]);
    const onReal = toolsForHash({
      batchJobDeps: {
        userId: "real-u", dataDir: "real-d", llmConfig: MOCK_LLM,
        defaultParentSessionId: "sess-1",
      },
    });
    assert.equal(
      JSON.stringify(onDummy[ACTIVATE_SKILL_TOOL_NAME].inputSchema),
      JSON.stringify(onReal[ACTIVATE_SKILL_TOOL_NAME].inputSchema),
    );
  });
});

describe("B4-review (4)状态转移 S4a/S4b: run1 无学习工具，learning 有；manifest 双 Skill 同源", () => {
  it("run1 工具集无学习工具（旧 guided=true 写死已删）", () => {
    const run1 = toolsForHash({ batchJobDeps: DEPS });
    assert.equal(run1["decompose_learning_goal"], undefined);
  });

  it("manifest 段由双 Skill 正典定义生成且确定（hash 与运行时 run1 同源）", () => {
    assert.equal(BATCH_SKILL.manifest.name, "batch");
    assert.equal(LEARNING_SKILL.manifest.name, "learning");
    const r1 = createSkillRegistry();
    r1.register(BATCH_SKILL);
    r1.register(LEARNING_SKILL);
    const r2 = createSkillRegistry();
    r2.register(BATCH_SKILL);
    r2.register(LEARNING_SKILL);
    assert.equal(r1.buildManifestSection(), r2.buildManifestSection());
    assert.ok(r1.buildManifestSection().includes(BATCH_SKILL.manifest.description));
    assert.ok(r1.buildManifestSection().includes(LEARNING_SKILL.manifest.description));
  });
});

describe("B4-review (5)并发时序 C1: hash 无共享可变状态，并行一致", () => {
  it("5 路并行 run1/learning 各自一致", async () => {
    await withTmpDir(async (dir) => {
      const [run1s, learnings] = await Promise.all([
        Promise.all(Array.from({ length: 5 }, () => computeCurrentPromptHash("u-b4", dir))),
        Promise.all(Array.from({ length: 5 }, () => computeCurrentLearningPromptHash("u-b4", dir))),
      ]);
      assert.ok(run1s.every((h) => h === run1s[0]));
      assert.ok(learnings.every((h) => h === learnings[0]));
      assert.notEqual(run1s[0], learnings[0]);
    });
  });
});

describe("B4-review (6)不一致 I1: run-case 已删 guidedLearning，skillBatch 只认顶层 options", () => {
  it("run-case 源码：无 guidedLearning 接线；skillBatch 解析行保留", async () => {
    const src = await fse.readFile(new URL("./run-case.ts", import.meta.url), "utf8");
    assert.ok(!src.includes("options?.guidedLearning"), "不得读 guidedLearning option");
    assert.ok(!src.includes("caseDef.options?.guidedLearning"), "不得读 case guidedLearning option");
    assert.ok(!src.includes("input.guidedLearning"), "不得透传 guidedLearning");
    assert.ok(src.includes('options?.skillBatch ?? true'), '应保留顶层 options 解析（默认 true 生产对齐）');
    assert.ok(!src.includes("caseDef.options?.skillBatch"), "不得从 case.json options 读");
  });
});
