/**
 * b3a-isolation-review.test.ts — B3a 隔离评审怀疑点 TDD 确认。
 *
 * 评审范围仅：skills/batch/definition.ts + tools/index.ts 的 SkillBatchWiring/第14参/混入块。
 * 每条 it 对应一条怀疑点，断言的都是“期望正确行为”：
 * FAIL（bug 真实）→ 修范围内的源码使之通过；PASS（怀疑不成立）→ 作为回归用例保留。
 * 已有 batch-skill-wiring.test.ts 覆盖的行为（缺省关闭/仅多一个工具/5锚点/未知skill）此处不重复。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { createAgentTools } from "./index.js";
import { createSkillRegistry, type SkillRegistry } from "../skills/loader.js";
import { ACTIVATE_SKILL_TOOL_NAME } from "../skills/activate-skill-tool.js";
import { BATCH_SKILL, BATCH_SKILL_NAME } from "../skills/batch/definition.js";
import type { SkillBatchWiring } from "./index.js";
import type { LLMConfig } from "../../services/llm/llm.js";

const DATA_DIR = path.join(process.cwd(), `data-test-b3a-rev-${process.pid}`);
const MOCK_LLM: LLMConfig = {
  protocol: "openai", provider: "mock", model: "mock-model",
  api_key: "mock-key", base_url: "http://mock", max_tokens: 4096,
};
const DEPS = { userId: "u-rev", dataDir: DATA_DIR, llmConfig: MOCK_LLM };

/** 13 参位置（前 10 个可选参全 undefined，第 13 槽放 skillBatch；Phase6：旧 guidedLearning 位已删）。 */
function callWith(batch?: SkillBatchWiring): ReturnType<typeof createAgentTools> {
  return createAgentTools("u-rev", DATA_DIR,
    undefined, undefined, undefined, undefined, undefined, undefined,
    undefined, undefined, undefined, undefined, batch);
}

describe("(1)边界 S1: 缺省/undefined/null 都必须关闭", () => {
  it("省略、显式 undefined、运行时 null 均不注册 activate_skill", () => {
    const omitted = createAgentTools("u-rev", DATA_DIR);
    assert.equal(omitted[ACTIVATE_SKILL_TOOL_NAME], undefined);
    assert.equal(callWith(undefined)[ACTIVATE_SKILL_TOOL_NAME], undefined);
    assert.equal(callWith(null as never)[ACTIVATE_SKILL_TOOL_NAME], undefined);
  });

  it("空白 skill 名经接线工具返回 error（不抛）", async () => {
    const tools = callWith({ batchJobDeps: DEPS });
    const r = await tools[ACTIVATE_SKILL_TOOL_NAME].execute({ skill: "   ", reason: "r" });
    assert.equal(r.success, false);
    assert.equal(r.result, "error");
  });
});

describe("(1)边界 S2: BATCH_SKILL 定义数值边界", () => {
  it("version 为正整数；name 无空白且与常量一致；instructions 为非空多行文本", () => {
    assert.equal(BATCH_SKILL.manifest.name, BATCH_SKILL_NAME);
    assert.equal(BATCH_SKILL.manifest.name.trim(), BATCH_SKILL.manifest.name);
    assert.ok(Number.isInteger(BATCH_SKILL.manifest.version) && BATCH_SKILL.manifest.version > 0);
    assert.ok(BATCH_SKILL.manifest.description.trim().length > 0);
    assert.ok(typeof BATCH_SKILL.instructions === "string" && BATCH_SKILL.instructions.trim().length > 0);
  });

  it("instructions 含未被既有测试覆盖的锚点（阈值/沙箱约束/失败收尾）", () => {
    for (const anchor of ["3 个以上", "iframe", "失败任务不阻塞整体"]) {
      assert.ok(BATCH_SKILL.instructions.includes(anchor), `instructions 缺锚点: ${anchor}`);
    }
  });
});

describe("(2)错误路径 S3: 外注 registry 自身故障时工厂 fail-fast", () => {
  it("registry.get 抛错向上传播（不静默吞掉导致 skill 缺失）", () => {
    const broken = {
      get() { throw new Error("boom-get"); },
      register() {},
      list() { return []; },
      buildManifestSection() { return ""; },
    } as unknown as SkillRegistry;
    assert.throws(() => callWith({ registry: broken, batchJobDeps: DEPS }), /boom-get/);
  });
});

describe("(2)错误路径 S4: onSkillActivated 抛错不污染幂等集", () => {
  it("首次回调失败返回 error；回调恢复后重试成功且 already_active 为 false", async () => {
    let calls = 0;
    const tools = callWith({
      batchJobDeps: DEPS,
      onSkillActivated: () => {
        calls++;
        if (calls === 1) throw new Error("boom-cb");
      },
    });
    const first = await tools[ACTIVATE_SKILL_TOOL_NAME].execute({ skill: "batch", reason: "批量" });
    assert.equal(first.success, false);
    assert.equal(first.result, "error");
    const second = await tools[ACTIVATE_SKILL_TOOL_NAME].execute({ skill: "batch", reason: "批量" });
    assert.equal(second.success, true);
    assert.equal((second.data as { already_active?: unknown }).already_active, false);
  });
});

