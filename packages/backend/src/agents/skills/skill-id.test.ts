/**
 * skill-id.test.ts — Skill ID 生成规则（需求：用户随便起名，ID 由系统推导且一定合法）。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { KEBAB_CASE_NAME } from "./file-source.js";
import { SKILL_ID_MAX_CHARS, skillDisplayName, slugifySkillId, uniqueSkillId } from "./skill-id.js";

describe("slugifySkillId", () => {
  it("英文标题 → kebab 形态，且一定满足 KEBAB_CASE_NAME", () => {
    assert.equal(slugifySkillId("Fraction Quiz"), "fraction-quiz");
    assert.equal(slugifySkillId("  Fraction   Quiz  "), "fraction-quiz");
    assert.equal(slugifySkillId("Quiz_v2.1!"), "quiz-v2-1");
    assert.ok(KEBAB_CASE_NAME.test(slugifySkillId("Fraction Quiz")));
  });

  it("中文/emoji/纯符号 → 落回 skill（不产出非法 ID）", () => {
    for (const title of ["分数练习", "出题 skill", "🎯🎯", "《》", "  ", ""]) {
      const id = slugifySkillId(title);
      assert.ok(KEBAB_CASE_NAME.test(id), `"${title}" → "${id}" 必须合法`);
    }
    assert.equal(slugifySkillId("分数练习"), "skill");
    assert.equal(slugifySkillId("出题 skill"), "skill");
    assert.equal(slugifySkillId(""), "skill");
  });

  it("中英混排：保留英文部分（比纯 skill 可读）", () => {
    assert.equal(slugifySkillId("分数 fraction quiz"), "fraction-quiz");
  });

  it("超长标题截断后仍合法（ID 会当目录名用）", () => {
    const id = slugifySkillId("a".repeat(80));
    assert.equal(id.length, SKILL_ID_MAX_CHARS);
    assert.ok(KEBAB_CASE_NAME.test(id));
    // 截断点落在 `-` 上时不留尾随 `-`
    const mixed = slugifySkillId(`${"ab ".repeat(30)}zz`);
    assert.ok(KEBAB_CASE_NAME.test(mixed), `"${mixed}" 必须合法`);
    assert.ok(!mixed.endsWith("-"));
  });
});

describe("uniqueSkillId", () => {
  it("不撞就用 base，撞了依次 -2 / -3", () => {
    assert.equal(uniqueSkillId("fraction-quiz", []), "fraction-quiz");
    assert.equal(uniqueSkillId("fraction-quiz", ["fraction-quiz"]), "fraction-quiz-2");
    assert.equal(uniqueSkillId("fraction-quiz", ["fraction-quiz", "fraction-quiz-2"]), "fraction-quiz-3");
  });

  it("内置名也算占用（避免落到 BUILTIN_PROTECTED 分支）", () => {
    assert.equal(uniqueSkillId("batch", ["batch", "learning", "recap"]), "batch-2");
  });

  it("结果恒合法", () => {
    const id = uniqueSkillId(slugifySkillId("分数练习"), ["skill", "skill-2"]);
    assert.equal(id, "skill-3");
    assert.ok(KEBAB_CASE_NAME.test(id));
  });
});

describe("skillDisplayName", () => {
  it("有 title 用 title；缺席或空白 → 回落 ID（老文件零迁移）", () => {
    assert.equal(skillDisplayName({ name: "fraction-quiz", title: "分数练习" }), "分数练习");
    assert.equal(skillDisplayName({ name: "fraction-quiz" }), "fraction-quiz");
    assert.equal(skillDisplayName({ name: "fraction-quiz", title: "   " }), "fraction-quiz");
  });
});
