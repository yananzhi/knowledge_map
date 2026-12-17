import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { buildVizHtmlDocument, buildHtmlDocument } from "./tools.js";

describe("buildVizHtmlDocument", () => {
  it("wraps fragment input in full HTML document", () => {
    const fragment = "<style>.box{color:red}</style><div>Hello</div><script>console.log(1)</script>";
    const result = buildVizHtmlDocument("Test", fragment);
    assert.ok(result.includes("<!DOCTYPE html>"));
    assert.ok(result.includes("<html"));
    assert.ok(result.includes("<head>"));
    assert.ok(result.includes("<body>"));
    assert.ok(result.includes(".box"));
    assert.ok(result.includes("Hello"));
    // No ResizeObserver (removed)
    assert.ok(!result.includes("ResizeObserver"));
    assert.ok(!result.includes("viz_resize"));
  });

  it("returns complete HTML document as-is", () => {
    const fullDoc = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8">
  <title>My Viz</title>
  <style>.custom{color:blue}</style>
</head>
<body><div class="custom">Content</div></body>
</html>`;
    const result = buildVizHtmlDocument("Test", fullDoc);
    assert.ok(result.includes("<!DOCTYPE html>"));
    assert.ok(result.includes("<html"));
    assert.ok(result.includes(".custom"));
    assert.ok(result.includes("Content"));
    assert.ok(!result.includes("ResizeObserver"));
  });

  it("strips markdown fences and truncates trailing explanation", () => {
    const llmOutput = `\`\`\`html
<style>.demo{color:red}</style>
<div class="demo">Hello</div>
<script>console.log('hi')</script>
\`\`\`

This is an explanation that the LLM appended after the code block.
It should be removed.`;
    const result = buildVizHtmlDocument("Test", llmOutput);
    assert.ok(result.includes("<!DOCTYPE html>"));
    assert.ok(result.includes(".demo"));
    assert.ok(result.includes("Hello"));
    assert.ok(!result.includes("This is an explanation"));
    assert.ok(!result.includes("appended after"));
  });

  it("truncates content after last </script> tag when no fence wrapping", () => {
    const llmOutput = `<style>.box{color:red}</style>
<div class="box">Hello</div>
<script>console.log(1)</script>
\`\`\`
Some trailing text that should be removed`;
    const result = buildVizHtmlDocument("Test", llmOutput);
    assert.ok(result.includes(".box"));
    assert.ok(result.includes("Hello"));
    assert.ok(!result.includes("Some trailing text"));
    assert.ok(!result.includes("```"));
  });

  it("fragment output does not inject ResizeObserver or viz_resize", () => {
    const fragment = "<div>No resize code</div>";
    const result = buildVizHtmlDocument("Test", fragment);
    assert.ok(!result.includes("ResizeObserver"));
    assert.ok(!result.includes("viz_resize"));
  });
});

