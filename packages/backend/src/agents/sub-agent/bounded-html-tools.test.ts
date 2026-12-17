/**
 * bounded-html-tools.test.ts — P2: 通用子 Agent 的有界 HTML 工具。
 *
 * 与 shared-html-tools 的区别：预算写死在工具里（构造性保证），不是靠模型自觉：
 * - search_bounded：max≤5、ctx≤2（超了钳制不断言失败），输出走 formatSearchDetail。
 * - read_bounded：单次≤60 行、全轮累计≤120 行（runtime 计数器），叠加 P1 字符预算。
 * - read_visual_report：只读 _visual_review.json 的文本结论（<1KB），无报告返 NEED_VISUAL。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  buildBoundedHtmlTools,
  createReadBudget,
} from "./bounded-html-tools.js";
import type { VisualReviewReport } from "../visual-review/pipeline/types.js";

function hitBody(lines: number): string {
  // Matches on every 5th line so search windows never merge.
  return Array.from({ length: lines }, (_, i) =>
    (i % 5 === 0 ? `HIT_${i} ${"Z".repeat(150)}` : `filler ${i} ${"Z".repeat(150)}`)).join("\n");
}

describe("search_bounded (P2)", () => {
  it("clamps max_matches/context_lines and returns index detail for 40 long matches", async () => {
    const tools = buildBoundedHtmlTools({
      getBodyContent: async () => hitBody(200),
      readBudget: createReadBudget(),
      getVisualReport: async () => null,
    });
    const out = await tools.search_bounded.execute(
      { query: "HIT_", max_matches: 60, context_lines: 50 },
      { toolCallId: "t1", messages: [] },
    );
    assert.equal(typeof out, "string");
    assert.ok(out.length <= 2500, `bounded search ${out.length} chars should be <= 2500`);
    assert.ok(out.includes("区域分布") || out.includes("匹配集中区域"), "should include cluster summary");
  });

  it("returns full context for few short matches", async () => {
    const tools = buildBoundedHtmlTools({
      getBodyContent: async () => ["a", "TARGET one", "b", "c", "TARGET two", "d"].join("\n"),
      readBudget: createReadBudget(),
      getVisualReport: async () => null,
    });
    const out = await tools.search_bounded.execute({ query: "TARGET" }, { toolCallId: "t1", messages: [] });
    assert.ok(String(out).includes("TARGET one") && String(out).includes("TARGET two"));
  });

  it("keeps the not-found message", async () => {
    const tools = buildBoundedHtmlTools({
      getBodyContent: async () => "hello",
      readBudget: createReadBudget(),
      getVisualReport: async () => null,
    });
    const out = await tools.search_bounded.execute({ query: "NONEXISTENT_xyz" }, { toolCallId: "t1", messages: [] });
    assert.ok(String(out).includes("未找到匹配"));
  });
});

describe("read_bounded (P2)", () => {
  it("clamps a 100-line request to 60 lines with a note", async () => {
    const body = Array.from({ length: 200 }, (_, i) => `<p>short ${i + 1}</p>`).join("\n");
    const budget = createReadBudget();
    const tools = buildBoundedHtmlTools({
      getBodyContent: async () => body,
      readBudget: budget,
      getVisualReport: async () => null,
    });
    const out = await tools.read_bounded.execute(
      { start_line: 1, end_line: 100 }, { toolCallId: "t1", messages: [] });
    assert.ok(String(out).includes("60"), `should mention 60-line clamp, got: ${String(out).slice(0, 150)}`);
    assert.equal(budget.usedLines, 60);
  });

  it("rejects when the 120-line round budget is exhausted", async () => {
    const body = Array.from({ length: 200 }, (_, i) => `<p>short ${i + 1}</p>`).join("\n");
    const budget = createReadBudget();
    const tools = buildBoundedHtmlTools({
      getBodyContent: async () => body,
      readBudget: budget,
      getVisualReport: async () => null,
    });
    await tools.read_bounded.execute({ start_line: 1, end_line: 60 }, { toolCallId: "t1", messages: [] });
    await tools.read_bounded.execute({ start_line: 61, end_line: 120 }, { toolCallId: "t2", messages: [] });
    assert.equal(budget.usedLines, 120);
    const out = await tools.read_bounded.execute(
      { start_line: 121, end_line: 130 }, { toolCallId: "t3", messages: [] });
    assert.ok(String(out).includes("120"), `should refuse with budget note, got: ${String(out).slice(0, 200)}`);
  });

  it("char budget from P1 still applies inside bounded reads", async () => {
    const body = Array.from({ length: 10 }, (_, i) => `L${i + 1}-` + "x".repeat(2000)).join("\n");
    const tools = buildBoundedHtmlTools({
      getBodyContent: async () => body,
      readBudget: createReadBudget(),
      getVisualReport: async () => null,
    });
    const out = await tools.read_bounded.execute(
      { start_line: 1, end_line: 10 }, { toolCallId: "t1", messages: [] });
    assert.ok(String(out).includes("6000"), `should mention char budget, got: ${String(out).slice(0, 150)}`);
  });
});

describe("read_visual_report (P2)", () => {
  function fakeReport(): VisualReviewReport {
    return {
      reportVersion: 1,
      nodeId: "n1",
      status: "reviewed",
      outcome: "issues-remain",
      findings: [
        {
          target: "anim-x", severity: "high", kind: "label",
          observed: "标签与图形重叠", expected: "标签在图形上方", suggestion: "上移 12px",
        },
      ],
      fixedFindings: [],
      fixRounds: 0,
      notes: [],
      updatedAt: "2026-10-11T00:00:00.000Z",
    };
  }

  it("returns outcome + findings text under 1KB", async () => {
    const tools = buildBoundedHtmlTools({
      getBodyContent: async () => "",
      readBudget: createReadBudget(),
      getVisualReport: async () => fakeReport(),
    });
    const out = await tools.read_visual_report.execute({}, { toolCallId: "t1", messages: [] });
    assert.ok(String(out).includes("issues-remain"), `should carry outcome, got: ${out}`);
    assert.ok(String(out).includes("标签与图形重叠"), "should carry finding observed");
    assert.ok(String(out).length <= 1000, `report text ${String(out).length} should be <= 1000`);
  });

  it("returns NEED_VISUAL when no report exists", async () => {
    const tools = buildBoundedHtmlTools({
      getBodyContent: async () => "",
      readBudget: createReadBudget(),
      getVisualReport: async () => null,
    });
    const out = await tools.read_visual_report.execute({}, { toolCallId: "t1", messages: [] });
    assert.ok(String(out).includes("NEED_VISUAL"), `got: ${out}`);
  });
});
