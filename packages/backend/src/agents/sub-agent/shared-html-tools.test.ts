/**
 * shared-html-tools.test.ts — P1: sub-agent search/read must be bounded.
 *
 * The sub-agent search_html used to return full contexts with no char cap and
 * unbounded max_matches/context_lines, letting a single call dump a whole page
 * into the sub-agent context. It must now match the main-agent path:
 * selectDetailLevel + formatSearchDetail (2000-char auto-downgrade).
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  buildSubAgentHtmlTools,
  searchHtmlToolSchema,
} from "./shared-html-tools.js";

function longLineBody(lines: number, filler: string): string {
  // Matches on every 5th line so search windows never merge.
  return Array.from({ length: lines }, (_, i) =>
    (i % 5 === 0 ? `HIT_${i} ${filler}` : `filler ${i} ${filler}`)).join("\n");
}

describe("sub-agent search_html bounds (P1)", () => {
  it("returns index detail (<=2500 chars) for 40 long-line matches with max_matches=60", async () => {
    const body = longLineBody(200, "Z".repeat(150));
    const tools = buildSubAgentHtmlTools(async () => body);
    const out = await tools.search_html.execute({ query: "HIT_", max_matches: 60 }, { toolCallId: "t1", messages: [] });
    assert.equal(typeof out, "string");
    assert.ok(out.length <= 2500, `search output ${out.length} chars should be <= 2500`);
    assert.ok(out.includes("区域分布") || out.includes("匹配集中区域"), "should include cluster summary");
  });

  it("still returns full context for few short matches", async () => {
    const body = ["alpha", "TARGET one", "beta", "gamma", "TARGET two", "delta"].join("\n");
    const tools = buildSubAgentHtmlTools(async () => body);
    const out = await tools.search_html.execute({ query: "TARGET" }, { toolCallId: "t1", messages: [] });
    assert.equal(typeof out, "string");
    assert.ok(out.includes("TARGET one") && out.includes("TARGET two"), "should contain both matches");
  });

  it("keeps the not-found message", async () => {
    const tools = buildSubAgentHtmlTools(async () => "hello world");
    const out = await tools.search_html.execute({ query: "NONEXISTENT_xyz" }, { toolCallId: "t1", messages: [] });
    assert.ok(String(out).includes("未找到匹配"), `unexpected: ${out}`);
  });

  it("schema caps max_matches at 20 and context_lines at 10", () => {
    assert.equal(searchHtmlToolSchema.safeParse({ query: "x", max_matches: 60 }).success, false);
    assert.equal(searchHtmlToolSchema.safeParse({ query: "x", context_lines: 50 }).success, false);
    assert.equal(searchHtmlToolSchema.safeParse({ query: "x", max_matches: 20, context_lines: 10 }).success, true);
    assert.equal(searchHtmlToolSchema.safeParse({ query: "x" }).success, true);
  });
});

describe("sub-agent read_html_range bounds (P1)", () => {
  it("marks char truncation for long lines", async () => {
    const body = Array.from({ length: 10 }, (_, i) => `L${i + 1}-` + "x".repeat(2000)).join("\n");
    const tools = buildSubAgentHtmlTools(async () => body);
    const out = await tools.read_html_range.execute({ start_line: 1, end_line: 10 }, { toolCallId: "t1", messages: [] });
    assert.ok(String(out).includes("6000"), `should mention the char budget, got: ${String(out).slice(0, 200)}`);
    assert.ok(String(out).length <= 7000, `read output ${String(out).length} should be bounded`);
  });

  it("reads short ranges unchanged", async () => {
    const body = Array.from({ length: 20 }, (_, i) => `<p>Line ${i + 1}</p>`).join("\n");
    const tools = buildSubAgentHtmlTools(async () => body);
    const out = await tools.read_html_range.execute({ start_line: 2, end_line: 5 }, { toolCallId: "t1", messages: [] });
    assert.ok(String(out).includes("Line 2") && String(out).includes("Line 5"));
  });
});