describe("buildHtmlDocument: quiz two-step flow", () => {
  it("includes checkAnswers() function in script block", () => {
    const result = buildHtmlDocument("Test", "<div>body</div>");
    assert.ok(result.includes("function checkAnswers()"), "should include checkAnswers function");
  });

  it("includes evaluateAnswers() function in script block", () => {
    const result = buildHtmlDocument("Test", "<div>body</div>");
    assert.ok(result.includes("function evaluateAnswers()"), "should include evaluateAnswers function");
  });

  it("includes .question.correct CSS", () => {
    const result = buildHtmlDocument("Test", "<div>body</div>");
    assert.ok(result.includes(".question.correct"), "should include .question.correct CSS");
  });

  it("includes .question.wrong CSS", () => {
    const result = buildHtmlDocument("Test", "<div>body</div>");
    assert.ok(result.includes(".question.wrong"), "should include .question.wrong CSS");
  });

  it("includes .question.pending CSS", () => {
    const result = buildHtmlDocument("Test", "<div>body</div>");
    assert.ok(result.includes(".question.pending"), "should include .question.pending CSS");
  });

  it("includes .evaluate-btn CSS", () => {
    const result = buildHtmlDocument("Test", "<div>body</div>");
    assert.ok(result.includes(".evaluate-btn"), "should include .evaluate-btn CSS");
  });

  it("includes .quiz-result CSS", () => {
    const result = buildHtmlDocument("Test", "<div>body</div>");
    assert.ok(result.includes(".quiz-result"), "should include .quiz-result CSS");
  });

  it("evaluateAnswers calls postToHost with evaluate_answers action", () => {
    const result = buildHtmlDocument("Test", "<div>body</div>");
    assert.ok(result.includes('"evaluate_answers"'), "evaluateAnswers should post evaluate_answers action");
  });

  it("retains submitAnswers function for backward compatibility", () => {
    const result = buildHtmlDocument("Test", "<div>body</div>");
    assert.ok(result.includes("function submitAnswers("), "should retain submitAnswers for old quiz pages");
  });

  it("checkAnswers shows correct answer and explanation for wrong answers", () => {
    const result = buildHtmlDocument("Test", "<div>body</div>");
    assert.ok(result.includes("data-answer"), "checkAnswers should reference data-answer to show correct answer");
    assert.ok(result.includes("data-explanation"), "checkAnswers should reference data-explanation to show explanation");
    assert.ok(result.includes("correct-answer-box"), "should have CSS class for correct answer display");
    assert.ok(result.includes("explanation-box"), "should have CSS class for explanation display");
  });

  it("checkAnswers re-renders LaTeX after dynamic DOM insertion", () => {
    const result = buildHtmlDocument("Test", "<div>body</div>");
    // checkAnswers() inserts DOM dynamically (correct-answer-box, explanation-box, quiz-result)
    // which may contain LaTeX ($...$). KaTeX/MathJax only auto-render on page load,
    // so checkAnswers() MUST call renderMath() at the end to re-render new LaTeX.
    const checkAnswersFn = result.match(/function checkAnswers\(\) \{[\s\S]*?\n    \}/)?.[0];
    assert.ok(checkAnswersFn, "should find checkAnswers function");
    assert.ok(
      checkAnswersFn.includes("renderMath("),
      "checkAnswers() must call renderMath() after DOM insertion to re-render LaTeX in dynamically added elements",
    );
  });

  it("buildHtmlDocument includes MutationObserver auto-render system", () => {
    const result = buildHtmlDocument("Test", "<div>body</div>");
    assert.ok(result.includes("MutationObserver"), "should include MutationObserver");
    assert.ok(result.includes("__onKatexReady"), "should include __onKatexReady for deferred rendering");
    assert.ok(result.includes("__initMathObserver"), "should include __initMathObserver");
    assert.ok(result.includes("__isInsideKatex"), "should include __isInsideKatex for infinite loop prevention");
  });

  it("buildHtmlDocument KaTeX onload includes __onKatexReady", () => {
    const result = buildHtmlDocument("Test", "<div>body</div>");
    const onloadMatch = result.match(/onload="[^"]*__onKatexReady/);
    assert.ok(onloadMatch, "KaTeX auto-render onload should call __onKatexReady()");
  });

  it("includes quiz state persistence: save/load/clear functions", () => {
    const result = buildHtmlDocument("Test", "<div>body</div>");
    assert.ok(result.includes("function __saveQuizState"), "should include __saveQuizState (auto-save to localStorage)");
    assert.ok(result.includes("function __loadQuizState"), "should include __loadQuizState (restore on load)");
    assert.ok(result.includes("function clearQuizState"), "should include clearQuizState (clear button hook)");
  });

  it("quiz state key is isolated per node (quiz-state-{nodeId})", () => {
    const result = buildHtmlDocument("Test", "<div>body</div>", "math-fraction-quiz", "math-fraction-quiz.html");
    assert.ok(result.includes("quiz-state-math-fraction-quiz"), "localStorage key should embed nodeId for per-node isolation");
    assert.ok(result.includes("localStorage.setItem"), "should write to localStorage");
    assert.ok(result.includes("localStorage.getItem"), "should read from localStorage");
  });

  it("includes .clear-btn CSS for the clear-state button", () => {
    const result = buildHtmlDocument("Test", "<div>body</div>");
    assert.ok(result.includes(".clear-btn"), "should include .clear-btn CSS for the clear-answers button");
  });
});

describe("buildVizHtmlDocument: LaTeX auto-render system", () => {
  it("includes MutationObserver auto-render system", () => {
    const result = buildVizHtmlDocument("Test", "<div>body</div>");
    assert.ok(result.includes("MutationObserver"), "should include MutationObserver");
    assert.ok(result.includes("__onKatexReady"), "should include __onKatexReady for deferred rendering");
    assert.ok(result.includes("__initMathObserver"), "should include __initMathObserver");
    assert.ok(result.includes("__isInsideKatex"), "should include __isInsideKatex for infinite loop prevention");
  });

  it("KaTeX onload includes __onKatexReady", () => {
    const result = buildVizHtmlDocument("Test", "<div>body</div>");
    const onloadMatch = result.match(/onload="[^"]*__onKatexReady/);
    assert.ok(onloadMatch, "KaTeX auto-render onload should call __onKatexReady()");
  });
});

describe("buildHtmlDocument: over-escaped LaTeX normalization", () => {
  it("collapses double-backslash commands in body to single backslash", () => {
    // Actual chars in body: $S = 3.14 \\times 2 \\times 2$ (LLM over-escaping, 2026-09-07)
    const result = buildHtmlDocument("Test", "<p>面积 $S = 3.14 \\\\times 2 \\\\times 2 = 12.56$ 平方米</p>");
    assert.ok(result.includes("$S = 3.14 \\times 2 \\times 2 = 12.56$"), "double backslash should collapse to single");
    assert.ok(!result.includes("\\\\times"), "no double-backslash command should remain");
  });

  it("leaves correct single-backslash commands untouched", () => {
    const body = "<p>周长 $C = \\pi \\times d$，$3.14 \\times 2 = 6.28$ 米</p>";
    const result = buildHtmlDocument("Test", body);
    assert.ok(result.includes(body), "correct LaTeX must pass through byte-identical");
  });

  it("preserves genuine LaTeX line breaks", () => {
    const body = "<p>$$a \\\\ b$$</p>";
    const result = buildHtmlDocument("Test", body);
    assert.ok(result.includes(body), "real \\\\ newline must survive");
  });

  it("collapses double-backslash commands in viz fragments too", () => {
    const result = buildVizHtmlDocument("Test", "<p>$S = 3.14 \\\\times 2 \\\\times 2$</p>");
    assert.ok(result.includes("$S = 3.14 \\times 2 \\times 2$"), "viz path should normalize as well");
    assert.ok(!result.includes("\\\\times"), "no double-backslash command should remain");
  });
});
