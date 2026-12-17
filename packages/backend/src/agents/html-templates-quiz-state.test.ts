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

class FakeElement {
  tagName = "DIV";
  type = "";
  value = "";
  checked = false;
  disabled = false;
  textContent = "";
  title = "";
  style: Record<string, string> = {};
  dataset: Record<string, string> = {};
  innerHTML = "";
  removed = false;
  parentNode: { insertBefore: (el: FakeElement) => void } = { insertBefore: () => {} };
  attrs: Record<string, string> = {};
  selMap: Record<string, FakeElement[]> = {};
  classList = { add: () => {}, remove: () => {}, contains: () => false };
  private idVal = "";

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
  onIdSet: ((id: string) => void) | undefined;

  getAttribute(name: string): string | null {
    return this.attrs[name] ?? null;
  }
  querySelectorAll(sel: string): FakeElement[] {
    return this.selMap[sel] ?? [];
  }
  querySelector(sel: string): FakeElement | null {
    const list = this.selMap[sel];
    return list && list.length > 0 ? list[0] : null;
  }
  addEventListener(): void {}
  remove(): void {
    this.removed = true;
  }
  removeAttribute(name: string): void {
    if (name === "title") this.title = "";
  }
  appendChild(): void {}
}

class FakeDocument {
  body: object | null = { nodeType: 1 };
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
    return el;
  }
  createTextNode(): object {
    return {};
  }
}

function makeInput(type: string, value: string, checked = false): FakeElement {
  const el = new FakeElement("INPUT");
  el.type = type;
  el.value = value;
  el.checked = checked;
  return el;
}

function makeQuestion(
  qId: string,
  parts: { radios?: FakeElement[]; checkboxes?: FakeElement[]; texts?: FakeElement[]; selects?: FakeElement[]; answer?: string },
): FakeElement {
  const q = new FakeElement("DIV");
  q.attrs["data-q-id"] = qId;
  if (parts.answer !== undefined) q.attrs["data-answer"] = parts.answer;
  const radios = parts.radios ?? [];
  const checkboxes = parts.checkboxes ?? [];
  const texts = parts.texts ?? [];
  const selects = parts.selects ?? [];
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
  };
  q.querySelectorAll = (sel: string): FakeElement[] => {
    if (sel === 'input[type="radio"]:checked') return radios.filter(r => r.checked);
    if (sel === 'input[type="checkbox"]:checked') return checkboxes.filter(c => c.checked);
    return q.selMap[sel] ?? [];
  };
  q.querySelector = (sel: string): FakeElement | null => {
    const list = q.selMap[sel];
    return list && list.length > 0 ? list[0] : null;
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
}

/** 提取 buildHtmlDocument 注入的 <head> 主脚本并用 new Function 沙箱执行 */
function runHeadScript(doc: FakeDocument, ls: FakeStorage): QuizHooks {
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
    `${script}
;return {
  save: __saveQuizState,
  load: __loadQuizState,
  clear: clearQuizState,
  check: checkAnswers,
  evaluate: evaluateAnswers,
  key: __quizStateKey,
};`,
  );
  const hooks = factory(doc, ls, sandboxWindow, { ELEMENT_NODE: 1, TEXT_NODE: 3 }, undefined, console, () => 0) as Record<string, unknown>;
  return {
    save: hooks.save as () => void,
    load: hooks.load as () => void,
    clear: hooks.clear as () => void,
    check: hooks.check as () => void,
    evaluate: hooks.evaluate as () => void,
    key: hooks.key as () => string,
    postMessages,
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
