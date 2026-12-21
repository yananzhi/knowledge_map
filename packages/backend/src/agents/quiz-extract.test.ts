import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  extractQuizQuestions,
  formatQuizSummary,
  formatQuizFallback,
  type ExtractedQuestion,
} from "./quiz-extract.js";

// ---------------------------------------------------------------------------
// Test fixtures
// ---------------------------------------------------------------------------

/** A complete quiz HTML with <head> CSS/JS boilerplate + <body> questions.
 *  The <head> is deliberately long (~8500 chars) to simulate the truncation bug. */
const LONG_QUIZ_HTML = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8">
  <title>Test Quiz</title>
  <style>
    body { font-family: sans-serif; }
    .question { margin: 16px 0; }
    .question.correct { background: #e8f5e9; }
    .question.wrong { background: #fce4ec; }
    .submit-btn { padding: 8px 24px; background: #4a90d9; color: #fff; border: none; cursor: pointer; }
    .evaluate-btn { padding: 8px 24px; background: #ff9800; color: #fff; border: none; cursor: pointer; }
    ${"/* padding to make <head> exceed 8000 chars */ ".repeat(50)}
  </style>
  <script>
    function postToHost(action, payload) {
      try { window.parent.postMessage({ action, payload }, "*"); }
      catch (e) { console.warn("postMessage failed:", e); }
    }
    function getAnswers() {
      var answers = {};
      var questions = document.querySelectorAll('[data-q-id]');
      for (var i = 0; i < questions.length; i++) {
        var qId = questions[i].getAttribute('data-q-id');
        var radios = questions[i].querySelectorAll('input[type="radio"]:checked');
        var texts = questions[i].querySelectorAll('input[type="text"], textarea');
        if (radios.length > 0) { answers[qId] = radios[0].value; }
        else if (texts.length > 0 && texts[0].value.trim()) { answers[qId] = texts[0].value.trim(); }
        else { answers[qId] = ""; }
      }
      return answers;
    }
    function checkAnswers() { /* ... */ }
    function evaluateAnswers() { postToHost("evaluate_answers", { answers: getAnswers() }); }
  </script>
</head>
<body>
<h1>小数与分数测验</h1>
<p>来检验一下你的小数与分数知识吧！</p>

<div class="question" data-q-id="Q1" data-answer="A" data-concepts="小数转分数" data-explanation="0.5就是一半，等于1/2">
  <h3>Q1. 0.5 等于哪个分数？</h3>
  <label><input type="radio" name="Q1" value="A"> A. 1/2</label><br>
  <label><input type="radio" name="Q1" value="B"> B. 1/3</label><br>
  <label><input type="radio" name="Q1" value="C"> C. 2/3</label>
</div>

<div class="question" data-q-id="Q2" data-answer="0.25" data-concepts="小数转分数" data-explanation="1/4=0.25">
  <h3>Q2. 1/4 化成小数是多少？</h3>
  <input type="text" name="Q2" placeholder="请输入小数">
</div>

<div class="question" data-q-id="Q3" data-answer="0.75" data-concepts="小数转分数" data-explanation="3/4=0.75">
  <h3>Q3. 3/4 化成小数是多少？</h3>
  <input type="text" name="Q3" placeholder="请输入小数">
</div>

<div class="question" data-q-id="Q4" data-answer="C" data-concepts="循环小数" data-explanation="0.333...约等于1/3">
  <h3>Q4. 0.333... 等于哪个分数？</h3>
  <label><input type="radio" name="Q4" value="A"> A. 1/2</label><br>
  <label><input type="radio" name="Q4" value="B"> B. 2/3</label><br>
  <label><input type="radio" name="Q4" value="C"> C. 1/3</label>
</div>

<div class="question" data-q-id="Q5" data-answer="0.125" data-concepts="小数转分数" data-explanation="1/8=0.125">
  <h3>Q5. 1/8 化成小数是多少？</h3>
  <input type="text" name="Q5" placeholder="请输入小数">
</div>

<button class="submit-btn" onclick="checkAnswers()">提交答案</button>
<button id="evaluate-btn" class="evaluate-btn" style="display:none" onclick="evaluateAnswers()">评估答案</button>
</body>
</html>`;

/** Minimal quiz HTML — no <head>, just body content */
const MINIMAL_QUIZ_HTML = `
<div class="question" data-q-id="Q1" data-answer="B" data-concepts="基础运算">
  <h3>Q1. 1+1=?</h3>
  <label><input type="radio" name="Q1" value="A"> A. 1</label><br>
  <label><input type="radio" name="Q1" value="B"> B. 2</label><br>
  <label><input type="radio" name="Q1" value="C"> C. 3</label>
</div>
<div class="question" data-q-id="Q2" data-answer="A,C" data-concepts="多选">
  <h3>Q2. 以下哪些是偶数？</h3>
  <label><input type="checkbox" name="Q2" value="A"> A. 2</label><br>
  <label><input type="checkbox" name="Q2" value="B"> B. 3</label><br>
  <label><input type="checkbox" name="Q2" value="C"> C. 4</label>
</div>
`;

/** HTML with no question divs at all */
const NO_QUESTIONS_HTML = `<!DOCTYPE html><html><head><style>body{}</style></head><body><p>Just a page</p></body></html>`;

// ---------------------------------------------------------------------------
// Tests: extractQuizQuestions
// ---------------------------------------------------------------------------

describe("extractQuizQuestions", () => {
  it("extracts all questions from long HTML with <head> boilerplate", () => {
    const questions = extractQuizQuestions(LONG_QUIZ_HTML);
    assert.equal(questions.length, 5, "should find 5 questions");

    // Q1 — radio
    const q1 = questions.find((q) => q.question_ref === "Q1");
    assert.ok(q1, "Q1 should exist");
    assert.equal(q1!.question_type, "radio");
    assert.equal(q1!.answer_key, "A");
    assert.deepEqual(q1!.concepts, ["小数转分数"]);
    assert.equal(q1!.explanation, "0.5就是一半，等于1/2");
    assert.equal(q1!.question_text, 'Q1. 0.5 等于哪个分数？');
    assert.equal(q1!.options.length, 3);
    assert.equal(q1!.options[0], "A. 1/2");
    assert.equal(q1!.options[1], "B. 1/3");
    assert.equal(q1!.options[2], "C. 2/3");
  });

  it("extracts text input questions with placeholder", () => {
    const questions = extractQuizQuestions(LONG_QUIZ_HTML);
    const q2 = questions.find((q) => q.question_ref === "Q2");
    assert.ok(q2, "Q2 should exist");
    assert.equal(q2!.question_type, "text");
    assert.equal(q2!.answer_key, "0.25");
    assert.equal(q2!.placeholder, "请输入小数");
    assert.deepEqual(q2!.options, [], "text questions have no options");
  });

  it("extracts from minimal HTML without <body> tags", () => {
    const questions = extractQuizQuestions(MINIMAL_QUIZ_HTML);
    assert.equal(questions.length, 2);

    const q1 = questions.find((q) => q.question_ref === "Q1");
    assert.equal(q1!.question_type, "radio");
    assert.equal(q1!.answer_key, "B");

    const q2 = questions.find((q) => q.question_ref === "Q2");
    assert.equal(q2!.question_type, "checkbox");
    assert.equal(q2!.answer_key, "A,C");
  });

  it("detects checkbox question type", () => {
    const questions = extractQuizQuestions(MINIMAL_QUIZ_HTML);
    const q2 = questions.find((q) => q.question_ref === "Q2");
    assert.equal(q2!.question_type, "checkbox");
    assert.equal(q2!.options.length, 3);
  });

  it("returns empty array for HTML with no questions", () => {
    const questions = extractQuizQuestions(NO_QUESTIONS_HTML);
    assert.deepEqual(questions, []);
  });

  it("returns empty array for empty string", () => {
    const questions = extractQuizQuestions("");
    assert.deepEqual(questions, []);
  });

  it("隐藏的 answer-analysis 解析块不影响题目/选项/答案/知识点/解析提取", () => {
    const html = `<body>
<div class="question" data-q-id="Q1" data-answer="B" data-concepts="小数乘法,小数点位置" data-explanation="先按整数相乘，再数小数位数">
  <h3>Q1. 计算 0.3 × 0.2 = ?</h3>
  <label><input type="radio" name="Q1" value="A"> A. 0.06</label>
  <label><input type="radio" name="Q1" value="B"> B. 6</label>
  <label><input type="radio" name="Q1" value="C"> C. 0.6</label>
  <div class="answer-analysis" data-answer-analysis hidden>
    <div class="answer-analysis-head">答案解析</div>
    <div class="knowledge-point">考察知识点：小数乘法，小数点位置</div>
    <ul class="option-analysis-list">
      <li class="option-analysis" data-option="A"><span class="option-mark">✗ 错误</span>0.06：数错小数位数</li>
      <li class="option-analysis" data-option="B"><span class="option-mark">✓ 正确</span>6：0.3×0.2 末尾的 0 可省略</li>
      <li class="option-analysis" data-option="C"><span class="option-mark">✗ 错误</span>0.6：小数位数算错</li>
    </ul>
    <div class="answer-explanation">解题思路：$0.3 \\times 0.2 = 0.06$ 不对，应该是……</div>
  </div>
</div>
<div class="question" data-q-id="Q2" data-concepts="小数乘法">
  <h3>Q2. 说说小数乘法的计算步骤</h3>
  <textarea name="Q2" placeholder="写出步骤"></textarea>
  <div class="answer-analysis" data-answer-analysis hidden>
    <div class="knowledge-point">考察知识点：小数乘法</div>
    <div class="answer-explanation">先按整数相乘，再数因数中一共有几位小数。</div>
  </div>
</div>
<button class="submit-btn" onclick="checkAnswers()">提交答案</button>
</body>`;
    const questions = extractQuizQuestions(html);
    assert.equal(questions.length, 2, "应仍提取 2 道题");
    const q1 = questions[0]!;
    assert.equal(q1.question_ref, "Q1");
    assert.equal(q1.question_type, "radio");
    assert.equal(q1.answer_key, "B");
    assert.deepEqual(q1.concepts, ["小数乘法", "小数点位置"]);
    assert.equal(q1.explanation, "先按整数相乘，再数小数位数");
    assert.equal(q1.question_text, "Q1. 计算 0.3 × 0.2 = ?");
    assert.deepEqual(q1.options, ["A. 0.06", "B. 6", "C. 0.6"], "选项只能来自 label，不能被隐藏解析块污染");
    const q2 = questions[1]!;
    assert.equal(q2.question_ref, "Q2");
    assert.equal(q2.question_type, "textarea");
    assert.equal(q2.answer_key, null);
    assert.deepEqual(q2.concepts, ["小数乘法"]);
    assert.equal(q2.options.length, 0, "非选择题不应从隐藏解析块产生选项");
  });

  it("handles question with no data-answer (AI-graded)", () => {
    const html = `<body><div class="question" data-q-id="Q1" data-concepts="开放论述"><h3>Q1. 请简述分数的意义</h3><textarea name="Q1" placeholder="至少写50字"></textarea></div></body>`;
    const questions = extractQuizQuestions(html);
    assert.equal(questions.length, 1);
    assert.equal(questions[0].question_type, "textarea");
    assert.equal(questions[0].answer_key, null);
    assert.equal(questions[0].placeholder, "至少写50字");
  });

  it("handles varying attribute order in question divs", () => {
    const html = `<body><div class="question" data-concepts="x" data-q-id="Q1" data-explanation="exp" data-answer="C"><h3>Q1. ?</h3><label><input type="radio" name="Q1" value="C"> C. OK</label></div></body>`;
    const questions = extractQuizQuestions(html);
    assert.equal(questions.length, 1);
    assert.equal(questions[0].question_ref, "Q1");
    assert.equal(questions[0].answer_key, "C");
    assert.equal(questions[0].explanation, "exp");
    assert.deepEqual(questions[0].concepts, ["x"]);
  });
});

// ---------------------------------------------------------------------------
// Tests: formatQuizSummary
// ---------------------------------------------------------------------------

describe("formatQuizSummary", () => {
  it("produces compact text output for LLM prompt", () => {
    const questions: ExtractedQuestion[] = [
      {
        question_ref: "Q1",
        question_type: "radio",
        question_text: '0.5 等于哪个分数？',
        answer_key: "A",
        concepts: ["小数转分数"],
        explanation: "0.5就是一半",
        options: ["A. 1/2", "B. 1/3", "C. 2/3"],
        placeholder: null,
      },
      {
        question_ref: "Q2",
        question_type: "text",
        question_text: '1/4 化成小数是多少？',
        answer_key: "0.25",
        concepts: ["小数转分数"],
        explanation: "1/4=0.25",
        options: [],
        placeholder: "请输入小数",
      },
    ];

    const summary = formatQuizSummary(questions);

    assert.ok(summary.includes("Q1 [radio, answer=A, concepts=小数转分数, explanation=\"0.5就是一半\"]"), "Q1 header should contain metadata");
    assert.ok(summary.includes("题目: 0.5 等于哪个分数？"), "should include question text");
    assert.ok(summary.includes("选项: A. 1/2 | B. 1/3 | C. 2/3"), "should include options");
    assert.ok(summary.includes("Q2 [text, answer=0.25, concepts=小数转分数, explanation=\"1/4=0.25\"]"), "Q2 header");
    assert.ok(summary.includes("提示: 请输入小数"), "should include placeholder");
  });

  it("returns empty string for empty questions array", () => {
    assert.equal(formatQuizSummary([]), "");
  });

  it("omits concepts when empty", () => {
    const questions: ExtractedQuestion[] = [{
      question_ref: "Q1",
      question_type: "radio",
      question_text: "Test?",
      answer_key: "A",
      concepts: [],
      explanation: null,
      options: ["A. Yes"],
      placeholder: null,
    }];
    const summary = formatQuizSummary(questions);
    assert.ok(!summary.includes("concepts="), "should omit concepts when empty");
    assert.ok(!summary.includes("explanation="), "should omit explanation when null");
  });

  it("handles AI-graded question (no answer_key)", () => {
    const questions: ExtractedQuestion[] = [{
      question_ref: "Q10",
      question_type: "textarea",
      question_text: "请简述你的理解",
      answer_key: null,
      concepts: ["开放论述"],
      explanation: null,
      options: [],
      placeholder: "至少50字",
    }];
    const summary = formatQuizSummary(questions);
    assert.ok(summary.includes("Q10 [textarea, concepts=开放论述]"), "should not include answer when null");
  });

  it("produces summary under 5000 chars for 10-question quiz", () => {
    // Generate a 10-question quiz
    const questions: ExtractedQuestion[] = Array.from({ length: 10 }, (_, i) => ({
      question_ref: `Q${i + 1}`,
      question_type: "radio" as const,
      question_text: `第${i + 1}题：这是一个关于知识点的测试问题？`,
      answer_key: String.fromCharCode(65 + (i % 4)),
      concepts: [`知识点${i + 1}`, `概念${i + 1}`],
      explanation: `解析：这道题考察的是知识点${i + 1}的核心内容，需要理解基本原理。`,
      options: ["A. 选项一", "B. 选项二", "C. 选项三", "D. 选项四"],
      placeholder: null,
    }));
    const summary = formatQuizSummary(questions);
    assert.ok(summary.length < 5000, `summary should be under 5000 chars, got ${summary.length}`);
  });
});

// ---------------------------------------------------------------------------
// Tests: formatQuizFallback
// ---------------------------------------------------------------------------

describe("formatQuizFallback", () => {
  it("extracts body content for fallback", () => {
    const html = `<!DOCTYPE html><html><head><style>body{color:red;}</style></head><body><h1>Quiz</h1><div class="question">Q1</div></body></html>`;
    const fallback = formatQuizFallback(html);
    assert.ok(!fallback.includes("<style>"), "should strip <head> content");
    assert.ok(fallback.includes("<h1>Quiz</h1>"), "should include body content");
  });

  it("falls back to full HTML when no <body> tag", () => {
    const html = `<div class="question">Q1</div>`;
    const fallback = formatQuizFallback(html);
    assert.ok(fallback.includes("Q1"));
  });

  it("truncates body content at 8000 chars", () => {
    const longBody = "x".repeat(20000);
    const html = `<html><body>${longBody}</body></html>`;
    const fallback = formatQuizFallback(html);
    assert.ok(fallback.length <= 8000, `fallback should be <= 8000, got ${fallback.length}`);
  });
});
