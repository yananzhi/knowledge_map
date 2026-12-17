/**
 * skill-loop.test.ts — B0 run 间系统拼装纯函数单测（TDD 先行）。
 *
 * 覆盖设计文档 plan/tmp/2026-09-08-b0-skill-foundation.md 的 D6。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { buildNextRunSystem } from "./skill-loop.js";
import type { SkillDefinition } from "../skills/types.js";

function def(name: string, instructions = `${name} instructions`): SkillDefinition {
  return { manifest: { name, description: `${name} description`, version: 1 }, instructions };
}

describe("buildNextRunSystem (D6)", () => {
  it("无 skill 时原样返回 base", () => {
    assert.equal(buildNextRunSystem("BASE", []), "BASE");
  });

  it("单 skill 追加名称与 instructions", () => {
    const out = buildNextRunSystem("BASE", [def("learning")]);
    assert.ok(out.startsWith("BASE"));
    assert.ok(out.includes("learning"));
    assert.ok(out.includes("learning instructions"));
  });

  it("多 skill 按序追加", () => {
    const out = buildNextRunSystem("BASE", [def("learning"), def("batch")]);
    assert.ok(out.indexOf("learning") < out.indexOf("batch"));
  });

  it("幂等：已含 section 标记不再追加", () => {
    const once = buildNextRunSystem("BASE", [def("learning")]);
    const twice = buildNextRunSystem(once, [def("learning")]);
    assert.equal(twice, once);
  });

  it("空 base 也能拼出 section", () => {
    const out = buildNextRunSystem("", [def("learning")]);
    assert.ok(out.includes("learning"));
  });

  it("空 instructions 条目被跳过", () => {
    const out = buildNextRunSystem("BASE", [def("learning", "  ")]);
    assert.equal(out, "BASE");
  });
});
