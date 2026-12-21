/**
 * 答案解析提示词契约测试：
 * 题页与知识页的提示词都必须明确要求「选择题逐项说明对错 + 考察知识点」，
 * 且知识页规则不依赖共享 CSS 类 / 题页隐藏解析块。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  ANSWER_ANALYSIS_REQUIREMENT_LINES,
  QUIZ_ANSWER_ANALYSIS_STRUCTURE_LINES,
  KNOWLEDGE_PAGE_ANSWER_ANALYSIS_RULES,
} from "./answer-analysis-spec.js";
import { buildQuizContentSpecMarkdown } from "./skills/quiz/content-spec.js";
import { pageGenSpec } from "./sub-agent/page-gen-spec.js";
import {
  INTRO_REQUIREMENTS_SECTION,
  HTML_AUTHORING_RUNN_VARIANTS,
  resolveRunNVariants,
} from "./skills/html-authoring/variants.js";
import { PHYSICS_STATION_SKILL } from "./skills/physics-station/definition.js";
import { REVIEW_QUIZ_SECTION, buildReviewSystemPrompt } from "./skills/review/methodology.js";
import { QUIZ_EVALUATE_PROMPT } from "./quiz-evaluate-prompts.js";

function buildUserPrompt(inputs: Record<string, unknown>): string {
  const prompt = pageGenSpec.buildUserPrompt?.({
    taskId: "answer-analysis-test",
    type: "page-gen",
    description: "测试页面",
    inputs,
    ctx: { userId: "u", dataDir: "d" },
    model: {} as never,
  } as never);
  assert.ok(prompt, "pageGenSpec.buildUserPrompt should return a prompt");
  return prompt;
}

describe("answer-analysis-spec 单源规范", () => {
  it("通用要求覆盖逐项说明、考察知识点、非选择题思路与公式规范", () => {
    const text = ANSWER_ANALYSIS_REQUIREMENT_LINES.join("\n");
    assert.match(text, /逐个选项|逐项/, "应要求选择题逐项说明");
    assert.match(text, /为什么对/, "应要求说明为什么对");
    assert.match(text, /为什么错/, "应要求说明为什么错");
    assert.ok(text.includes("考察知识点"), "应要求写出考察知识点");
    assert.match(text, /非选择题|填空/, "应覆盖非选择题");
    assert.match(text, /关键步骤|思路/, "非选择题应说明关键步骤/思路");
    assert.match(text, /易错/, "非选择题应指出易错点");
    assert.ok(text.includes("$...$"), "应约定 LaTeX 行内公式写法");
    assert.ok(text.includes("$$...$$"), "应约定 LaTeX 行间公式写法");
  });

  it("题页隐藏解析块结构包含全部约定类名与 data 属性", () => {
    const text = QUIZ_ANSWER_ANALYSIS_STRUCTURE_LINES.join("\n");
    for (const anchor of [
      "data-answer-analysis",
      "answer-analysis-head",
      "knowledge-point",
      "option-analysis-list",
      "option-analysis",
      "data-option",
      "answer-explanation",
      "hidden",
    ]) {
      assert.ok(text.includes(anchor), `题页隐藏解析块规范缺少「${anchor}」`);
    }
    assert.ok(text.includes("data-option"), "应约束选项解析逐项对应选项 value");
    assert.ok(text.includes("不要") && text.includes("✓/✗"), "应说明对错标记由框架按 data-answer 自动加，模型不要自己写");
    assert.match(text, /原顺序|选项顺序/, "选项解析应按选项原顺序排列");
    assert.match(text, /严禁.*(?:——|--)\s*正确/, "必须明确禁止在选项文本里重复写「—— 正确」等判断前缀");
    assert.match(text, /(?:——|--)\s*正确.*(?:——|--)\s*错误/, "必须同时点名「—— 正确 / —— 错误」");
    assert.ok(text.includes("只写选项内容与原因"), "规范应限定选项文本只写内容和原因");
    const optionExamples = text
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.startsWith("<li ") && line.includes("data-option="));
    assert.ok(optionExamples.length >= 2, "规范应保留至少两个选项示例");
    for (const line of optionExamples) {
      assert.ok(
        !/正确|错误|✓|✗/.test(line.replace(/data-option="[^"]*"/, "")),
        `选项示例不得包含对错词/符号，避免模型照抄：${line}`,
      );
    }
  });

  it("知识页规则只依赖自包含提示/内联样式，不依赖共享 CSS 类", () => {
    const text = KNOWLEDGE_PAGE_ANSWER_ANALYSIS_RULES;
    assert.ok(text.includes("逐个选项") || text.includes("逐项"), "应要求选择题逐项解析");
    assert.ok(text.includes("考察知识点"), "应要求写出考察知识点");
    assert.match(text, /带答案的题目/, "应限定适用于页面里带答案的题目");
    assert.match(text, /关键步骤|思路/, "非选择题应给出关键步骤/思路");
    assert.ok(text.includes("共享 CSS"), "应明确不依赖新增共享 CSS 类");
    assert.ok(text.includes("<details"), "应允许用 details 折叠且展开后完整");
    assert.ok(!text.includes("data-q-id"), "知识页规则不得依赖题页 data-q-id 契约");
    assert.ok(!text.includes("data-answer-analysis"), "知识页规则不得依赖题页隐藏解析块");
  });

  it("知识页选择题按原选项顺序分析，且每个选项独立成行（移动端可读）", () => {
    const text = KNOWLEDGE_PAGE_ANSWER_ANALYSIS_RULES;
    assert.match(text, /原顺序|A、B、C、D/, "知识页应按选项原顺序逐项分析");
    assert.ok(text.includes("不要把正确项提前"), "不得把正确项提到最前");
    assert.match(text, /单独成行|独立成行|逐项换行|独立段落/, "每个选项应独立成行/段落");
    assert.match(text, /全角空格|同一行/, "应禁止用全角空格把多个选项挤在同一行");
  });
});

describe("题页提示词契约（content-spec / page-gen / review）", () => {
  it("QUIZ_CONTENT_SPEC 包含隐藏解析块、逐项解析、知识点必填与对错题均展示", () => {
    const spec = buildQuizContentSpecMarkdown();
    assert.ok(spec.includes("data-answer-analysis"), "content-spec 应描述隐藏解析块");
    assert.ok(spec.includes("option-analysis"), "content-spec 应描述 option-analysis 结构");
    assert.ok(spec.includes("option-analysis-list"), "content-spec 应描述选项解析列表");
    for (const anchor of ["knowledge-point", "answer-explanation", "data-option"]) {
      assert.ok(spec.includes(anchor), `content-spec 缺少「${anchor}」`);
    }
    assert.ok(spec.includes("必须带 `data-concepts`"), "data-concepts 必须升级为必填");
    assert.ok(spec.includes("逐项") || spec.includes("每个选项"), "应要求逐个选项说明对错");
    assert.ok(spec.includes("考察知识点"), "应要求写出考察知识点");
    assert.ok(spec.includes("原顺序") || spec.includes("选项顺序"), "题页选项解析应按原顺序排列");
    assert.ok(spec.includes("只写选项内容与原因"), "题页选项文本应只写内容和原因，不重复对错前缀");
    assert.ok(spec.includes("答对") && spec.includes("答错"), "应说明提交后答对/答错都展示完整解析");
    assert.ok(!spec.includes("错题会即时显示正确答案和解析"), "旧的「仅错题显示解析」措辞必须移除");
    // 既有契约保持
    for (const anchor of ["data-q-id", "data-answer", "data-explanation", "clearQuizState()"]) {
      assert.ok(spec.includes(anchor), `content-spec 丢失既有契约「${anchor}」`);
    }
  });

  it("page-gen 题页 prompt 注入隐藏解析块与逐项解析要求", () => {
    const userPrompt = buildUserPrompt({
      parentId: "math",
      nodeId: "math-decimal-multiply-exercise-intermediate",
      constraints: { node_type: "page:exercise", difficulty: "intermediate" },
    });
    assert.ok(userPrompt.includes("本页题页规范"), "题页应注入规范段");
    assert.ok(userPrompt.includes("data-answer-analysis"), "题页应要求隐藏解析块");
    assert.ok(userPrompt.includes("option-analysis"), "题页应要求逐项选项解析");
    assert.ok(userPrompt.includes("考察知识点"), "题页应要求知识点");
    assert.ok(userPrompt.includes("必须带 `data-concepts`"), "题页应要求 data-concepts 必填");
  });

  it("page-gen 非题页（知识页）不注入题页规范，但系统提示含带答案题目解析要求", () => {
    const userPrompt = buildUserPrompt({ parentId: "math", nodeId: "math-decimal-multiply-intro" });
    assert.ok(!userPrompt.includes("本页题页规范"), "知识页不应注入题页规范");
    assert.ok(!userPrompt.includes("data-q-id"), "知识页 prompt 不应出现 data-q-id");
    assert.ok(!userPrompt.includes("data-answer-analysis"), "知识页 prompt 不应依赖隐藏解析块");

    const systemPrompt = pageGenSpec.buildSystemPrompt({} as never) ?? "";
    assert.ok(
      systemPrompt.includes("带答案的题目"),
      "page-gen system prompt 应要求知识页带答案题目给出完整解析",
    );
    assert.ok(
      systemPrompt.includes("逐个选项") || systemPrompt.includes("逐项"),
      "page-gen system prompt 应要求选择题逐项说明",
    );
    assert.ok(
      systemPrompt.includes("考察知识点"),
      "page-gen system prompt 应要求说明考察知识点",
    );
    for (const anchor of ["随手出几道简单题", "不要把简单档或挑战档的题混进来"]) {
      assert.ok(systemPrompt.includes(anchor), `现有题页提示词锚点「${anchor}」丢失`);
    }
  });

  it("review quiz 审核清单要求检查逐项解析、知识点与旧解析兜底", () => {
    const prompt = buildReviewSystemPrompt("quiz");
    assert.ok(prompt.includes(REVIEW_QUIZ_SECTION), "review quiz prompt 应包含 REVIEW_QUIZ_SECTION");
    assert.ok(prompt.includes("逐步") || prompt.includes("逐项") || prompt.includes("每个选项"), "应要求审核逐项解析");
    assert.ok(prompt.includes("考察知识点"), "应要求审核考察知识点");
    assert.ok(prompt.includes("data-answer-analysis"), "应提及隐藏解析块的数据属性");
    assert.ok(
      !prompt.includes("如需显示解析，请使用 data-explanation 属性"),
      "旧的「仅 data-explanation」措辞必须更新",
    );
  });
});

describe("知识页提示词契约（html-authoring / physics-station）", () => {
  it("html-authoring 介绍页要求包含带答案题目的完整解析规则", () => {
    assert.ok(INTRO_REQUIREMENTS_SECTION.includes("带答案的题目"), "介绍页要求应覆盖带答案的题目");
    assert.ok(
      INTRO_REQUIREMENTS_SECTION.includes("逐个选项") || INTRO_REQUIREMENTS_SECTION.includes("逐项"),
      "介绍页要求应要求逐项说明",
    );
    assert.ok(INTRO_REQUIREMENTS_SECTION.includes("考察知识点"), "介绍页要求应写出考察知识点");
    assert.ok(INTRO_REQUIREMENTS_SECTION.includes("共享 CSS"), "应明确不依赖共享 CSS 类");
    assert.ok(!INTRO_REQUIREMENTS_SECTION.includes("data-answer-analysis"), "知识页不得依赖题页隐藏解析块");
    assert.ok(!INTRO_REQUIREMENTS_SECTION.includes("data-q-id"), "知识页不得依赖题页 data-q-id");

    const resolved = resolveRunNVariants(HTML_AUTHORING_RUNN_VARIANTS, { pageGenerationStyle: "diagram" });
    assert.ok(resolved.includes("带答案的题目"), "runN variants 求值后应包含解析要求");
    assert.ok(!resolved.includes("{{PAGE_GEN_ITEM"), "占位符应已替换");
  });

  it("physics-station 教学约定要求逐项解释答案与知识点", () => {
    const text = PHYSICS_STATION_SKILL.instructions;
    assert.ok(text.includes("考察知识点"), "物理精讲应要求写出考察知识点");
    assert.match(text, /逐个选项|逐项/, "物理精讲应要求逐项解析");
    assert.ok(!text.includes("逐项解释答案"), "笼统旧措辞应被替换");
  });
});

describe("AI 评估 analysis 提示词增强", () => {
  it("analysis 要求选择题逐项说明对错 + 知识点，非选择题给关键步骤 + 知识点", () => {
    assert.ok(QUIZ_EVALUATE_PROMPT.includes("逐个选项"), "评估解析应要求逐项说明选项");
    assert.ok(QUIZ_EVALUATE_PROMPT.includes("考察知识点"), "评估解析应写出考察知识点");
    assert.ok(
      QUIZ_EVALUATE_PROMPT.includes("关键步骤") || QUIZ_EVALUATE_PROMPT.includes("解题思路"),
      "非选择题应给关键步骤/思路",
    );
    for (const field of ["question_results:", "analysis:", "user_answer:"]) {
      assert.ok(QUIZ_EVALUATE_PROMPT.includes(field), `既有输出 schema 字段「${field}」不得改动`);
    }
  });
});
