/**
 * loader.test.ts — B0 Skill 注册表单测（TDD 先行）。
 *
 * 覆盖设计文档 plan/tmp/2026-09-08-b0-skill-foundation.md 的 D1/D2/D3。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createSkillRegistry } from "./loader.js";
import type { SkillDefinition } from "./types.js";

function def(name: string, description = `${name} description`, version = 1): SkillDefinition {
  return { manifest: { name, description, version }, instructions: `${name} instructions` };
}

describe("SkillRegistry register (D1)", () => {
  it("合法注册后 get 可命中", () => {
    const registry = createSkillRegistry();
    registry.register(def("learning"));
    assert.equal(registry.get("learning")?.manifest.name, "learning");
  });

  it("空名注册抛错", () => {
    const registry = createSkillRegistry();
    assert.throws(() => registry.register(def("")), /name/);
  });

  it("空白名注册抛错", () => {
    const registry = createSkillRegistry();
    assert.throws(() => registry.register(def("   ")), /name/);
  });

  it("空描述注册抛错", () => {
    const registry = createSkillRegistry();
    assert.throws(() => registry.register(def("learning", "")), /description/);
  });

  it("重复名注册抛错且原定义不受影响", () => {
    const registry = createSkillRegistry();
    registry.register(def("learning", "first"));
    assert.throws(() => registry.register(def("learning", "second")), /learning/);
    assert.equal(registry.get("learning")?.manifest.description, "first");
  });
});

describe("SkillRegistry query (D2)", () => {
  it("get 未命中返回 undefined", () => {
    const registry = createSkillRegistry();
    assert.equal(registry.get("nope"), undefined);
  });

  it("空表 list 返回空数组", () => {
    const registry = createSkillRegistry();
    assert.deepEqual(registry.list(), []);
  });

  it("多 skill list 保持注册顺序", () => {
    const registry = createSkillRegistry();
    registry.register(def("learning"));
    registry.register(def("batch"));
    assert.deepEqual(registry.list().map((d) => d.manifest.name), ["learning", "batch"]);
  });

  it("list 返回拷贝：外部修改不影响注册表", () => {
    const registry = createSkillRegistry();
    registry.register(def("learning"));
    const leaked = registry.list();
    leaked.push(def("forged"));
    assert.deepEqual(registry.list().map((d) => d.manifest.name), ["learning"]);
  });
});

describe("SkillRegistry manifest render (D3)", () => {
  it("空表渲染为空字符串", () => {
    const registry = createSkillRegistry();
    assert.equal(registry.buildManifestSection(), "");
  });

  it("单 skill 渲染含名称与描述", () => {
    const registry = createSkillRegistry();
    registry.register(def("learning", "系统学习某个主题"));
    const section = registry.buildManifestSection();
    assert.ok(section.includes("learning"));
    assert.ok(section.includes("系统学习某个主题"));
  });

  it("多 skill 渲染含 header 与逐行条目", () => {
    const registry = createSkillRegistry();
    registry.register(def("learning", "系统学习"));
    registry.register(def("batch", "批量建页"));
    const section = registry.buildManifestSection();
    assert.ok(section.includes("learning"));
    assert.ok(section.includes("batch"));
    assert.ok(section.indexOf("learning") < section.indexOf("batch"));
  });
});
