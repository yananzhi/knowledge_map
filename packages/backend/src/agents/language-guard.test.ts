/**
 * language-guard 中英文混用程序检查 TDD（增量：叙述文本禁止中英文混用）。
 *
 * BUG 复现："现实里 where 用到？"类混用 dev 无任何检查，直接放行。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  checkMixedLanguageNarrative,
  stripNonNarrative,
  findMixedLangSpans,
  judgeMixedLanguageWithLLM,
  guardMixedLanguage,
} from "./language-guard.js";
import { createMockModel } from "./mock-llm.js";
import type { GuardContext } from "./guard.js";

describe("language-guard（中英文混用程序检查）", () => {
  it("中文句中误插英文疑问词应检出（现实里 where 用到？）", () => {
    const r = checkMixedLanguageNarrative("<p>现实里 where 用到？</p>", { subjectId: "math" });
    assert.equal(r.verdict, "uncertain");
    assert.ok(
      (r.spans ?? []).some((s) => s.token === "where"),
      `应检出 where，实际：${JSON.stringify(r.spans)}`,
    );
  });

  it("中文句中误插英文名词应检出（这个 case 很简单）", () => {
    const r = checkMixedLanguageNarrative("<p>这个 case 很简单。</p>", { subjectId: "science" });
    assert.equal(r.verdict, "uncertain");
  });

  it("纯中文叙述放行", () => {
    const r = checkMixedLanguageNarrative("<h1>温度与温度计</h1><p>温度表示有多热。</p>", { subjectId: "science" });
    assert.equal(r.verdict, "allow");
  });

  it("LaTeX 公式不触发（$x+y$ 求解）", () => {
    const r = checkMixedLanguageNarrative("<p>求解 $x+y=5$ 的正整数解。</p>", { subjectId: "math" });
    assert.equal(r.verdict, "allow");
  });

  it("script 代码块不触发（const where = 1）", () => {
    const r = checkMixedLanguageNarrative(
      "<script>(function(){var where = 1;})();</script><p>现实应用很广。</p>",
      { subjectId: "math" },
    );
    assert.equal(r.verdict, "allow");
  });

  it("单字母数学变量不触发（设 x 为未知数）", () => {
    const r = checkMixedLanguageNarrative("<p>设 x 为未知数，列出方程。</p>", { subjectId: "math" });
    assert.equal(r.verdict, "allow");
  });

  it("英语学科整页豁免（英文叙述合法）", () => {
    const r = checkMixedLanguageNarrative("<p>Apple is red. Where is the apple?</p>", { subjectId: "english" });
    assert.equal(r.verdict, "allow");
  });

  it("题号 Q1 / 数字组合不触发", () => {
    const r = checkMixedLanguageNarrative("<h3>Q1. 把分数通分后分别是？</h3>", { subjectId: "math" });
    assert.equal(r.verdict, "allow");
  });

  it("stripNonNarrative 去掉标签与 LaTeX 只留叙述", () => {
    const text = stripNonNarrative('<p>你好</p><script>var a=1;</script>求解 $x^2$ 吧');
    assert.ok(text.includes("你好"), `应保留叙述，实际：${text}`);
    assert.ok(!text.includes("var a"), "应去掉 script");
    assert.ok(!text.includes("$x^2$"), "应去掉 LaTeX");
  });

  it("findMixedLangSpans 上下文无中文不算混用（纯英文句）", () => {
    const spans = findMixedLangSpans("Click the button to start.");
    assert.equal(spans.length, 0, `纯英文句不应检出，实际：${JSON.stringify(spans)}`);
  });
});

describe("language-guard（LLM 终判与 guard 接线）", () => {
  const spans = [{ token: "where", context: "现实里 where 用到", index: 3 }];

  function judgeCtx(text: string): GuardContext {
    return {
      userId: "user1",
      traceId: "t_test",
      sessionToolCalls: [],
      llmConfig: {},
      modelOverride: createMockModel({ text }),
    };
  }

  it("judge has_issue=true → 有问题", async () => {
    const r = await judgeMixedLanguageWithLLM(
      spans, {},
      createMockModel({ text: `{"has_issue": true, "offending": ["where"], "suggestion": "改为哪里"}` }),
    );
    assert.equal(r.hasIssue, true);
    assert.deepEqual(r.offending, ["where"]);
  });

  it("judge has_issue=false → 放行", async () => {
    const r = await judgeMixedLanguageWithLLM(
      spans, {},
      createMockModel({ text: `{"has_issue": false}` }),
    );
    assert.equal(r.hasIssue, false);
  });

  it("judge 非 JSON → fail-open 放行", async () => {
    const r = await judgeMixedLanguageWithLLM(
      spans, {},
      createMockModel({ text: "抱歉我无法判断" }),
    );
    assert.equal(r.hasIssue, false);
  });

  it("guardMixedLanguage：可疑 + judge 有问题 → 拒绝并给出修正指引", async () => {
    const ctx = judgeCtx(`{"has_issue": true, "offending": ["where"], "suggestion": "改为哪里"}`);
    const r = await guardMixedLanguage("<p>现实里 where 用到？</p>", "math", ctx);
    assert.ok(r, "应返回拒绝结果");
    assert.equal(r!.allowed, false);
    assert.ok(r!.reason?.includes("where"), `reason 应点名问题词，实际：${r!.reason}`);
  });

  it("guardMixedLanguage：可疑 + judge 无问题 → 放行（null）", async () => {
    const ctx = judgeCtx(`{"has_issue": false}`);
    const r = await guardMixedLanguage("<p>这个 case 很简单。</p>", "science", ctx);
    assert.equal(r, null);
  });

  it("guardMixedLanguage：无 llmConfig 降级放行（null）", async () => {
    const ctx: GuardContext = { userId: "user1", traceId: "t_test", sessionToolCalls: [] };
    const r = await guardMixedLanguage("<p>现实里 where 用到？</p>", "math", ctx);
    assert.equal(r, null);
  });

  it("guardMixedLanguage：干净文本直接放行（null，不调 LLM）", async () => {
    let called = false;
    const model = createMockModel({
      text: `{"has_issue": true}`,
      onCallOptions: () => { called = true; },
    });
    const ctx: GuardContext = {
      userId: "user1", traceId: "t_test", sessionToolCalls: [],
      llmConfig: {}, modelOverride: model,
    };
    const r = await guardMixedLanguage("<p>温度表示有多热。</p>", "science", ctx);
    assert.equal(r, null);
    assert.equal(called, false, "干净文本不应调 LLM");
  });
});