describe("(3)类型安全 S5: skillBatch 位置锁定第 13 参（Phase6：旧 guidedLearning 位已删）", () => {
  it("放第 13 槽开启；误放第 12 槽（selectedNodeId）则不开启", () => {
    const on = callWith({ batchJobDeps: DEPS });
    assert.ok(on[ACTIVATE_SKILL_TOOL_NAME]);
    const misplaced = createAgentTools("u-rev", DATA_DIR,
      undefined, undefined, undefined, undefined, undefined, undefined,
      undefined, undefined, undefined,
      { batchJobDeps: DEPS } as unknown as null, undefined);
    assert.equal(misplaced[ACTIVATE_SKILL_TOOL_NAME], undefined);
  });
});

describe("(4)状态 S6: 外注 registry 已含异义 batch 不得静默沿用", () => {
  it("同名但定义不一致时抛错（拒绝沿用 stale 定义）", () => {
    const registry = createSkillRegistry();
    registry.register({
      manifest: { name: "batch", description: "stale 描述", version: 9 },
      instructions: "stale 指令",
    });
    assert.throws(
      () => callWith({ registry, batchJobDeps: DEPS }),
      /batch/,
    );
  });
});

describe("(4)状态 S7: 同 registry 多次接线幂等", () => {
  it("预注完全相同的 BATCH_SKILL 时不抛、单条目、工具可用", () => {
    const registry = createSkillRegistry();
    registry.register(BATCH_SKILL);
    const tools = callWith({ registry, batchJobDeps: DEPS });
    assert.ok(tools[ACTIVATE_SKILL_TOOL_NAME]);
    assert.equal(registry.list().filter((d) => d.manifest.name === "batch").length, 1);
    // 同一 registry 再接一次同样幂等
    const tools2 = callWith({ registry, batchJobDeps: DEPS });
    assert.ok(tools2[ACTIVATE_SKILL_TOOL_NAME]);
    assert.equal(registry.list().filter((d) => d.manifest.name === "batch").length, 1);
  });
});

describe("(4)状态 S8: onSkillActivated 缺省仍可激活且重试幂等", () => {
  it("无回调时激活成功；重复激活 already_active 为 true", async () => {
    const tools = callWith({ batchJobDeps: DEPS });
    const first = await tools[ACTIVATE_SKILL_TOOL_NAME].execute({ skill: "batch", reason: "批量" });
    assert.equal(first.success, true);
    assert.equal((first.data as { already_active?: unknown }).already_active, false);
    const second = await tools[ACTIVATE_SKILL_TOOL_NAME].execute({ skill: "batch", reason: "再调" });
    assert.equal(second.success, true);
    assert.equal((second.data as { already_active?: unknown }).already_active, true);
  });
});

describe("(5)并发时序 S9: 激活态按工具集实例隔离、无跨实例串扰", () => {
  it("同 registry 派生两工具集：A 激活不影响 B；同实例重复幂等；并发双调均成功", async () => {
    const registry = createSkillRegistry();
    const toolsA = callWith({ registry, batchJobDeps: DEPS });
    const toolsB = callWith({ registry, batchJobDeps: DEPS });
    const a1 = await toolsA[ACTIVATE_SKILL_TOOL_NAME].execute({ skill: "batch", reason: "r1" });
    assert.equal((a1.data as { already_active?: unknown }).already_active, false);
    const b1 = await toolsB[ACTIVATE_SKILL_TOOL_NAME].execute({ skill: "batch", reason: "r2" });
    assert.equal(b1.success, true);
    assert.equal((b1.data as { already_active?: unknown }).already_active, false);
    const a2 = await toolsA[ACTIVATE_SKILL_TOOL_NAME].execute({ skill: "batch", reason: "r3" });
    assert.equal((a2.data as { already_active?: unknown }).already_active, true);

    const fresh = callWith({ batchJobDeps: DEPS });
    const [c1, c2] = await Promise.all([
      fresh[ACTIVATE_SKILL_TOOL_NAME].execute({ skill: "batch", reason: "c1" }),
      fresh[ACTIVATE_SKILL_TOOL_NAME].execute({ skill: "batch", reason: "c2" }),
    ]);
    assert.equal(c1.success, true);
    assert.equal(c2.success, true);
    const c3 = await fresh[ACTIVATE_SKILL_TOOL_NAME].execute({ skill: "batch", reason: "c3" });
    assert.equal((c3.data as { already_active?: unknown }).already_active, true);
  });
});

describe("(6)不一致 S10: B3a 不读 batchJobDeps；activate_skill 唯一定义者", () => {
  it("不同 batchJobDeps 值得到相同 run1 键集合（deps 仅 B3b 占位）", () => {
    const t1 = callWith({ batchJobDeps: DEPS });
    const t2 = callWith({
      batchJobDeps: { userId: "other", dataDir: DATA_DIR, llmConfig: MOCK_LLM, defaultParentSessionId: "s" },
    });
    assert.deepEqual(Object.keys(t1).sort(), Object.keys(t2).sort());
    assert.ok(t1[ACTIVATE_SKILL_TOOL_NAME]);
  });

  it("关闭时没有任何工具组定义 activate_skill（混入无覆盖对象）", () => {
    const off = createAgentTools("u-rev", DATA_DIR);
    assert.equal(off[ACTIVATE_SKILL_TOOL_NAME], undefined);
  });
});
