/**
 * skill-snapshot.test.ts — B1 快照构建单测（重构 S9，纯函数，无 IO/LLM）。
 *
 * 覆盖 2-§4.1 + GATE-1 定案：inherited 全集（含内置，激活序去重保首序）、
 * manifest 注册序、manifestVersion 规范 hash（trace-only）、缺席定义 fail-open。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { buildSkillSnapshot, manifestVersionOf } from "./skill-snapshot.js";
import { createSkillRegistry, type SkillRegistry } from "./loader.js";
import { BATCH_SKILL } from "./batch/definition.js";
import { LEARNING_SKILL } from "./learning/definition.js";
import type { SkillDefinition } from "./types.js";

function fileSkill(name: string, instructions = `${name} 正文。`): SkillDefinition {
  return {
    manifest: { name, description: `${name} 描述。`, version: 1 },
    instructions,
  };
}

function registryWith(defs: SkillDefinition[]): SkillRegistry {
  const registry = createSkillRegistry();
  for (const d of defs) registry.register(d);
  return registry;
}

describe("buildSkillSnapshot（S9 B1）", () => {
  it("空 registry + 空激活：合法空快照（always 照存，manifestVersion 可算）", () => {
    const snap = buildSkillSnapshot({
      registry: registryWith([]),
      activations: [],
      alwaysSection: "",
    });
    assert.equal(snap.version, 1);
    assert.equal(snap.always, "");
    assert.deepEqual(snap.inherited, []);
    assert.deepEqual(snap.manifest, []);
    assert.match(snap.manifestVersion, /^[0-9a-f]{12}$/);
  });

  it("manifest 取注册序（内置在前、文件在后），always 原样冻结", () => {
    const registry = registryWith([BATCH_SKILL, LEARNING_SKILL, fileSkill("timer")]);
    const snap = buildSkillSnapshot({
      registry,
      activations: [],
      alwaysSection: "## 常驻要求\n叫小帅哥。",
    });
    assert.deepEqual(
      snap.manifest.map((m) => m.name),
      ["batch", "learning", "timer"],
    );
    assert.equal(snap.always, "## 常驻要求\n叫小帅哥。");
  });

  it("inherited 全集：内置+文件按激活序，重复激活去重保首序", () => {
    const registry = registryWith([BATCH_SKILL, fileSkill("timer", "计时器全文。")]);
    const snap = buildSkillSnapshot({
      registry,
      activations: [
        { skill: "batch", reason: "批量" },
        { skill: "timer", reason: "计时" },
        { skill: "batch", reason: "重复（already_active 复调）" },
      ],
      alwaysSection: "",
    });
    assert.deepEqual(
      snap.inherited.map((i) => i.name),
      ["batch", "timer"],
    );
    const timer = snap.inherited.find((i) => i.name === "timer");
    assert.equal(timer?.instructions, "计时器全文。");
    assert.ok(
      (snap.inherited.find((i) => i.name === "batch")?.instructions.length ?? 0) > 100,
      "内置全文也应带上（GATE-1 全集定案）",
    );
  });

  it("激活名查不到定义时跳过（fail-open，不编造）", () => {
    const registry = registryWith([fileSkill("timer")]);
    const snap = buildSkillSnapshot({
      registry,
      activations: [
        { skill: "ghost", reason: "未知" },
        { skill: "timer", reason: "计时" },
      ],
      alwaysSection: "",
    });
    assert.deepEqual(
      snap.inherited.map((i) => i.name),
      ["timer"],
    );
  });

  it("manifestVersion：同集合乱序输入同值，不同集合不同值", () => {
    const a = manifestVersionOf([
      { name: "timer", description: "计时。" },
      { name: "batch", description: "批量。" },
    ]);
    const b = manifestVersionOf([
      { name: "batch", description: "批量。" },
      { name: "timer", description: "计时。" },
    ]);
    assert.equal(a, b);
    const c = manifestVersionOf([{ name: "batch", description: "批量改。" }]);
    assert.notEqual(a, c);
  });
});
