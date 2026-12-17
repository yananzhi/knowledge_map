/**
 * page-gen-ladder.test.ts — page-gen 题页「页内四档梯度」提示词契约（金标）。
 *
 * 与 learning-prebuild-ladder.test.ts 配套：预构建把 difficulty="ladder" 传下来，
 * page-gen 必须把它渲染成「一页内含四档、每档至少 N 题」的规范，而不是单档段。
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { pageGenSpec } from "./page-gen-spec.js";
import { createMockModel } from "../mock-llm.js";
import { DEFAULT_MIN_QUESTIONS_PER_TIER, DIFFICULTY_TIERS } from "../skills/quiz/difficulty.js";
import type { SubAgentRunInput } from "./types.js";

function buildInput(constraints: Record<string, unknown>): SubAgentRunInput {
  return {
    taskId: "pg-ladder-1",
    type: "page-gen",
    description: "为概念「分数基本概念」生成测验页",
    inputs: { parentId: "math", nodeId: "math-fraction-quiz", constraints },
    ctx: { userId: "u1", dataDir: process.cwd() },
    model: createMockModel({ text: "done" }),
    runtime: { selfCheckMode: "off" },
  };
}

describe("page-gen 页内四档梯度（金标）", () => {
  it("difficulty=ladder → 注入四档总览，不是单档段", () => {
    const prompt = pageGenSpec.buildUserPrompt(buildInput({ node_type: "page:quiz", difficulty: "ladder" }));
    for (const tier of DIFFICULTY_TIERS) {
      assert.ok(prompt.includes(tier.label), `四档总览应含「${tier.label}」`);
      assert.ok(prompt.includes(tier.pageTitle), `四档总览应含分册名「${tier.pageTitle}」`);
    }
    assert.ok(!prompt.includes("本页只出"), "ladder 模式不是单档，不该出现「本页只出某一档」");
  });

  it("difficulty=ladder → 明确每档至少 N 题，N 来自 difficulty.ts 常量", () => {
    const prompt = pageGenSpec.buildUserPrompt(buildInput({ node_type: "page:quiz", difficulty: "ladder" }));
    assert.ok(prompt.includes(`每档至少 ${DEFAULT_MIN_QUESTIONS_PER_TIER} 题`),
      `应写明每档至少 ${DEFAULT_MIN_QUESTIONS_PER_TIER} 题`);
    assert.ok(prompt.includes(`合计至少 ${DEFAULT_MIN_QUESTIONS_PER_TIER * DIFFICULTY_TIERS.length} 题`),
      "应写明合计题量");
    assert.equal(DEFAULT_MIN_QUESTIONS_PER_TIER, 10, "产品决策：每档至少 10 题");
  });

  it("difficulty=ladder → 保留四档硬规则（禁止同难度/易错题/跨领域）", () => {
    const prompt = pageGenSpec.buildUserPrompt(buildInput({ node_type: "page:quiz", difficulty: "ladder" }));
    assert.ok(prompt.includes("禁止四档同难度"), "应带「禁止四档同难度」硬规则");
    assert.ok(prompt.includes("易错题"), "应带易错题要求");
    assert.ok(prompt.includes("跨领域应用题"), "应带跨领域应用题要求");
  });

  it("difficulty=ladder → 不再用单档题量口径（5-8 题）与页内梯度自相矛盾", () => {
    const prompt = pageGenSpec.buildUserPrompt(buildInput({ node_type: "page:quiz", difficulty: "ladder" }));
    assert.ok(!prompt.includes("5-8 题"), "ladder 模式不应再出现单档题量口径");
  });

  it("单档模式（basic 等）不受影响，仍走「本页只出这一档」", () => {
    const prompt = pageGenSpec.buildUserPrompt(buildInput({ node_type: "page:quiz", difficulty: "basic" }));
    assert.ok(prompt.includes("本页只出"), "单档模式保持原行为");
    assert.ok(prompt.includes("本页难度档位：基础"), "单档模式应标出档位标签");
  });

  it("介绍页不注入任何难度段（省 token）", () => {
    const prompt = pageGenSpec.buildUserPrompt(buildInput({ node_type: "page:intro", difficulty: "ladder" }));
    assert.ok(!prompt.includes("本页难度"), "介绍页不该背难度规范");
  });
});
