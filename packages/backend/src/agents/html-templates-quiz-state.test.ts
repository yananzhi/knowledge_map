/**
 * quiz 答题状态持久化（localStorage）注入 JS 的行为级单元测试。
 *
 * 后端测试环境没有 jsdom：这里用轻量 FakeDocument/FakeStorage + new Function
 * 沙箱执行 buildHtmlDocument 注入的 <head> 脚本，验证保存/恢复/清除的运行时行为
 * （文本存在性断言在 html-utils.test.ts，这里验证真实执行语义）。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { buildHtmlDocument, buildIntroPageWithViz } from "./html-templates.js";
import { reviewSpec } from "./sub-agent/review-spec.js";

// ---------------------------------------------------------------------------
// Fake DOM / Storage
// ---------------------------------------------------------------------------

class FakeStorage {
  data = new Map<string, string>();
  getCalls = 0;
  throwOnSet = false;
  throwOnGet = false;
  throwOnRemove = false;
  getItem(key: string): string | null {
    this.getCalls++;
    if (this.throwOnGet) throw new Error("SecurityError: localStorage denied");
    return this.data.get(key) ?? null;
  }
  setItem(key: string, value: string): void {
    if (this.throwOnSet) throw new Error("QuotaExceededError");
    this.data.set(key, value);
  }
  removeItem(key: string): void {
    if (this.throwOnRemove) throw new Error("SecurityError: localStorage denied");
    this.data.delete(key);
  }
}

class FakeClassList {
  private readonly values = new Set<string>();
  add(...names: string[]): void {
    for (const name of names) {
      if (name) this.values.add(name);
    }
  }
  remove(...names: string[]): void {
    for (const name of names) this.values.delete(name);
  }
  contains(name: string): boolean {
    return this.values.has(name);
  }
  clear(): void {
    this.values.clear();
  }
  toString(): string {
    return [...this.values].join(" ");
  }
}

function matchesSimpleSelector(el: FakeElement, selector: string): boolean {
  const parts = selector.split(",").map((s) => s.trim()).filter(Boolean);
  return parts.some((part) => {
    if (part.startsWith(".")) {
      return el.classList.contains(part.slice(1));
    }
    if (part.startsWith("[") && part.endsWith("]")) {
      return part.slice(1, -1) in el.attrs;
    }
    if (part.startsWith("#")) {
      return el.id === part.slice(1);
    }
    return false;
  });
}

class FakeElement {
  tagName = "DIV";
  nodeType = 1;
  type = "";
  value = "";
  checked = false;
  disabled = false;
  hidden = false;
  textContent = "";
  title = "";
  style: Record<string, string> = {};
  dataset: Record<string, string> = {};
  innerHTML = "";
  removed = false;
  parentNode: FakeElement | { insertBefore: (el: FakeElement) => void } = { insertBefore: () => {} };
  attrs: Record<string, string> = {};
  selMap: Record<string, FakeElement[]> = {};
  children: FakeElement[] = [];
  classList = new FakeClassList();
  private idVal = "";
  private classNameVal = "";

  constructor(tagName = "DIV") {
    this.tagName = tagName;
  }

  set id(v: string) {
    this.idVal = v;
    if (this.onIdSet) this.onIdSet(v);
  }
  get id(): string {
    return this.idVal;
  }
  get className(): string {
    return this.classNameVal || this.classList.toString();
  }
  set className(v: string) {
    this.classNameVal = v;
    this.classList.clear();
    this.classList.add(...v.split(/\s+/).filter(Boolean));
  }
  get firstChild(): FakeElement | null {
    return this.children[0] ?? null;
  }
  onIdSet: ((id: string) => void) | undefined;

  getAttribute(name: string): string | null {
    return this.attrs[name] ?? null;
  }
  setAttribute(name: string, value: string): void {
    this.attrs[name] = value;
    if (name === "hidden") this.hidden = true;
  }
  querySelectorAll(sel: string): FakeElement[] {
    const result: FakeElement[] = [];
    for (const el of this.selMap[sel] ?? []) {
      if (!el.removed) result.push(el);
    }
    for (const child of this.children) {
      if (!child.removed && matchesSimpleSelector(child, sel)) result.push(child);
    }
    return result;
  }
  querySelector(sel: string): FakeElement | null {
    return this.querySelectorAll(sel)[0] ?? null;
  }
  addEventListener(): void {}
  remove(): void {
    this.removed = true;
    if (Array.isArray(this.children)) {
      this.children = [];
    }
  }
  removeAttribute(name: string): void {
    delete this.attrs[name];
    if (name === "title") this.title = "";
    if (name === "hidden") this.hidden = false;
  }
  appendChild(child: FakeElement | { textContent?: string }): void {
    if (!(child instanceof FakeElement)) {
      if (child && typeof child.textContent === "string") this.innerHTML += child.textContent;
      return;
    }
    if (!child.removed) this.children.push(child);
    child.parentNode = this as unknown as FakeElement;
  }
  insertBefore(child: FakeElement, ref: FakeElement | null): void {
    child.parentNode = this;
    if (!ref) {
      this.children.push(child);
      return;
    }
    const index = this.children.indexOf(ref);
    if (index >= 0) this.children.splice(index, 0, child);
    else this.children.push(child);
  }
}

class FakeDocument {
  body: FakeElement | null = new FakeElement("BODY");
  listeners: string[] = [];
  questions: FakeElement[] = [];
  submitBtns: FakeElement[] = [];
  byId: Record<string, FakeElement> = {};

  addEventListener(type: string): void {
    this.listeners.push(type);
  }
  querySelectorAll(sel: string): FakeElement[] {
    if (sel === "[data-q-id]") return this.questions;
    if (sel === ".submit-btn") return this.submitBtns;
    return [];
  }
  querySelector(sel: string): FakeElement | null {
    if (sel === ".submit-btn") return this.submitBtns[0] ?? null;
    return null;
  }
  getElementById(id: string): FakeElement | null {
    return this.byId[id] ?? null;
  }
  createElement(tag: string): FakeElement {
    const el = new FakeElement(tag.toUpperCase());
    el.onIdSet = (id: string) => {
      this.byId[id] = el;
    };
    el.parentNode = { insertBefore: (newEl: FakeElement) => { this.body?.appendChild(newEl); } };
    return el;
  }
  createTextNode(text: string): { nodeType: number; textContent: string } {
    return { nodeType: 3, textContent: text };
  }
}

function makeInput(type: string, value: string, checked = false): FakeElement {
  const el = new FakeElement("INPUT");
  el.type = type;
  el.value = value;
  el.checked = checked;
  return el;
}

function makeOptionAnalysis(option: string, existingMark?: string): FakeElement {
  const li = new FakeElement("LI");
  li.classList.add("option-analysis");
  li.attrs["data-option"] = option;
  if (existingMark !== undefined) {
    const mark = new FakeElement("SPAN");
    mark.classList.add("option-mark");
    mark.textContent = existingMark;
    li.appendChild(mark);
  }
  return li;
}

function makeAnalysisBlock(options: Array<{ option: string; existingMark?: string }> = [], hidden = true): {
  block: FakeElement;
  items: FakeElement[];
} {
  const block = new FakeElement("DIV");
  block.classList.add("answer-analysis");
  block.attrs["data-answer-analysis"] = "";
  block.hidden = hidden;
  if (hidden) block.attrs["hidden"] = "";
  const items = options.map(({ option, existingMark }) => makeOptionAnalysis(option, existingMark));
  block.selMap[".option-analysis"] = items;
  block.selMap[".option-analysis-list"] = [];
  block.selMap[".knowledge-point"] = [];
  block.selMap[".answer-explanation"] = [];
  return { block, items };
}

function makeQuestion(
  qId: string,
  parts: {
    radios?: FakeElement[];
    checkboxes?: FakeElement[];
    texts?: FakeElement[];
    selects?: FakeElement[];
    answer?: string;
    concepts?: string;
    explanation?: string;
    analysis?: { block: FakeElement; items: FakeElement[] };
    analysisBlock?: FakeElement;
  },
): FakeElement {
  const q = new FakeElement("DIV");
  q.attrs["data-q-id"] = qId;
  if (parts.answer !== undefined) q.attrs["data-answer"] = parts.answer;
  if (parts.concepts !== undefined) q.attrs["data-concepts"] = parts.concepts;
  if (parts.explanation !== undefined) q.attrs["data-explanation"] = parts.explanation;
  const radios = parts.radios ?? [];
  const checkboxes = parts.checkboxes ?? [];
  const texts = parts.texts ?? [];
  const selects = parts.selects ?? [];
  const analysisBlock = parts.analysis?.block ?? parts.analysisBlock;
  q.selMap = {
    'input[type="radio"]': radios,
    'input[type="checkbox"]': checkboxes,
    'input[type="text"], textarea': texts,
    select: selects,
    'input[type="radio"]:checked': [],
    'input[type="checkbox"]:checked': [],
    'input[type="radio"], input[type="checkbox"]': [...radios, ...checkboxes],
    ".result-icon": [],
    ".correct-answer-box, .explanation-box": [],
    "[data-answer-analysis]": analysisBlock ? [analysisBlock] : [],
  };
  if (analysisBlock) {
    q.appendChild(analysisBlock);
  }
  q.querySelectorAll = (sel: string): FakeElement[] => {
    if (sel === 'input[type="radio"]:checked') return radios.filter(r => r.checked);
    if (sel === 'input[type="checkbox"]:checked') return checkboxes.filter(c => c.checked);
    if (sel === 'input[type="radio"]') return radios.filter(r => !r.removed);
    if (sel === 'input[type="checkbox"]') return checkboxes.filter(c => !c.removed);
    if (sel === 'input[type="text"]') return texts.filter(t => !t.removed);
    const base = (q.selMap[sel] ?? []).filter((el) => !el.removed);
    for (const child of q.children) {
      if (!child.removed && matchesSimpleSelector(child, sel) && !base.includes(child)) {
        base.push(child);
      }
    }
    return base;
  };
  q.querySelector = (sel: string): FakeElement | null => {
    const list = q.querySelectorAll(sel);
    return list.length > 0 ? list[0] : null;
  };
  return q;
}

interface QuizHooks {
  save: () => void;
  load: () => void;
  clear: () => void;
  check: () => void;
  evaluate: () => void;
  key: () => string;
  postMessages: Array<{ action: string; payload: unknown }>;
  setKatexReady: () => void;
  mathQueueLength: () => number;
}

/** 提取 buildHtmlDocument 注入的 <head> 主脚本并用 new Function 沙箱执行 */
function runHeadScript(
  doc: FakeDocument,
  ls: FakeStorage,
  opts?: { renderMathInElement?: (target: unknown, options: unknown) => void },
): QuizHooks {
  const html = buildHtmlDocument("Test", "<div>body</div>", "node-a", "node-a.html");
  const start = html.indexOf("function postToHost");
  assert.ok(start > 0, "head script not found in buildHtmlDocument output");
  const end = html.indexOf("</script>", start);
  const script = html.slice(start, end);

  const postMessages: Array<{ action: string; payload: unknown }> = [];
  const sandboxWindow = {
    parent: { postMessage: (msg: { action: string; payload: unknown }) => { postMessages.push(msg); } },
    location: { origin: "http://sandbox.test" },
  };
  const factory = new Function(
    "document",
    "localStorage",
    "window",
    "Node",
    "MutationObserver",
    "console",
    "requestAnimationFrame",
    "renderMathInElement",
    `${script}
;return {
  save: __saveQuizState,
  load: __loadQuizState,
  clear: clearQuizState,
  check: checkAnswers,
  evaluate: evaluateAnswers,
  key: __quizStateKey,
  setKatexReady: function() { __katexReady = true; },
  mathQueueLength: function() { return __katexQueue.length; },
};`,
  );
  const hooks = factory(
    doc,
    ls,
    sandboxWindow,
    { ELEMENT_NODE: 1, TEXT_NODE: 3 },
    undefined,
    console,
    () => 0,
    opts?.renderMathInElement,
  ) as Record<string, unknown>;
  return {
    save: hooks.save as () => void,
    load: hooks.load as () => void,
    clear: hooks.clear as () => void,
    check: hooks.check as () => void,
    evaluate: hooks.evaluate as () => void,
    key: hooks.key as () => string,
    postMessages,
    setKatexReady: hooks.setKatexReady as () => void,
    mathQueueLength: hooks.mathQueueLength as () => number,
  };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("quiz-state 持久化注入 JS：保存/恢复/清除运行时行为", () => {
  it("radio + 填空保存后可恢复（roundtrip 正向路径）", () => {
    const doc = new FakeDocument();
    const radioA = makeInput("radio", "a");
    const radioB = makeInput("radio", "b");
    const text = makeInput("text", "");
    const q1 = makeQuestion("q1", { radios: [radioA, radioB] });
    const q2 = makeQuestion("q2", { texts: [text] });
    doc.questions = [q1, q2];
    const ls = new FakeStorage();
    const ctx = runHeadScript(doc, ls);

    radioB.checked = true;
    text.value = "3.14";
    ctx.save();
    assert.ok(ls.data.has("quiz-state-node-a"), "保存后 localStorage 应写入 quiz-state-{nodeId}");
    const state = JSON.parse(ls.data.get("quiz-state-node-a")!);
    assert.deepEqual(state.q1, { type: "radio", value: "b" });
    assert.deepEqual(state.q2, { type: "text", value: "3.14" });

    // 新文档（模拟刷新）恢复
    const doc2 = new FakeDocument();
    const rA2 = makeInput("radio", "a");
    const rB2 = makeInput("radio", "b");
    const t2 = makeInput("text", "");
    doc2.questions = [makeQuestion("q1", { radios: [rA2, rB2] }), makeQuestion("q2", { texts: [t2] })];
    const ctx2 = runHeadScript(doc2, ls);
    ctx2.load();
    assert.equal(rB2.checked, true, "radio 应恢复上次选择");
    assert.equal(rA2.checked, false);
    assert.equal(t2.value, "3.14", "填空应恢复上次内容");
  });

  it("radio 无选中时该题不进入保存状态", () => {
    const doc = new FakeDocument();
    const radioA = makeInput("radio", "a");
    doc.questions = [makeQuestion("q1", { radios: [radioA] })];
    const ls = new FakeStorage();
    const ctx = runHeadScript(doc, ls);
    ctx.save();
    const state = JSON.parse(ls.data.get("quiz-state-node-a")!);
    assert.equal(state.q1, undefined, "未选中的 radio 题不应出现在保存状态中");
  });

  it("损坏 JSON：load 不抛错且不恢复任何状态", () => {
    const doc = new FakeDocument();
    const radioA = makeInput("radio", "a");
    doc.questions = [makeQuestion("q1", { radios: [radioA] })];
    const ls = new FakeStorage();
    ls.data.set("quiz-state-node-a", "{not valid json!!!");
    const ctx = runHeadScript(doc, ls);
    assert.doesNotThrow(() => ctx.load());
    assert.equal(radioA.checked, false, "损坏数据应被忽略");
  });

  it("localStorage 不可用（getItem/setItem/removeItem 抛异常）：save/load/clear 全部静默降级", () => {
    const doc = new FakeDocument();
    const radioA = makeInput("radio", "a");
    doc.questions = [makeQuestion("q1", { radios: [radioA] })];
    const ls = new FakeStorage();
    const ctx = runHeadScript(doc, ls);

    ls.throwOnSet = true;
    assert.doesNotThrow(() => ctx.save(), "setItem 抛异常时 save 不得抛出");

    ls.throwOnGet = true;
    ls.throwOnSet = false;
    assert.doesNotThrow(() => ctx.load(), "getItem 抛异常时 load 不得抛出");

    ls.throwOnRemove = true;
    assert.doesNotThrow(() => ctx.clear(), "removeItem 抛异常时 clear 不得抛出");
    assert.equal(radioA.checked, false, "clear 在 localStorage 不可用时仍应重置表单");
  });

  it("无 [data-q-id] 的普通页面：save 写空对象、load/clear 均不抛错", () => {
    const doc = new FakeDocument();
    const ls = new FakeStorage();
    const ctx = runHeadScript(doc, ls);
    assert.doesNotThrow(() => ctx.save());
    assert.equal(ls.data.get("quiz-state-node-a"), "{}", "空页面保存应为空对象");
    assert.doesNotThrow(() => ctx.load());
    assert.doesNotThrow(() => ctx.clear());
  });

  it("save 与 clear 使用同一个 key（清除能删掉保存的条目）", () => {
    const doc = new FakeDocument();
    const radioA = makeInput("radio", "a");
    doc.questions = [makeQuestion("q1", { radios: [radioA] })];
    const ls = new FakeStorage();
    const ctx = runHeadScript(doc, ls);
    radioA.checked = true;
    ctx.save();
    assert.ok(ls.data.has(ctx.key()), "save 应写入 key() 返回的 key");
    ctx.clear();
    assert.ok(!ls.data.has(ctx.key()), "clear 应删除 key() 返回的 key");
  });

  it("恢复时机：body 未就绪时注册 DOMContentLoaded；body 就绪时立即恢复", () => {
    const ls = new FakeStorage();
    ls.data.set("quiz-state-node-a", JSON.stringify({ q1: { type: "radio", value: "b" } }));

    const docLate = new FakeDocument();
    docLate.body = null;
    runHeadScript(docLate, ls);
    assert.ok(docLate.listeners.includes("DOMContentLoaded"), "body 不存在时应注册 DOMContentLoaded 再恢复");
    assert.equal(ls.getCalls, 0, "body 不存在时不得立即读 localStorage");

    const docNow = new FakeDocument();
    const radioA = makeInput("radio", "a");
    const radioB = makeInput("radio", "b");
    docNow.questions = [makeQuestion("q1", { radios: [radioA, radioB] })];
    const ctxNow = runHeadScript(docNow, ls);
    assert.equal(radioB.checked, true, "body 已就绪时应立即恢复");
    assert.equal(radioA.checked, false);
    void ctxNow;
  });
});

describe("quiz-state 清除与 checkAnswers 状态一致性", () => {
  function setupSubmittedQuiz() {
    const doc = new FakeDocument();
    const radioA = makeInput("radio", "a");
    doc.questions = [makeQuestion("q1", { radios: [radioA] })];
    const submit = new FakeElement("BUTTON");
    submit.classList.add("submit-btn");
    doc.submitBtns = [submit];
    const evalBtn = new FakeElement("BUTTON");
    evalBtn.disabled = false;
    evalBtn.textContent = "评估并录入错题本";
    evalBtn.title = "将答案提交给 AI 评估，自动录入错题本并更新知识掌握度";
    doc.byId["evaluate-btn"] = evalBtn;
    const ls = new FakeStorage();
    const ctx = runHeadScript(doc, ls);
    return { doc, submit, evalBtn, ctx };
  }

  it("clearQuizState 清除结果 DOM 并复位 submit/evaluate 按钮显示", () => {
    const { doc, submit, evalBtn, ctx } = setupSubmittedQuiz();
    ctx.check();
    assert.equal(submit.style.display, "none", "提交后提交按钮隐藏");
    assert.equal(evalBtn.style.display, "inline-block", "提交后评估按钮显示");
    assert.ok(doc.byId["quiz-result"], "checkAnswers 应生成 quiz-result");

    ctx.clear();
    assert.equal(submit.style.display, "", "清除后提交按钮恢复显示");
    assert.equal(evalBtn.style.display, "none", "清除后评估按钮隐藏");
    const resultDiv = doc.byId["quiz-result"];
    assert.ok(resultDiv && resultDiv.removed, "清除后 quiz-result 应被移除");
  });

  it("BUG: clearQuizState 后重新提交，评估按钮必须恢复可点且文案复位（disabled/textContent/title）", () => {
    const { evalBtn, ctx } = setupSubmittedQuiz();
    ctx.check();
    ctx.evaluate();
    assert.equal(evalBtn.disabled, true, "前置条件：评估中按钮应禁用");
    assert.equal(evalBtn.textContent, "评估中...");
    ctx.clear();
    ctx.check();
    assert.equal(evalBtn.disabled, false, "清除后重新提交，评估按钮必须恢复可点（否则用户无法再次评估）");
    assert.equal(evalBtn.textContent, "评估并录入错题本", "评估按钮文案必须复位");
    assert.equal(evalBtn.title, "将答案提交给 AI 评估，自动录入错题本并更新知识掌握度", "评估按钮 title 必须复位");
  });
});

describe("quiz-state checkbox 恢复边界", () => {
  it("BUG: 损坏的 checkbox 状态（value 为字符串而非数组）不得误勾选空 value 的 checkbox", () => {
    const doc = new FakeDocument();
    const cbEmpty = makeInput("checkbox", "");
    const cbX = makeInput("checkbox", "x");
    doc.questions = [makeQuestion("q1", { checkboxes: [cbEmpty, cbX] })];
    const ls = new FakeStorage();
    ls.data.set("quiz-state-node-a", JSON.stringify({ q1: { type: "checkbox", value: "x" } }));
    const ctx = runHeadScript(doc, ls);
    ctx.load();
    assert.equal(cbEmpty.checked, false, "空 value 的 checkbox 不得被恢复勾选");
    assert.equal(cbX.checked, true, "value 匹配的 checkbox 应被恢复勾选");
  });

  it("正常数组状态的 checkbox 恢复正确（回归）", () => {
    const doc = new FakeDocument();
    const cbA = makeInput("checkbox", "a");
    const cbB = makeInput("checkbox", "b");
    doc.questions = [makeQuestion("q1", { checkboxes: [cbA, cbB] })];
    const ls = new FakeStorage();
    ls.data.set("quiz-state-node-a", JSON.stringify({ q1: { type: "checkbox", value: ["a"] } }));
    const ctx = runHeadScript(doc, ls);
    ctx.load();
    assert.equal(cbA.checked, true);
    assert.equal(cbB.checked, false);
  });
});

describe("quiz-state key 节点隔离", () => {
  it("BUG: buildIntroPageWithViz 输出的 localStorage key 必须用真实 nodeId，不得残留 {NODE_ID} 占位符", () => {
    const out = buildIntroPageWithViz(
      "Test",
      '<div class="animation-container"></div>',
      [],
      "intro-page",
      "intro-page.html",
    );
    assert.ok(out.includes("quiz-state-intro-page"), "key 应嵌入真实 nodeId（节点隔离）");
    assert.ok(!out.includes("quiz-state-{NODE_ID}"), "不得残留 {NODE_ID} 占位符（所有 intro 页面共享同一 key 会串状态）");
    assert.ok(!out.includes('nodeId: "{NODE_ID}"'), "submitAnswers 不得残留 {NODE_ID} 占位符");
  });
});

describe("quiz-state 守卫一致性", () => {
  it("BUG: review-spec 提示词的受保护函数名单必须包含 clearQuizState（与 quiz-guard 一致）", () => {
    const prompt = reviewSpec.buildSystemPrompt({ inputs: { constraints: { reviewType: "quiz" } } } as never);
    assert.ok(prompt.includes("clearQuizState"), "review 子 agent 提示词应告知 clearQuizState 受保护");
    assert.ok(prompt.includes("checkAnswers"), "既有受保护函数名单应保留");
  });
});

// ---------------------------------------------------------------------------
// 答案解析展示（TDD：逐项解析 + 考察知识点 + 旧页面兜底）
// ---------------------------------------------------------------------------

describe("quiz-state 答案解析展示与知识点说明", () => {
  function setupQuiz(questions: FakeElement[]) {
    const doc = new FakeDocument();
    doc.questions = questions;
    const submit = new FakeElement("BUTTON");
    submit.classList.add("submit-btn");
    doc.submitBtns = [submit];
    const evalBtn = new FakeElement("BUTTON");
    doc.byId["evaluate-btn"] = evalBtn;
    const ls = new FakeStorage();
    const renderCalls: Array<{ target: unknown; options: unknown }> = [];
    const ctx = runHeadScript(doc, ls, {
      renderMathInElement: (target, options) => { renderCalls.push({ target, options }); },
    });
    return { doc, ctx, renderCalls };
  }

  it("提交前解析块必须隐藏（模型漏写 hidden 时初始化也会补上）", () => {
    const analysis = makeAnalysisBlock([{ option: "A" }, { option: "B" }], false);
    const radioA = makeInput("radio", "A");
    const radioB = makeInput("radio", "B");
    const q = makeQuestion("q1", {
      radios: [radioA, radioB],
      answer: "B",
      concepts: "分母定义,分子定义",
      explanation: "分子在上，分母在下",
      analysis,
    });
    setupQuiz([q]);
    assert.equal(analysis.block.hidden, true, "初始化后解析块必须 hidden，不能提前泄露答案");
    assert.ok("hidden" in analysis.block.attrs, "hidden 属性应同步存在");
  });

  it("单选题答对：提交后也展示解析块，并按 data-answer 归一化每个选项标记", () => {
    const analysis = makeAnalysisBlock([
      { option: "A" },
      { option: "B", existingMark: "✗ 错误" },
      { option: "C", existingMark: "✓ 正确" },
      { option: "D" },
    ]);
    const radioA = makeInput("radio", "A");
    const radioB = makeInput("radio", "B", true);
    const q = makeQuestion("q1", {
      radios: [radioA, radioB],
      answer: "B",
      concepts: "分母定义,分子定义",
      explanation: "分子在上，分母在下",
      analysis,
    });
    const { ctx } = setupQuiz([q]);
    ctx.check();

    assert.ok(q.classList.contains("correct"));
    assert.equal(analysis.block.hidden, false, "答对题也必须展示解析块");
    assert.ok(!("hidden" in analysis.block.attrs), "hidden 属性应被移除");
    const [a, b, c, d] = analysis.items;
    assert.ok(a.classList.contains("option-wrong"));
    assert.ok(b.classList.contains("option-correct"));
    assert.ok(c.classList.contains("option-wrong"), "模型写错的 option-correct 类必须被归一化为错误");
    assert.ok(d.classList.contains("option-wrong"));
    assert.equal(a.querySelector(".option-mark")?.textContent, "✗ 错误");
    assert.equal(b.querySelector(".option-mark")?.textContent, "✓ 正确");
    assert.equal(b.querySelectorAll(".option-mark").length, 1, "已有 option-mark 应复用，不得重复插入");
    assert.equal(c.querySelector(".option-mark")?.textContent, "✗ 错误");
    assert.equal(q.querySelectorAll(".correct-answer-box, .explanation-box").length, 0, "有结构化解析块时不应再生成旧兜底卡片");
  });

  it("单选题答错：提交后展示解析块，正确项与错误项标记准确", () => {
    const analysis = makeAnalysisBlock([
      { option: "A" },
      { option: "B" },
      { option: "C" },
      { option: "D" },
    ]);
    const radioA = makeInput("radio", "A", true);
    const radioB = makeInput("radio", "B");
    const q = makeQuestion("q1", {
      radios: [radioA, radioB],
      answer: "B",
      analysis,
    });
    const { ctx } = setupQuiz([q]);
    ctx.check();

    assert.ok(q.classList.contains("wrong"));
    assert.equal(analysis.block.hidden, false);
    assert.ok(analysis.items[0].classList.contains("option-wrong"));
    assert.ok(analysis.items[1].classList.contains("option-correct"));
    assert.equal(analysis.items[0].querySelector(".option-mark")?.textContent, "✗ 错误");
    assert.equal(analysis.items[1].querySelector(".option-mark")?.textContent, "✓ 正确");
  });

  it("多选题：所有正确项与错误项都展示并按 data-answer 归一化", () => {
    const analysis = makeAnalysisBlock([
      { option: "A" },
      { option: "B" },
      { option: "C" },
      { option: "D" },
    ]);
    const cbA = makeInput("checkbox", "A", true);
    const cbB = makeInput("checkbox", "B");
    const cbC = makeInput("checkbox", "C", true);
    const cbD = makeInput("checkbox", "D");
    const q = makeQuestion("q1", {
      checkboxes: [cbA, cbB, cbC, cbD],
      answer: "A,C",
      analysis,
    });
    const { ctx } = setupQuiz([q]);
    ctx.check();

    assert.ok(q.classList.contains("correct"));
    assert.equal(analysis.block.hidden, false);
    assert.ok(analysis.items[0].classList.contains("option-correct"));
    assert.ok(analysis.items[1].classList.contains("option-wrong"));
    assert.ok(analysis.items[2].classList.contains("option-correct"));
    assert.ok(analysis.items[3].classList.contains("option-wrong"));
    assert.equal(analysis.items[0].querySelector(".option-mark")?.textContent, "✓ 正确");
    assert.equal(analysis.items[2].querySelector(".option-mark")?.textContent, "✓ 正确");
    assert.equal(analysis.items[1].querySelector(".option-mark")?.textContent, "✗ 错误");
  });

  it("非选择题：填空/计算题展示静态解析块；开放题 pending 时可展示参考解析", () => {
    const analysis = makeAnalysisBlock([]);
    const text = makeInput("text", "");
    text.value = "5/6";
    const qFill = makeQuestion("q1", {
      texts: [text],
      answer: "5/6",
      concepts: "分数加法",
      explanation: "先通分再相加",
      analysis,
    });

    const openBlock = makeAnalysisBlock([]);
    const openText = makeInput("text", "");
    openText.value = "我的推理过程";
    const qOpen = makeQuestion("q2", {
      texts: [openText],
      concepts: "分数应用",
      explanation: "设未知数列式",
      analysis: openBlock,
    });

    const { ctx } = setupQuiz([qFill, qOpen]);
    ctx.check();

    assert.ok(qFill.classList.contains("correct"));
    assert.equal(analysis.block.hidden, false, "填空题也应有答案与解析展示");
    assert.ok(qOpen.classList.contains("pending"), "无 data-answer 的开放题保持待AI评估");
    assert.equal(openBlock.block.hidden, false, "开放题有参考解析块时提交后也应展示解析");
  });

  it("旧页面兜底：只有 data-answer/data-explanation/data-concepts 时，答对与答错都展示卡片与知识点", () => {
    const radioA = makeInput("radio", "A", true);
    const radioB = makeInput("radio", "B");
    const q = makeQuestion("q1", {
      radios: [radioA, radioB],
      answer: "B",
      concepts: "小数乘法,小数点位置",
      explanation: "先按整数相乘，再数小数位数",
    });
    const radioC = makeInput("radio", "C");
    const radioD = makeInput("radio", "D", true);
    const qCorrect = makeQuestion("q2", {
      radios: [radioC, radioD],
      answer: "D",
      concepts: "小数乘法",
      explanation: "看因数一共有几位小数",
    });
    const { ctx } = setupQuiz([q, qCorrect]);
    ctx.check();

    assert.ok(q.classList.contains("wrong"));
    assert.ok(qCorrect.classList.contains("correct"));
    for (const question of [q, qCorrect]) {
      const boxes = question.querySelectorAll(".correct-answer-box, .explanation-box");
      assert.ok(boxes.length >= 2, "旧页面答对/答错都应生成正确答案与解析卡片");
      const text = boxes.map((b) => b.innerHTML).join("\n");
      assert.ok(text.includes("正确答案"), "兜底卡片应包含正确答案标签");
      assert.ok(text.includes("考察知识点"), "兜底卡片应展示 data-concepts 知识点");
      assert.ok(text.includes("解析"), "兜底卡片应包含解析");
    }
    assert.ok(q.querySelectorAll(".correct-answer-box, .explanation-box").some((b) => b.innerHTML.includes("B")));
    assert.ok(qWeakIncludes(q, "小数点位置"));
  });

  it("clearQuizState：重新隐藏静态解析块并移除动态兜底卡片", () => {
    const analysis = makeAnalysisBlock([{ option: "A" }, { option: "B" }]);
    const radioA = makeInput("radio", "A", true);
    const radioB = makeInput("radio", "B");
    const qStatic = makeQuestion("q1", {
      radios: [radioA, radioB],
      answer: "B",
      analysis,
    });
    const radioC = makeInput("radio", "C");
    const radioD = makeInput("radio", "D", true);
    const qLegacy = makeQuestion("q2", {
      radios: [radioC, radioD],
      answer: "C",
      concepts: "小数乘法",
      explanation: "旧解析",
    });
    const { ctx } = setupQuiz([qStatic, qLegacy]);
    ctx.check();
    assert.equal(analysis.block.hidden, false);
    assert.ok(qLegacy.querySelectorAll(".correct-answer-box, .explanation-box").length > 0);

    ctx.clear();
    assert.equal(analysis.block.hidden, true, "清除后静态解析块必须重新隐藏");
    assert.ok("hidden" in analysis.block.attrs);
    assert.equal(qLegacy.querySelectorAll(".correct-answer-box, .explanation-box").length, 0, "清除后动态兜底卡片应移除");
    assert.ok(!qStatic.classList.contains("wrong"));
    assert.ok(!qLegacy.classList.contains("correct"));
  });

  it("展示解析后调用 renderMath(document.body)", () => {
    const analysis = makeAnalysisBlock([{ option: "A" }, { option: "B" }]);
    const radioA = makeInput("radio", "A", true);
    const radioB = makeInput("radio", "B");
    const q = makeQuestion("q1", { radios: [radioA, radioB], answer: "B", analysis });
    const { doc, ctx, renderCalls } = setupQuiz([q]);
    ctx.setKatexReady();
    ctx.check();
    assert.ok(renderCalls.length >= 1, "checkAnswers 末尾必须调用 renderMath");
    assert.equal(renderCalls[renderCalls.length - 1].target, doc.body, "应重新渲染整个 body 的 LaTeX");
  });

  it("选项解析里重复写的「正确/错误」判断词由模板清理，且不改 KaTeX 内容", () => {
    const textNode = (value: string) => ({ nodeType: 3, nodeValue: value, textContent: value });
    const katexSpan = (value: string) => {
      const span = new FakeElement("SPAN");
      span.classList.add("katex");
      (span as unknown as { childNodes: unknown[] }).childNodes = [textNode(value)];
      return span;
    };
    const withChildNodes = (el: FakeElement, nodes: unknown[]) => {
      (el as unknown as { childNodes: unknown[] }).childNodes = nodes;
      return el;
    };
    const childNodeValue = (el: FakeElement, index: number): string => {
      const nodes = (el as unknown as { childNodes: Array<{ nodeValue?: string }> }).childNodes;
      return nodes[index]?.nodeValue ?? "";
    };

    const analysis1 = makeAnalysisBlock([{ option: "A" }, { option: "B" }, { option: "C" }, { option: "D" }]);
    const [optA, optB, optC, optD] = analysis1.items;
    withChildNodes(optA, [textNode("A. "), katexSpan("0.10"), textNode("。错误。")]);
    withChildNodes(optB, [textNode("B. "), katexSpan("10"), textNode("。错误。把 ")]);
    withChildNodes(optC, [textNode("C. "), katexSpan("1"), textNode("。正确。")]);
    withChildNodes(optD, [textNode("D. "), katexSpan("0.1"), textNode("。错误。小数点位置点错了。")]);
    const q1 = makeQuestion("Q1", {
      radios: [makeInput("radio", "A"), makeInput("radio", "C", true)],
      answer: "C",
      analysis: analysis1,
    });

    const analysis2 = makeAnalysisBlock([{ option: "A" }, { option: "B" }]);
    withChildNodes(analysis2.items[0], [textNode("A. 正确。"), katexSpan("3 \\times 2 = 6")]);
    withChildNodes(analysis2.items[1], [textNode("B. 错误。"), textNode("把小数位数数错了。")]);
    const q2 = makeQuestion("Q2", {
      radios: [makeInput("radio", "A", true), makeInput("radio", "B")],
      answer: "A",
      analysis: analysis2,
    });

    const analysis3 = makeAnalysisBlock([{ option: "A" }, { option: "B" }]);
    withChildNodes(analysis3.items[0], [textNode("A. 3 —— 正确。先算 "), textNode("$25 \\times 4$")]);
    withChildNodes(analysis3.items[1], [textNode("B. 0.3 —— 错误。再算 "), textNode("$25 \\times 4$")]);
    const q3 = makeQuestion("Q3", {
      radios: [makeInput("radio", "A", true), makeInput("radio", "B")],
      answer: "A",
      analysis: analysis3,
    });

    const { ctx } = setupQuiz([q1, q2, q3]);
    ctx.check();

    assert.equal(childNodeValue(optA, 2), "。", "「。错误。」应只保留句号");
    assert.equal(childNodeValue(optB, 2), "。把 ", "「。错误。把 」应只删判断词与句号");
    assert.equal(childNodeValue(optC, 2), "。", "「。正确。」应只保留句号");
    assert.equal(childNodeValue(optD, 2), "。小数点位置点错了。", "句尾解释不得被删");
    const katexChild = (optA as unknown as { childNodes: Array<{ childNodes: Array<{ nodeValue: string }> }> }).childNodes[1].childNodes[0];
    assert.equal(katexChild.nodeValue, "0.10", "KaTeX 子树文本不得被清理");
    assert.equal(childNodeValue(analysis2.items[0], 0), "A. ", "「A. 正确。」应只删判断词");
    assert.equal(childNodeValue(analysis2.items[1], 0), "B. ", "「B. 错误。」应只删判断词");
    assert.equal(childNodeValue(analysis3.items[0], 0), "A. 3 先算 ", "「—— 正确。」应被删");
    assert.equal(childNodeValue(analysis3.items[1], 0), "B. 0.3 再算 ", "「—— 错误。」应被删");
    assert.equal(analysis1.items[0].querySelector(".option-mark")?.textContent, "✗ 错误", "模板自己的错误标记仍需保留");
    assert.equal(analysis1.items[2].querySelector(".option-mark")?.textContent, "✓ 正确", "模板自己的正确标记仍需保留");
  });
});

function qWeakIncludes(q: FakeElement, needle: string): boolean {
  return q.querySelectorAll(".correct-answer-box, .explanation-box").some((b) => b.innerHTML.includes(needle));
}

describe("题页解析样式（移动端可读性）", () => {
  it("待评估/对错徽标必须整体换行，禁止在窄屏被拆成竖排", () => {
    const html = buildHtmlDocument("Test", "<div>body</div>", "node-a", "node-a.html");
    const iconRule = html.match(/\.question \.result-icon\s*\{([^}]*)\}/);
    assert.ok(iconRule, "模板应保留 .question .result-icon 样式规则");
    assert.match(iconRule[1], /white-space:\s*nowrap/, "徽标不得被逐字拆行（white-space: nowrap）");
    assert.match(iconRule[1], /display:\s*inline-block/, "徽标应作为整体 inline-block 换行");
  });
});
