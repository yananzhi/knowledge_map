/**
 * skill-loop.review.test.ts — 隔离评审（B0 run 间拼装）TDD 确认用例。
 *
 * 只覆盖本次新增的 runtime/skill-loop.ts。
 * 断言“正确行为”：FAIL = 怀疑的 bug 真实存在（随后修代码），
 * PASS = 怀疑不成立（保留为回归用例）。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { buildNextRunSystem } from "./skill-loop.js";
import type { SkillDefinition } from "../skills/types.js";

function def(name: string, instructions = `${name} instructions`): SkillDefinition {
  return { manifest: { name, description: `${name} description`, version: 1 }, instructions };
}

describe("review/skill-loop: 空 base 拼装（边界 1）", () => {
  it("空 base 不应产生前导空行", () => {
    const out = buildNextRunSystem("", [def("learning")]);
    assert.ok(out.includes("learning"));
    assert.equal(out.startsWith("\n"), false);
  });
});

describe("review/skill-loop: 增量激活（状态转移 4）", () => {
  it("base 已含 section 时新增 skill 仍被追加（不静默丢失），已存在的不重复", () => {
    const once = buildNextRunSystem("BASE", [def("learning")]);
    const twice = buildNextRunSystem(once, [def("learning"), def("batch")]);
    assert.ok(twice.includes("batch"));
    assert.ok(twice.includes("batch instructions"));
    assert.equal(twice.match(/### learning\n/g)?.length ?? 0, 1);
  });

  it("输入列表内重复 skill 去重（单个 ### 块）", () => {
    const out = buildNextRunSystem("BASE", [def("learning"), def("learning")]);
    assert.equal(out.match(/### learning\n/g)?.length ?? 0, 1);
  });

  it("regression: 全量子集已存在时原样返回（幂等，不膨胀）", () => {
    const once = buildNextRunSystem("BASE", [def("learning"), def("batch")]);
    assert.equal(buildNextRunSystem(once, [def("batch"), def("learning")]), once);
  });
});

describe("review/skill-loop: 非法元素与空输入（类型安全 3）", () => {
  it("null 元素与非字符串 instructions 被跳过（不抛 TypeError）", () => {
    const bad = { manifest: { name: "bad", description: "d", version: 1 }, instructions: 42 };
    const out = buildNextRunSystem(
      "BASE",
      [null, undefined, bad] as unknown as SkillDefinition[],
    );
    assert.equal(out, "BASE");
  });

  it("activeSkills 为 null 时返回 base（不抛错）", () => {
    assert.equal(buildNextRunSystem("BASE", null as unknown as SkillDefinition[]), "BASE");
  });

  it("baseSystem 为 null 时按空 base 处理（含 skill section，不抛错）", () => {
    const out = buildNextRunSystem(null as unknown as string, [def("learning")]);
    assert.ok(out.includes("learning"));
    assert.equal(out.startsWith("\n"), false);
  });
});
