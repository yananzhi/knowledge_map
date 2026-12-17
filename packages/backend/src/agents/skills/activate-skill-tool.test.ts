/**
 * activate-skill-tool.test.ts — B0 activate_skill 工具单测（TDD 先行）。
 *
 * 覆盖设计文档 plan/tmp/2026-09-08-b0-skill-foundation.md 的 D4/D5/D7。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createSkillRegistry } from "./loader.js";
import { makeActivateSkillTool, ACTIVATE_SKILL_TOOL_NAME } from "./activate-skill-tool.js";
import type { SkillActivation } from "./types.js";

function registryWithLearning() {
  const registry = createSkillRegistry();
  registry.register({
    manifest: { name: "learning", description: "系统学习某个主题", version: 1 },
    instructions: "learning instructions",
  });
  return registry;
}

describe("activate_skill execute (D4)", () => {
  it("首激成功：返回 skill + already_active=false + 回调恰调一次", async () => {
    const seen: SkillActivation[] = [];
    const tools = makeActivateSkillTool(registryWithLearning(), {
      onActivated: (a) => { seen.push(a); },
    });
    const result = await tools[ACTIVATE_SKILL_TOOL_NAME].execute({
      skill: "learning",
      reason: "用户要系统学习勾股定理",
    });
    assert.equal(result.success, true);
    assert.equal(result.result, "success");
    assert.equal((result.data as { skill?: unknown }).skill, "learning");
    assert.equal((result.data as { already_active?: unknown }).already_active, false);
    assert.equal(seen.length, 1);
    assert.deepEqual(seen[0], { skill: "learning", reason: "用户要系统学习勾股定理" });
  });

  it("未知 skill 返回 error 并提示可用列表", async () => {
    const tools = makeActivateSkillTool(registryWithLearning());
    const result = await tools[ACTIVATE_SKILL_TOOL_NAME].execute({ skill: "research", reason: "想调研" });
    assert.equal(result.success, false);
    assert.equal(result.result, "error");
    assert.ok((result.display ?? "").includes("learning"));
  });

  it("空表时未知 skill 返回 error（无可用列表可提示）", async () => {
    const tools = makeActivateSkillTool(createSkillRegistry());
    const result = await tools[ACTIVATE_SKILL_TOOL_NAME].execute({ skill: "learning", reason: "想学" });
    assert.equal(result.success, false);
    assert.equal(result.result, "error");
  });

  it("缺 skill 参数返回 error", async () => {
    const tools = makeActivateSkillTool(registryWithLearning());
    const result = await tools[ACTIVATE_SKILL_TOOL_NAME].execute({ reason: "想学" });
    assert.equal(result.success, false);
    assert.equal(result.result, "error");
  });

  it("skill 类型错误返回 error", async () => {
    const tools = makeActivateSkillTool(registryWithLearning());
    const result = await tools[ACTIVATE_SKILL_TOOL_NAME].execute({ skill: 42, reason: "想学" });
    assert.equal(result.success, false);
    assert.equal(result.result, "error");
  });

  it("空 reason 返回 error", async () => {
    const tools = makeActivateSkillTool(registryWithLearning());
    const result = await tools[ACTIVATE_SKILL_TOOL_NAME].execute({ skill: "learning", reason: "" });
    assert.equal(result.success, false);
    assert.equal(result.result, "error");
  });

  it("重复激活幂等成功：already_active=true，回调每次都调", async () => {
    let calls = 0;
    const tools = makeActivateSkillTool(registryWithLearning(), {
      onActivated: () => { calls++; },
    });
    const execute = tools[ACTIVATE_SKILL_TOOL_NAME].execute;
    const first = await execute({ skill: "learning", reason: "第一次" });
    const second = await execute({ skill: "learning", reason: "第二次" });
    assert.equal(first.success, true);
    assert.equal(second.success, true);
    assert.equal((second.data as { already_active?: unknown }).already_active, true);
    assert.equal(calls, 2);
  });

  it("onActivated 抛错转为 error 结果（不向上传播）", async () => {
    const tools = makeActivateSkillTool(registryWithLearning(), {
      onActivated: () => { throw new Error("boom"); },
    });
    const result = await tools[ACTIVATE_SKILL_TOOL_NAME].execute({ skill: "learning", reason: "想学" });
    assert.equal(result.success, false);
    assert.equal(result.result, "error");
    assert.ok((result.display ?? "").length > 0);
  });
});

describe("registry/tool integration (D7)", () => {
  it("tool 创建后新注册的 skill 可见（引用语义）", async () => {
    const registry = createSkillRegistry();
    const tools = makeActivateSkillTool(registry);
    registry.register({
      manifest: { name: "batch", description: "批量建页", version: 1 },
      instructions: "batch instructions",
    });
    const result = await tools[ACTIVATE_SKILL_TOOL_NAME].execute({ skill: "batch", reason: "批量建页" });
    assert.equal(result.success, true);
  });
});

describe("activate_skill metadata (D5)", () => {  it("元数据符合 B0 契约", () => {
    const tools = makeActivateSkillTool(registryWithLearning());
    const toolDef = tools[ACTIVATE_SKILL_TOOL_NAME];
    assert.equal(toolDef.readOnly, true);
    assert.equal(toolDef.silent, false);
    assert.equal(toolDef.mapDirty, false);
    assert.ok(toolDef.description.length > 0);
  });
});
