/**
 * quiz-guard 单元测试 — clearQuizState 持久化函数进守卫名单
 *
 * 框架（buildHtmlDocument）注入的答题状态持久化函数 __saveQuizState /
 * __loadQuizState / clearQuizState 是考试页面状态机制的一部分：clearQuizState
 * 是 LLM 在 body 里可调用的清除按钮钩子，必须禁止 LLM 在 <body> <script> 中
 * 覆盖它（与 checkAnswers/evaluateAnswers 同级别的保护）。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { PROTECTED_FUNCTION_NAMES, detectProtectedFunctionOverrides, isQuizNode, countQuizQuestions, validateQuizBodyHtml } from "./quiz-guard.js";
import { buildHtmlDocument } from "../html-templates.js";

// 线上事故复现体：math-decimal-special-fraction-exercise 正文结构
// ——零 data-q-id ＋ body script 覆盖 checkAnswers（与 map-tools-quiz-contract.test.ts 同构，保持同步）
const EXERCISE_BAD_BODY = `<h1>特殊小数与分数互化·练习</h1>
<div id="quiz">
  <div class="q" data-a="0.125"><p>1. 1/8 化成小数是 ______。</p><input type="text" class="ans"></div>
  <div class="q" data-a="B"><p>2. 下面哪个分数能化成有限小数？</p><input type="text" class="ans"></div>
</div>
<button class="submit-btn" onclick="checkAnswers()">提交答案</button>
<script>
function checkAnswers() {
  var qs = document.querySelectorAll('#quiz .q');
}
</script>`;

// 合规题页：Q1 有 data-answer，Q2 开放问答无 data-answer（合法设计）
const QUIZ_GOOD_BODY = `<h1>特殊小数与分数互化·完整考试</h1>
<div class="question" data-q-id="Q1" data-answer="B" data-concepts="分数化小数"><h3>Q1. …</h3><label><input type="radio" name="Q1" value="A"> A. 0.14</label></div>
<div class="question" data-q-id="Q2" data-concepts="应用"><h3>Q2. …</h3><textarea name="Q2" rows="2"></textarea></div>
<button class="submit-btn" onclick="checkAnswers()">提交答案</button>`;

describe("quiz-guard: clearQuizState 受保护", () => {
  it("clearQuizState 在 PROTECTED_FUNCTION_NAMES 名单中", () => {
    assert.ok(
      (PROTECTED_FUNCTION_NAMES as readonly string[]).includes("clearQuizState"),
      "clearQuizState 应受守卫保护（LLM 不得在 body 覆盖）",
    );
  });

  it("detectProtectedFunctionOverrides 检测 body 中覆盖 clearQuizState 的 <script>", () => {
    const body = `<div>...</div>
<script>
  function clearQuizState() { return true; }
</script>`;
    const overridden = detectProtectedFunctionOverrides(body);
    assert.ok(overridden.includes("clearQuizState"), "应检测到 clearQuizState 覆盖");
  });

  it("detectProtectedFunctionOverrides 对 var 赋值形式也生效", () => {
    const body = `<script>var clearQuizState = function() {};</script>`;
    const overridden = detectProtectedFunctionOverrides(body);
    assert.ok(overridden.includes("clearQuizState"), "var 赋值形式也应检测到");
  });

  it("isQuizNode 仅对 page:quiz 生效（page:exercise 已并入 page:quiz）", () => {
    assert.equal(isQuizNode("page:quiz"), true);
    assert.equal(isQuizNode("page:exercise"), false);
    assert.equal(isQuizNode("page:intro"), false);
  });
});

describe("quiz-guard: 题页结构契约纯函数（线上练习页事故）", () => {
  it("countQuizQuestions 对线上复现体返回 0", () => {
    assert.equal(countQuizQuestions(EXERCISE_BAD_BODY), 0);
  });

  it("countQuizQuestions 对合规题页返回正确个数", () => {
    assert.equal(countQuizQuestions(QUIZ_GOOD_BODY), 2);
  });

  it("countQuizQuestions 对包裹后文档不误报 head 字面量", () => {
    // buildHtmlDocument 注入的 head JS 含 '[data-q-id]' 字符串字面量（多处），
    // 计数必须只认正文元素，不能 grep 整文档。
    assert.equal(countQuizQuestions(buildHtmlDocument("坏页", EXERCISE_BAD_BODY, "n1", "n1.html")), 0);
    assert.equal(countQuizQuestions(buildHtmlDocument("好页", QUIZ_GOOD_BODY, "n2", "n2.html")), 2);
  });

  it("validateQuizBodyHtml 对复现体返回 ok:false ＋ overridden 含 checkAnswers", () => {
    const v = validateQuizBodyHtml(EXERCISE_BAD_BODY);
    assert.equal(v.ok, false);
    assert.equal(v.questionCount, 0);
    assert.ok(v.overridden.includes("checkAnswers"), "应同时检出 body 覆盖 checkAnswers");
  });

  it("validateQuizBodyHtml 对合规题页返回 ok:true（开放题无 data-answer 照样过）", () => {
    const v = validateQuizBodyHtml(QUIZ_GOOD_BODY);
    assert.equal(v.ok, true);
    assert.equal(v.questionCount, 2);
    assert.deepEqual(v.overridden, []);
  });
});

describe("quiz-guard: 计数器边界（隔离评审回归）", () => {
  it("整文档输入 validate 与 fragment 一致（head 真定义不得误判为 body 覆盖）", () => {
    const full = buildHtmlDocument("好页", QUIZ_GOOD_BODY, "n2", "n2.html");
    assert.equal(countQuizQuestions(full), 2);
    assert.equal(validateQuizBodyHtml(full).ok, true);
  });

  it("大写 DATA-Q-ID 照样计数（HTML 属性名大小写不敏感，运行时能命中）", () => {
    assert.equal(countQuizQuestions('<div DATA-Q-ID="Q1">x</div>'), 1);
  });

  it("无引号 data-q-id=Q1 照样计数（合法 HTML）", () => {
    assert.equal(countQuizQuestions("<div data-q-id=Q1>x</div>"), 1);
  });

  it("空值 data-q-id=\"\" 不算题", () => {
    assert.equal(countQuizQuestions('<div data-q-id="">x</div>'), 0);
  });

  it("注释里的示例标签不算题（否则零题坏页套注释即绕过）", () => {
    assert.equal(countQuizQuestions('<!-- 示例：<div data-q-id="Q1"> -->'), 0);
  });

  it("script 字符串里的示例标签不算题", () => {
    assert.equal(
      countQuizQuestions(`<script>var s = '<div data-q-id="Q1">';</script>`),
      0,
    );
  });

  it("data-q-id 之前属性值含 > 不漏数（如 data-explanation=\"3>2\"）", () => {
    assert.equal(
      countQuizQuestions('<div data-explanation="3>2 选大的" data-q-id="Q1">x</div>'),
      1,
    );
  });

  it("my-data-q-id 这类长属性名不算题", () => {
    assert.equal(countQuizQuestions('<div my-data-q-id="Q1">x</div>'), 0);
  });

  it("属性分隔符为制表符/换行时照样计数", () => {
    assert.equal(countQuizQuestions('<div\tdata-q-id="Q1">x</div>'), 1);
    assert.equal(countQuizQuestions('<div\ndata-q-id="Q1">x</div>'), 1);
  });

  it("并发混跑 count 结果各自正确（模块级 /g 正则无 lastIndex 串扰）", async () => {
    const bad = "<div>no questions</div>";
    const jobs = Array.from({ length: 50 }, (_, i) =>
      Promise.resolve(i % 2 === 0 ? countQuizQuestions(QUIZ_GOOD_BODY) : countQuizQuestions(bad)),
    );
    const results = await Promise.all(jobs);
    results.forEach((r, i) => assert.equal(r, i % 2 === 0 ? 2 : 0, `job ${i}`));
  });
});

describe("quiz-guard: 违规文案 determinism（隔离评审回归）", () => {
  it("override-only 违规文案仍含 data-q-id 与 activate_skill(quiz)", async () => {
    const { describeQuizContractViolation } = await import("./quiz-guard.js");
    const s = describeQuizContractViolation({ ok: false, questionCount: 2, overridden: ["checkAnswers"] });
    assert.match(s, /data-q-id/);
    assert.match(s, /activate_skill\(quiz\)/);
  });

  it("矛盾输入（ok:false 但无原因）文案不退化成空壳", async () => {
    const { describeQuizContractViolation } = await import("./quiz-guard.js");
    const s = describeQuizContractViolation({ ok: false, questionCount: 1, overridden: [] });
    assert.ok(!s.includes("失败：。"), `文案退化: ${s}`);
    assert.match(s, /activate_skill\(quiz\)/);
  });
});