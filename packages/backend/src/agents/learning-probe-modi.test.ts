/**
 * TDD: 摸底卷改造 — 仅选择题 + 必含“我不会” + quiz HTML
 * 当前代码未满足，测试应失败（BUG: 标记后改为期望行为）
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { LLMConfig } from "../services/llm/llm.js";
import { generateProbeQuestions } from "./learning-probe.js";
import { createMockModel } from "./mock-llm.js";

// 模拟 LLM 返回：2 个 choice，但都不含“我不会”；另一个返回混有 judge
const CHOICE_WITHOUT_WOBUHUI = JSON.stringify({
  questions: [
    { concept: "线段", type: "choice", question: "哪是线段？", options: ["A 光线", "B 曲线", "C 尺子边", "D 直线"] },
    { concept: "角的认识", type: "choice", question: "剪刀张角是角吗？", options: ["A 对", "B 错", "C 不确定", "D 直角"] },
  ],
});

const MIXED_TYPES = JSON.stringify({
  questions: [
    { concept: "线段", type: "judge", question: "线段有两端点，对吗？", options: null },
    { concept: "角的认识", type: "short_answer", question: "什么是角？", options: null },
  ],
});

describe("learning-probe 摸底卷改造", () => {
  it("只应产出 choice 题且每题末项为“我不会”", async () => {
    const r = await generateProbeQuestions(["线段", "角的认识"], {} as LLMConfig, {
      modelOverride: createMockModel({ text: CHOICE_WITHOUT_WOBUHUI }) as unknown as import("@ai-sdk/provider").LanguageModelV3,
    });
    assert.equal(r.isFallback, false);
    for (const q of r.questions) {
      assert.equal(q.type, "choice", "必须仅 choice");
      assert.ok(q.options && q.options.length === 4, "每题 4 选项");
      const last = q.options![q.options!.length - 1];
      assert.match(last, /我不会|还没学过|不确定/, "末项须为“我不会”类");
    }
  });

  it("judge/short_answer 应自动转为 choice（含我不会）", async () => {
    const r = await generateProbeQuestions(["线段", "角的认识"], {} as LLMConfig, {
      modelOverride: createMockModel({ text: MIXED_TYPES }) as unknown as import("@ai-sdk/provider").LanguageModelV3,
    });
    // 非 choice 自动转为 choice（兼容旧录制），仍应产出 2 题且含“我不会”
    assert.equal(r.isFallback, false);
    assert.equal(r.questions.length, 2);
    for (const q of r.questions) {
      assert.equal(q.type, "choice");
      assert.ok(q.options && q.options.includes("我不会（还没学过）"));
    }
  });

  it("buildProbeQuizHtml 生成标准测验页（choice 4 选项、data-answer 不为我不会、含按钮）", async () => {
    const { buildProbeQuizHtml } = await import("./learning-probe.js");
    const r = await generateProbeQuestions(["线段"], {} as LLMConfig, {
      modelOverride: createMockModel({ text: CHOICE_WITHOUT_WOBUHUI }) as unknown as import("@ai-sdk/provider").LanguageModelV3,
    });
    assert.equal(r.isFallback, false);
    const html = buildProbeQuizHtml(r.questions, { title: "测试卷" });
    assert.match(html, /data-q-id="Q1"/);
    assert.match(html, /data-answer="[ABC]"/, "data-answer 为 A/B/C 之一");
    assert.ok(!html.includes('data-answer="D"'), "末项我不会不能为正确答案");
    assert.match(html, /我不会/);
    assert.match(html, /checkAnswers\(\)/);
    assert.match(html, /evaluateAnswers\(\)/);
    assert.match(html, /data-concepts="线段"/);
  });
});
