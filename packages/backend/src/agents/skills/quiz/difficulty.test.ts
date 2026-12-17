/**
 * difficulty.test.ts — 出题难度阶梯单源模块。
 *
 * 锁的是「改了会不会退回默认偏简单」：
 *  · 四档齐全且顺序正确（basic → intermediate → advanced → challenge）；
 *  · 高级档（advanced/challenge）必须写明推理、易错题、跨领域应用题——用户的原话诉求；
 *  · normalizeDifficultyLevel 宽容解析，但**解析不出时返回 undefined**（不许默认回落 basic）；
 *  · 单档写法明确写「不要混入其它档」——批量出题偏简单的直接解药。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  DIFFICULTY_ASK_USER_OPTIONS,
  DIFFICULTY_ASK_USER_QUESTION,
  DIFFICULTY_LEVELS,
  DIFFICULTY_TIERS,
  DEFAULT_EXERCISE_PAGE_COUNT,
  buildDifficultyLadderMarkdown,
  buildSingleTierMarkdown,
  normalizeDifficultyLevel,
  tierOf,
  type DifficultyLevel,
} from "./difficulty.js";

describe("出题难度阶梯（difficulty.ts）", () => {
  it("四档齐全、顺序与 DIFFICULTY_LEVELS 一致", () => {
    assert.deepEqual([...DIFFICULTY_LEVELS], ["basic", "intermediate", "advanced", "challenge"]);
    assert.deepEqual(DIFFICULTY_TIERS.map((t) => t.level), [...DIFFICULTY_LEVELS]);
    assert.equal(DEFAULT_EXERCISE_PAGE_COUNT, DIFFICULTY_TIERS.length, "默认分册页数 = 档位数（四页）");
  });

  it("基础/中等只考基本知识；难/挑战写明推理、易错题、跨领域应用题", () => {
    const textOf = (level: DifficultyLevel): string => tierOf(level).requirements.join("\n");

    // 基础/中等 = 基本知识掌握
    assert.match(textOf("basic"), /一步|基本事实/);
    assert.match(textOf("intermediate"), /两步/);
    assert.ok(!/易错题/.test(textOf("basic")), "基础档不该塞易错题");
    // 基础档提到「推理」只能是反向要求（不需要推理），不能是要求
    assert.match(textOf("basic"), /不需要两步以上推理/, "基础档应明确排除多步推理");
    assert.ok(!/三步|必须推理|需要推理/.test(textOf("basic")), "基础档不该要求多步推理");

    // 难 = 推理 + 易错题
    const advanced = textOf("advanced");
    assert.match(advanced, /推理/);
    assert.match(advanced, /易错题/);

    // 挑战 = 跨领域应用 + 易错题
    const challenge = textOf("challenge");
    assert.match(challenge, /其它领域/);
    assert.match(challenge, /易错题/);
  });

  it("总览段含四页分册命名（简单→中等→难→综合应用）", () => {
    const md = buildDifficultyLadderMarkdown();
    for (const t of DIFFICULTY_TIERS) {
      assert.ok(md.includes(t.label), `总览缺档位「${t.label}」`);
      assert.ok(md.includes(t.pageTitle), `总览缺分册页名「${t.pageTitle}」`);
    }
    assert.match(md, /四页/, "应说明默认拆四页");
    // 用户诉求：易错题 + 跨领域应用题必须写成硬规则
    assert.match(md, /易错题/);
    assert.match(md, /跨领域应用题/);
  });

  it("单档写法写明「不要混入其它档」并带该档要求", () => {
    for (const t of DIFFICULTY_TIERS) {
      const md = buildSingleTierMarkdown(t.level);
      assert.match(md, /不要混入其它档/);
      assert.ok(md.includes(t.requirements[0]!), `单档段缺该档首条要求`);
    }
  });

  it("normalizeDifficultyLevel 宽容解析中英文档位词", () => {
    assert.equal(normalizeDifficultyLevel("basic"), "basic");
    assert.equal(normalizeDifficultyLevel("简单"), "basic");
    assert.equal(normalizeDifficultyLevel("中等"), "intermediate");
    assert.equal(normalizeDifficultyLevel("难"), "advanced");
    assert.equal(normalizeDifficultyLevel("challenge"), "challenge");
    assert.equal(normalizeDifficultyLevel("应用题"), "challenge");
    // 解析不出必须 undefined——硬回落 basic 就是「默认偏简单」的病根
    assert.equal(normalizeDifficultyLevel("随便"), undefined);
    assert.equal(normalizeDifficultyLevel(""), undefined);
    assert.equal(normalizeDifficultyLevel(undefined), undefined);
    assert.equal(normalizeDifficultyLevel(42), undefined);
  });

  it("ask_user 选项覆盖基础/中等/难/四级都要四档", () => {
    assert.equal(DIFFICULTY_ASK_USER_OPTIONS.length, 4);
    const joined = DIFFICULTY_ASK_USER_OPTIONS.join("|");
    assert.match(joined, /基础/);
    assert.match(joined, /中等/);
    assert.match(joined, /推理/);
    assert.match(joined, /四级/);
    assert.match(DIFFICULTY_ASK_USER_QUESTION, /难度/);
  });
});