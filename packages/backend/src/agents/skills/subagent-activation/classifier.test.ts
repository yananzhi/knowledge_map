/**
 * classifier.test.ts — B2 分类器单测（重构 S12，无真机；mock model 行为锁）。
 *
 * 覆盖：prompt 单源头内容 + 输出解析鲁棒 + 分类 fail-open（非法/抛错/超时）
 * + 全文解析（内置/文件/缺失/清单外/已继承去重）。
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import fse from "fs-extra";
import { createMockModel } from "../../mock-llm.js";
import { buildClassifierPrompt } from "./prompt.js";
import { classifySkills, parseSkillNameList, resolveSkillInstructions } from "./classifier.js";
import { removeDirWithRetry } from "../../../_test-utils.js";
import type { LanguageModelV3 } from "@ai-sdk/provider";

const TEST_DIR = path.join(process.cwd(), `data-test-classifier-${process.pid}-${Date.now()}`);
const USER = "u1";

const MANIFEST = [
  { name: "timer", description: "计时器。" },
  { name: "quiz", description: "测验。" },
];

describe("B2 prompt 单源头", () => {
  it("含任务/标准/清单/免判表 + JSON 格式规则 + 触发命中规则", () => {
    const prompt = buildClassifierPrompt({
      taskDescription: "建勾股定理介绍页",
      acceptanceCriteria: ["有图"],
      manifest: MANIFEST,
      inheritedNames: ["quiz"],
    });
    assert.ok(prompt.includes("建勾股定理介绍页"));
    assert.ok(prompt.includes("- 有图"));
    assert.ok(prompt.includes("- timer: 计时器。"));
    assert.ok(prompt.includes("quiz"));
    assert.ok(prompt.includes("绝不再选"));
    assert.ok(prompt.includes('["timer"]'));
    assert.ok(prompt.includes("触发场景命中"));
    assert.ok(prompt.includes("风马牛不相及"));
  });

  it("空验收/空继承渲染为无（不空段）", () => {
    const prompt = buildClassifierPrompt({
      taskDescription: "t",
      acceptanceCriteria: [],
      manifest: MANIFEST,
      inheritedNames: [],
    });
    assert.ok(prompt.includes("验收标准：\n无"));
    assert.ok(prompt.includes("绝不再选）：无"));
  });
});

describe("B2 输出解析", () => {
  it("标准 JSON 数组直解", () => {
    assert.deepEqual(parseSkillNameList('["timer", "quiz"]'), ["timer", "quiz"]);
    assert.deepEqual(parseSkillNameList("[]"), []);
  });

  it("围栏/前后废话兜底", () => {
    assert.deepEqual(parseSkillNameList('```json\n["timer"]\n```'), ["timer"]);
    assert.deepEqual(parseSkillNameList('好的：["timer"] 就这样'), ["timer"]);
  });

  it("非法输出整体丢弃（半脏不猜）", () => {
    assert.deepEqual(parseSkillNameList("选 timer 吧"), []);
    assert.deepEqual(parseSkillNameList('{"x": 1}'), []);
    assert.deepEqual(parseSkillNameList('["timer", 5]'), []);
    assert.deepEqual(parseSkillNameList(""), []);
  });
});

describe("B2 分类 fail-open", () => {
  function classifyWith(textOrError: { text: string } | { error: { type: "timeout"; message: string } }) {
    const model = createMockModel(textOrError as never);
    return classifySkills({
      model: model as unknown as LanguageModelV3,
      taskDescription: "建页",
      acceptanceCriteria: [],
      manifest: MANIFEST,
      inheritedNames: [],
    });
  }

  it("合法输出 ⇒ 名单", async () => {
    assert.deepEqual(await classifyWith({ text: '["timer"]' }), ["timer"]);
  });

  it("非法输出 ⇒ []（不抛）", async () => {
    assert.deepEqual(await classifyWith({ text: "随便选一个吧" }), []);
  });

  it("模型抛错（超时）⇒ []（不抛）", async () => {
    assert.deepEqual(await classifyWith({ error: { type: "timeout", message: "timed out" } }), []);
  });
});

describe("B2 全文解析", () => {
  beforeEach(async () => { await removeDirWithRetry(TEST_DIR); });
  afterEach(async () => { await removeDirWithRetry(TEST_DIR); });

  async function writeTimerSkill(body = "计时器全文。"): Promise<void> {
    await fse.outputFile(
      path.join(TEST_DIR, USER, "skills", "timer", "SKILL.md"),
      `---\nname: timer\ndescription: "计时器。"\nversion: 1\n---\n${body}\n`,
      "utf8",
    );
  }

  it("内置查定义表 + 文件读盘", async () => {
    await writeTimerSkill();
    const out = await resolveSkillInstructions({
      names: ["quiz", "timer"],
      dataDir: TEST_DIR,
      userId: USER,
      manifest: MANIFEST,
    });
    assert.deepEqual(out.map((o) => o.name), ["quiz", "timer"]);
    assert.ok((out.find((o) => o.name === "quiz")?.instructions.length ?? 0) > 100);
    assert.equal(out.find((o) => o.name === "timer")?.instructions.trim(), "计时器全文。");
  });

  it("缺失/坏文件/清单外/已继承/重复 ⇒ 跳过", async () => {
    await writeTimerSkill();
    await fse.outputFile(
      path.join(TEST_DIR, USER, "skills", "broken", "SKILL.md"),
      "no frontmatter here",
      "utf8",
    );
    const out = await resolveSkillInstructions({
      names: ["timer", "timer", "ghost", "broken", "quiz"],
      dataDir: TEST_DIR,
      userId: USER,
      manifest: [...MANIFEST, { name: "broken", description: "坏。" }],
      exclude: new Set(["quiz"]),
    });
    assert.deepEqual(out.map((o) => o.name), ["timer"]);
  });
});
