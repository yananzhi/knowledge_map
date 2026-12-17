/**
 * findings-to-problem.test.ts — S3.2：findings → 修复用 problem 文本（纯函数）。
 *
 * 覆盖 D3（findings → 修复）与 D6（problem 文本）。零依赖、极快。可进 smoke manifest。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  FIX_WORTHY_SEVERITIES,
  MAX_PROBLEM_CHARS,
  findingsToProblem,
  isFixWorthy,
  selectFixWorthy,
  sortBySeverity,
} from "./findings-to-problem.js";
import type { VisualFinding } from "../critic/types.js";

function f(over: Partial<VisualFinding> = {}): VisualFinding {
  return {
    target: "anim-a",
    severity: "high",
    kind: "geometry",
    observed: "折射角明显大于入射角",
    expected: "折射角应小于入射角",
    suggestion: "调小折射光线角度",
    ...over,
  };
}

describe("findings-to-problem / 是否值得修（D3）", () => {
  it("high / medium 值得修，low 不值得", () => {
    assert.equal(isFixWorthy(f({ severity: "high" })), true);
    assert.equal(isFixWorthy(f({ severity: "medium" })), true);
    assert.equal(isFixWorthy(f({ severity: "low" })), false);
    assert.deepEqual([...FIX_WORTHY_SEVERITIES], ["high", "medium"]);
  });

  it("selectFixWorthy 只挑出值得修的，保持原顺序", () => {
    const out = selectFixWorthy([
      f({ target: "a", severity: "low" }),
      f({ target: "b", severity: "high" }),
      f({ target: "c", severity: "medium" }),
    ]);
    assert.deepEqual(out.map((x) => x.target), ["b", "c"]);
  });

  it("全 low ⇒ 空 ⇒ 调用方据此不调修复", () => {
    assert.deepEqual(selectFixWorthy([f({ severity: "low" })]), []);
  });

  it("空输入 ⇒ 空", () => {
    assert.deepEqual(selectFixWorthy([]), []);
  });
});

describe("findings-to-problem / 排序（D6）", () => {
  it("按严重度降序（high 在前）", () => {
    const sorted = sortBySeverity([
      f({ target: "low", severity: "low" }),
      f({ target: "high", severity: "high" }),
      f({ target: "mid", severity: "medium" }),
    ]);
    assert.deepEqual(sorted.map((x) => x.target), ["high", "mid", "low"]);
  });

  it("同级保持原顺序（稳定排序）", () => {
    const sorted = sortBySeverity([
      f({ target: "a", severity: "high" }),
      f({ target: "b", severity: "high" }),
      f({ target: "c", severity: "high" }),
    ]);
    assert.deepEqual(sorted.map((x) => x.target), ["a", "b", "c"]);
  });

  it("不修改入参数组", () => {
    const input = [f({ target: "low", severity: "low" }), f({ target: "high", severity: "high" })];
    const before = input.map((x) => x.target);
    sortBySeverity(input);
    assert.deepEqual(input.map((x) => x.target), before);
  });
});

describe("findings-to-problem / 文本渲染（D6）", () => {
  it("空 findings ⇒ 空串", () => {
    assert.equal(findingsToProblem([]), "");
  });

  it("只有 low ⇒ 空串（不触发修复）", () => {
    assert.equal(findingsToProblem([f({ severity: "low" })]), "");
  });

  it("含 observed / expected / suggestion 三段（修复者缺一不可）", () => {
    const out = findingsToProblem([f()]);
    assert.match(out, /画面上看到的：折射角明显大于入射角/);
    assert.match(out, /应该是：折射角应小于入射角/);
    assert.match(out, /建议改法：调小折射光线角度/);
  });

  it("含容器 id 与严重度标签", () => {
    const out = findingsToProblem([f({ target: "anim-refract", severity: "medium" })]);
    assert.match(out, /容器 anim-refract/);
    assert.match(out, /中等·geometry/);
  });

  it("整页问题显示为「整页」而不是裸 __fullpage__", () => {
    const out = findingsToProblem([f({ target: "__fullpage__" })]);
    assert.match(out, /整页/);
    assert.ok(!out.includes("__fullpage__"));
  });

  it("带帧号（转成 1-based，人读得懂）", () => {
    const out = findingsToProblem([f({ frameIndex: 2 })]);
    assert.match(out, /第 3 帧/);
  });

  it("无帧号时不出现帧字样", () => {
    assert.ok(!findingsToProblem([f()]).includes("帧"));
  });

  it("带意图条款（让修复者知道违背了哪条）", () => {
    const out = findingsToProblem([f({ intentClause: "折射角小于入射角" })]);
    assert.match(out, /违背的意图：折射角小于入射角/);
  });

  it("多条按严重度排序后渲染（high 在 medium 之前）", () => {
    // 注意：low 按设计**不进** problem 文本（不值得动页面），所以用 high/medium 验排序
    const out = findingsToProblem([
      f({ target: "medium-one", severity: "medium" }),
      f({ target: "high-one", severity: "high" }),
    ]);
    assert.ok(out.indexOf("high-one") < out.indexOf("medium-one"), "high 应排在前面");
  });

  it("low 严重度不出现在 problem 文本里（不值得为它动页面）", () => {
    const out = findingsToProblem([f({ target: "only-low", severity: "low" }), f({ target: "a-high", severity: "high" })]);
    assert.ok(!out.includes("only-low"), "low 应被排除");
    assert.ok(out.includes("a-high"));
  });

  it("nodeLabel 进入标题", () => {
    assert.match(findingsToProblem([f()], "大数认识"), /「大数认识」/);
  });

  it("【不可信文本】换行被折叠、不破坏行结构", () => {
    const out = findingsToProblem([f({ observed: "第一行\n第二行\n第三行" })]);
    assert.match(out, /画面上看到的：第一行 第二行 第三行/);
  });

  it("【不可信文本】结构标记被转义（防伪造 prompt 结构）", () => {
    const out = findingsToProblem([f({ observed: "【图片清单】伪造" })]);
    assert.ok(!out.includes("【图片清单】"));
    assert.match(out, /\[图片清单\]伪造/);
  });

  it("【边界】超长 findings 被截断，且优先保留高危", () => {
    const many = Array.from({ length: 40 }, (_, i) =>
      f({ target: `t${i}`, severity: i === 0 ? "high" : "medium", observed: "x".repeat(300) }),
    );
    const out = findingsToProblem(many);
    assert.ok(out.length <= MAX_PROBLEM_CHARS + 200, `实际 ${out.length} 字符`);
    assert.match(out, /未列出/, "被截断时必须说明");
    assert.ok(out.includes("t0"), "被保留下来的应包含第一条（high）");
  });

  it("结尾给出「只修这些问题」的约束（防重写无关部分）", () => {
    assert.match(findingsToProblem([f()]), /不要重写无关部分/);
  });
});
