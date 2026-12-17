/**
 * html-search.test.ts — Unit tests for searchInHtml and readHtmlRange.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fse from "fs-extra";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { searchInHtml, readHtmlRange, extractDomSkeleton, selectDetailLevel, formatSearchDetail, clusterMatchLines, DETAIL_CHAR_LIMIT } from "./html-search.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const FIXTURE_PATH = path.join(__dirname, "__test_fixtures__", "refraction-intro-large.html");

// ---------------------------------------------------------------------------
// searchInHtml
// ---------------------------------------------------------------------------

describe("searchInHtml", () => {
  // --- 1. Basic search ---
  it("finds matches for 'anim-chopstick' in real fixture", async () => {
    const content = await fse.readFile(FIXTURE_PATH, "utf-8");
    const result = searchInHtml(content, "anim-chopstick");
    assert.ok(result.totalMatches > 0, "should find at least one match");
    assert.ok(result.matches.length > 0, "should return match objects");
    // The context should contain the search term
    for (const m of result.matches) {
      assert.ok(
        m.context.includes("anim-chopstick"),
        `context should contain 'anim-chopstick', got: ${m.context.substring(0, 80)}`,
      );
    }
  });

  // --- 2. Case insensitive search (default) ---
  it("finds same matches regardless of case by default", async () => {
    const content = await fse.readFile(FIXTURE_PATH, "utf-8");
    const lowerResult = searchInHtml(content, "anim-chopstick");
    const upperResult = searchInHtml(content, "ANIM-CHOPSTICK");
    assert.strictEqual(upperResult.totalMatches, lowerResult.totalMatches,
      "case-insensitive search should find same number of matches");
  });

  // --- 3. Case sensitive search ---
  it("finds 0 matches for uppercase query when caseSensitive=true", async () => {
    const content = await fse.readFile(FIXTURE_PATH, "utf-8");
    const result = searchInHtml(content, "ANIM-CHOPSTICK", { caseSensitive: true });
    assert.strictEqual(result.totalMatches, 0, "case-sensitive should not find uppercase in lowercase content");
    assert.strictEqual(result.matches.length, 0);
  });

  // --- 4. Context lines ---
  it("respects contextLines option", () => {
    const html = [
      "line 1",
      "line 2",
      "line 3 ALPHA",
      "line 4",
      "line 5",
      "line 6",
      "line 7",
      "line 8 BETA",
      "line 9",
      "line 10",
    ].join("\n");

    const result = searchInHtml(html, "ALPHA", { contextLines: 2 });
    assert.strictEqual(result.totalMatches, 1, "should find 1 match for 'ALPHA'");

    // Match at line 3: context = lines 1-5 (line 3 - 2 = 1, line 3 + 2 = 5)
    const first = result.matches[0];
    assert.strictEqual(first.line, 1);
    assert.strictEqual(first.endLine, 5);
  });

  it("respects contextLines option with two non-overlapping matches", () => {
    const html = [
      "line 1",
      "line 2",
      "line 3 ALPHA",
      "line 4",
      "line 5",
      "line 6",
      "line 7",
      "line 8 BETA",
      "line 9",
      "line 10",
    ].join("\n");

    const result = searchInHtml(html, "ALPHA", { contextLines: 2 });
    // ALPHA at line 3: window = [1..5]
    assert.strictEqual(result.matches.length, 1, "should find 1 match for 'ALPHA'");

    const result2 = searchInHtml(html, "BETA", { contextLines: 2 });
    // BETA at line 8: window = [6..10]
    assert.strictEqual(result2.matches.length, 1, "should find 1 match for 'BETA'");
    assert.strictEqual(result2.matches[0].line, 6);
    assert.strictEqual(result2.matches[0].endLine, 10);
  });

  it("verifies exact 2-line context before and after isolated match", () => {
    // Single match far from edges
    const html = [
      "a",
      "b",
      "c",
      "d TARGET",
      "e",
      "f",
      "g",
    ].join("\n");

    const result = searchInHtml(html, "TARGET", { contextLines: 2 });
    assert.strictEqual(result.matches.length, 1);
    const m = result.matches[0];
    // Line 4 - 2 = 2, Line 4 + 2 = 6
    assert.strictEqual(m.line, 2);
    assert.strictEqual(m.endLine, 6);

    // Verify line content in context
    const ctxLines = m.context.split("\n");
    assert.strictEqual(ctxLines.length, 5);
    assert.ok(ctxLines[0].includes("b"), "first context line should be line 2");
    // Index 2 = line 4 (d TARGET) — the 3rd element in the 5-line context
    assert.ok(ctxLines[2].includes("TARGET"), "3rd context line (index 2) should be the match line");
    assert.ok(ctxLines[4].includes("f"), "last context line should be line 6");
  });

  // --- 5. Max matches ---
  it("limits returned matches with maxMatches but reports total", () => {
    const html = [
      "a foo",
      "b foo",
      "c foo",
      "d foo",
      "e foo",
    ].join("\n");

    const result = searchInHtml(html, "foo", { maxMatches: 1 });
    assert.strictEqual(result.totalMatches, 5, "totalMatches should be 5");
    assert.strictEqual(result.matches.length, 1, "should only return 1 match");
    assert.strictEqual(result.truncated, true, "should be truncated");
  });

  // --- 6. Overlapping contexts ---
  it("merges overlapping context windows into single block", () => {
    // Two matches 2 lines apart — with contextLines=3 they overlap
    const html = [
      "line 1",
      "line 2",
      "line 3 HIT_A",
      "line 4",
      "line 5 HIT_B",
      "line 6",
      "line 7",
    ].join("\n");

    const result = searchInHtml(html, "HIT_", { contextLines: 3 });
    assert.strictEqual(result.matches.length, 1, "overlapping windows should merge into one");
    const m = result.matches[0];
    // Line 3 - 3 = 1, Line 5 + 3 = 7 → but 7 is last line, so endLine=7
    assert.strictEqual(m.line, 1);
    assert.strictEqual(m.endLine, 7);
  });

  it("merges adjacent (touching) context windows", () => {
    // Two matches exactly contextLines apart — windows touch but don't overlap
    const html = [
      "a",
      "b",
      "c HIT_X",
      "d",
      "e",
      "f",
      "g HIT_Y",
      "h",
      "i",
    ].join("\n");

    // contextLines=2: X window = [1..5], Y window = [5..9] → touching, should merge
    const result = searchInHtml(html, "HIT_", { contextLines: 2 });
    assert.strictEqual(result.matches.length, 1, "adjacent windows should merge");
    assert.strictEqual(result.matches[0].line, 1);
    assert.strictEqual(result.matches[0].endLine, 9);
  });

  // --- 7. No matches ---
  it("returns empty for nonexistent string", () => {
    const html = "<div>Hello World</div>";
    const result = searchInHtml(html, "NONEXISTENT_xyz");
    assert.strictEqual(result.totalMatches, 0);
    assert.strictEqual(result.matches.length, 0);
    assert.strictEqual(result.truncated, false);
  });

  it("returns empty for empty query", () => {
    const html = "<div>Hello World</div>";
    const result = searchInHtml(html, "");
    assert.strictEqual(result.totalMatches, 0);
    assert.strictEqual(result.matches.length, 0);
  });

  // --- Line number format ---
  it("formats line numbers as right-aligned 4 chars + colon + space", () => {
    const html = "first\nsecond\nthird";
    const result = searchInHtml(html, "second", { contextLines: 0 });
    assert.strictEqual(result.matches.length, 1);
    const ctx = result.matches[0].context;
    assert.ok(ctx.startsWith("   2: second"), `expected '   2: second', got: '${ctx}'`);
  });

  // --- Edge: match near start/end of file ---
  it("clamps context at file boundaries", () => {
    const html = "HIT_A\nline 2\nline 3\nline 4\nline 5 HIT_B";
    const result = searchInHtml(html, "HIT_", { contextLines: 3 });
    // HIT_A at line 1: start = max(1, 1-3)=1, end = min(5, 1+3)=4
    // HIT_B at line 5: start = max(1, 5-3)=2, end = min(5, 5+3)=5
    // Windows overlap (1..4 and 2..5) → merge to 1..5
    assert.strictEqual(result.matches.length, 1);
    assert.strictEqual(result.matches[0].line, 1);
    assert.strictEqual(result.matches[0].endLine, 5);
  });
});

// ---------------------------------------------------------------------------
// readHtmlRange
// ---------------------------------------------------------------------------

describe("readHtmlRange", () => {
  // --- 8. Basic range read ---
  it("reads lines 100-110 from real fixture with correct line numbers", async () => {
    const content = await fse.readFile(FIXTURE_PATH, "utf-8");
    const result = readHtmlRange(content, 100, 110);
    assert.strictEqual(result.startLine, 100);
    assert.strictEqual(result.endLine, 110);
    assert.strictEqual(result.truncated, false);

    // Verify line number prefix format
    const lines = result.lines.split("\n");
    assert.strictEqual(lines.length, 11);
    assert.ok(lines[0].startsWith(" 100: "), "first line should have prefix ' 100: '");
    assert.ok(lines[10].startsWith(" 110: "), "last line should have prefix ' 110: '");
  });

  // --- 9. maxLines truncation ---
  // P1: fixture lines are long — the char budget (6000) now binds before the
  // line budget (150). Line-budget-wins is covered by a synthetic short-line
  // test in "readHtmlRange char budget".
  it("truncates when requested range exceeds budgets (chars bind first on real HTML)", async () => {
    const content = await fse.readFile(FIXTURE_PATH, "utf-8");
    // Request 300 lines with default maxLines=150 / maxChars=6000
    const result = readHtmlRange(content, 1, 300);
    assert.strictEqual(result.truncated, true);
    assert.strictEqual(result.truncatedBy, "chars");
    assert.strictEqual(result.startLine, 1);
    assert.ok(result.endLine < 150, `char budget should stop before line 150, got ${result.endLine}`);
    assert.ok(result.returnedChars <= 6000, `returnedChars ${result.returnedChars} should be <= 6000`);
  });

  // --- 10. Clamping ---
  it("clamps startLine < 1 to 1", () => {
    const html = "line1\nline2\nline3";
    const result = readHtmlRange(html, 0, 2);
    assert.strictEqual(result.startLine, 1);
    assert.strictEqual(result.endLine, 2);
  });

  it("clamps endLine > totalLines to totalLines", () => {
    const html = "line1\nline2\nline3";
    const result = readHtmlRange(html, 1, 9999);
    assert.strictEqual(result.endLine, 3);
    assert.strictEqual(result.totalLines, 3);
    assert.strictEqual(result.truncated, false);
  });

  it("clamps both start and end when both are out of range", () => {
    const html = "only\nline";
    const result = readHtmlRange(html, -5, 9999);
    assert.strictEqual(result.startLine, 1);
    assert.strictEqual(result.endLine, 2);
    assert.strictEqual(result.totalLines, 2);
  });

  // --- Edge cases ---
  it("returns empty result for empty content", () => {
    const result = readHtmlRange("", 1, 10);
    assert.strictEqual(result.lines, "");
    assert.strictEqual(result.totalLines, 0);
  });

  it("returns correct totalLines for single-line content", () => {
    const result = readHtmlRange("only line", 1, 1);
    assert.strictEqual(result.totalLines, 1);
    assert.strictEqual(result.startLine, 1);
    assert.strictEqual(result.endLine, 1);
    assert.ok(result.lines.startsWith("   1: only line"));
  });

  it("respects custom maxLines parameter", () => {
    const html = Array.from({ length: 50 }, (_, i) => `line ${i + 1}`).join("\n");
    const result = readHtmlRange(html, 1, 50, 10);
    assert.strictEqual(result.truncated, true);
    assert.strictEqual(result.endLine, 10);
    assert.strictEqual(result.totalLines, 50);
  });

  it("hard limits maxLines to 200 even if larger value given", () => {
    const html = Array.from({ length: 300 }, (_, i) => `line ${i + 1}`).join("\n");
    const result = readHtmlRange(html, 1, 300, 500);
    // 500 > HARD_MAX_LINES (200), so should still truncate at 200
    assert.strictEqual(result.truncated, true);
    assert.strictEqual(result.endLine, 200);
  });
});

// ---------------------------------------------------------------------------
// Real fixture integration tests
// ---------------------------------------------------------------------------

describe("real fixture: refraction-intro-large.html", () => {
  let content: string;

  // Load fixture once for all tests in this describe block
  it.before = async () => {
    content = await fse.readFile(FIXTURE_PATH, "utf-8");
  };

  // Since node:test doesn't support before() in describe, we load inline
  it("searches for anim-chopstick and finds animation container", async () => {
    const c = await fse.readFile(FIXTURE_PATH, "utf-8");
    const result = searchInHtml(c, "anim-chopstick");
    assert.ok(result.totalMatches > 0, "should find anim-chopstick");
    // First match should include line 107 (the div with id="anim-chopstick")
    const found = result.matches.some(m => m.context.includes("anim-chopstick"));
    assert.ok(found, "context should contain anim-chopstick");
  });

  it("searches for anim-snell and finds Snell's law animation", async () => {
    const c = await fse.readFile(FIXTURE_PATH, "utf-8");
    const result = searchInHtml(c, "anim-snell");
    assert.ok(result.totalMatches > 0, "should find anim-snell");
    const found = result.matches.some(m => m.context.includes("anim-snell"));
    assert.ok(found, "context should contain anim-snell");
  });

  it("reads chopstick animation region (lines 107-140)", async () => {
    const c = await fse.readFile(FIXTURE_PATH, "utf-8");
    const result = readHtmlRange(c, 107, 140);
    assert.strictEqual(result.startLine, 107);
    assert.strictEqual(result.endLine, 140);
    assert.strictEqual(result.truncated, false);
    assert.ok(result.lines.includes("anim-chopstick"),
      "range 107-140 should contain anim-chopstick");
  });

  it("returns truncated=true for large range exceeding budgets (P1: chars bind first)", async () => {
    const c = await fse.readFile(FIXTURE_PATH, "utf-8");
    const result = readHtmlRange(c, 1, 300);
    assert.strictEqual(result.truncated, true, "300 lines > budgets should truncate");
    assert.strictEqual(result.truncatedBy, "chars", "long fixture lines hit the char budget first");
    // Fixture has 708 lines of text (wc -l reports 707 newline chars;
    // the file doesn't end with \n, so splitLines counts 708 text lines)
    assert.strictEqual(result.totalLines, 708, "fixture should have 708 text lines");
  });
});

// ---------------------------------------------------------------------------
// extractDomSkeleton
// ---------------------------------------------------------------------------

describe("extractDomSkeleton", () => {
  // --- 1. Basic skeleton extraction ---
  it("extracts skeleton from simple nested HTML", () => {
    const html = `<h1>Title</h1><div class="section" id="sec1"><h2>Subtitle</h2><p>Some text here</p></div>`;
    const result = extractDomSkeleton(html);
    assert.ok(result.skeleton.length > 0, "skeleton should not be empty");
    assert.ok(result.elementCount > 0, "should have elements");
    assert.ok(result.skeleton.includes("<h1>"), "should include h1 tag");
    assert.ok(result.skeleton.includes("<div"), "should include div tag");
    assert.ok(result.skeleton.includes("<h2>"), "should include h2 tag");
    assert.ok(result.skeleton.includes("<p>"), "should include p tag");
  });

  // --- 2. ID and class preservation ---
  it("preserves id and class attributes in skeleton", () => {
    const html = `<div class="section" id="refraction-law"><p>Text</p></div><div class="animation-container" id="anim-test"></div>`;
    const result = extractDomSkeleton(html);
    assert.ok(result.skeleton.includes('id="refraction-law"'), "should include id");
    assert.ok(result.skeleton.includes('class="section"'), "should include class");
    assert.ok(result.skeleton.includes('id="anim-test"'), "should include animation id");
  });

  // --- 3. Text preview ---
  it("shows first ~20 chars preview for h1/h2/p tags", () => {
    const shortText = "Short text";
    const longText = "This is a very long paragraph that should be truncated after twenty characters";
    const html = `<h1>${shortText}</h1><p>${longText}</p>`;
    const result = extractDomSkeleton(html);
    assert.ok(result.skeleton.includes(shortText), "should include short text in full");
    // Long text should be truncated with "..." — check for the actual truncated output
    assert.ok(
      result.skeleton.includes("This is a very long ..."),
      `should truncate long text, got: ${result.skeleton}`
    );
  });

  // --- 4. Style/script summary ---
  it("summarizes style blocks with rule count", () => {
    const html = `<style>body { color: red; } h1 { font-size: 14px; }</style><p>Text</p>`;
    const result = extractDomSkeleton(html);
    assert.ok(result.skeleton.includes("(2 rules)"), `should show rule count, got: ${result.skeleton}`);
    // Should NOT include the actual CSS content
    assert.ok(!result.skeleton.includes("color: red"), "should not include CSS content");
  });

  it("summarizes script blocks with function count", () => {
    const html = `<script>function foo() {} function bar() {} var x = 1;</script><p>Text</p>`;
    const result = extractDomSkeleton(html);
    assert.ok(result.skeleton.includes("(2 functions)"), `should show function count, got: ${result.skeleton}`);
    // Should NOT include the actual JS content
    assert.ok(!result.skeleton.includes("function foo"), "should not include JS content");
  });

  // --- 5. Max depth ---
  it("collapses elements deeper than 5 levels", () => {
    // Create 6 visible nesting levels using divs with id
    const html = `<div id="d1"><div id="d2"><div id="d3"><div id="d4"><div id="d5"><div id="d6"><p>Deep</p></div></div></div></div></div></div>`;
    const result = extractDomSkeleton(html);
    assert.ok(result.skeleton.includes("..."), `should show collapsed indicator for deep nesting, got: ${result.skeleton}`);
    // Should not show the <p> at depth 6
    assert.ok(!result.skeleton.includes("<p>"), "should not show elements beyond max depth");
  });

  // --- 6. Empty HTML ---
  it("returns empty skeleton for empty string", () => {
    const result = extractDomSkeleton("");
    assert.strictEqual(result.skeleton, "");
    assert.strictEqual(result.elementCount, 0);
  });

  it("returns empty skeleton for whitespace-only string", () => {
    const result = extractDomSkeleton("   \n  \n  ");
    assert.strictEqual(result.skeleton, "");
    assert.strictEqual(result.elementCount, 0);
  });

  // --- 7. Skips inline tags without id/class ---
  it("skips inline tags like span/a/em without id or class", () => {
    const html = `<p>Text <span>inline</span> <em>emphasis</em> <a href="#">link</a></p>`;
    const result = extractDomSkeleton(html);
    assert.ok(!result.skeleton.includes("<span>"), "should skip span without id/class");
    assert.ok(!result.skeleton.includes("<em>"), "should skip em without id/class");
    assert.ok(!result.skeleton.includes("<a>"), "should skip a without id/class");
  });

  it("shows inline tags that have id or class", () => {
    const html = `<p>Text <span id="special">inline</span></p>`;
    const result = extractDomSkeleton(html);
    assert.ok(result.skeleton.includes('id="special"'), "should show span with id");
  });

  // --- 8. Tree format verification ---
  it("uses proper tree characters for nested elements", () => {
    const html = `<div id="root"><h1>Title</h1><div id="child"><p>Text</p></div></div>`;
    const result = extractDomSkeleton(html);
    // Should contain tree characters
    assert.ok(
      result.skeleton.includes("├── ") || result.skeleton.includes("└── "),
      "should use tree characters"
    );
  });

  // --- 9. REAL FIXTURE TEST ---
  it("extracts skeleton from real 46KB refraction HTML fixture", async () => {
    const content = await fse.readFile(FIXTURE_PATH, "utf-8");
    // Extract body content
    const bodyMatch = content.match(/<body[^>]*>([\s\S]*?)<\/body>/i);
    const bodyContent = bodyMatch ? bodyMatch[1].trim() : content;

    const result = extractDomSkeleton(bodyContent);
    assert.ok(result.skeleton.length > 0, "skeleton should not be empty");
    assert.ok(result.elementCount > 0, "should have structural elements");

    // Skeleton should be compact (< 3KB for this fixture)
    assert.ok(
      result.skeleton.length < 3000,
      `Skeleton should be < 3KB, got ${result.skeleton.length} bytes`
    );

    // Should contain key animation IDs from the fixture
    assert.ok(
      result.skeleton.includes("anim-chopstick"),
      `skeleton should include anim-chopstick, got: ${result.skeleton.substring(0, 500)}`
    );
    assert.ok(
      result.skeleton.includes("anim-snell"),
      `skeleton should include anim-snell`
    );
    // Fixture uses "anim-total-reflect" not "anim-total-reflection"
    assert.ok(
      result.skeleton.includes("anim-total-reflect"),
      `skeleton should include anim-total-reflect`
    );

    // Style/script should be summarized, not shown in full
    assert.ok(
      result.skeleton.includes("rules)") || !result.skeleton.includes("font-family"),
      "style should be summarized"
    );
    assert.ok(
      result.skeleton.includes("functions)") || !result.skeleton.includes("function postToHost"),
      "script should be summarized"
    );
  });
});

// ---------------------------------------------------------------------------
// clusterMatchLines
// ---------------------------------------------------------------------------

describe("clusterMatchLines", () => {
  it("returns empty for no matches", () => {
    const clusters = clusterMatchLines([]);
    assert.deepStrictEqual(clusters, []);
  });

  it("returns single cluster for contiguous matches", () => {
    const clusters = clusterMatchLines([10, 12, 15]);
    assert.strictEqual(clusters.length, 1);
    assert.strictEqual(clusters[0].start, 10);
    assert.strictEqual(clusters[0].end, 15);
    assert.strictEqual(clusters[0].count, 3);
  });

  it("separates clusters when gap > 30", () => {
    const clusters = clusterMatchLines([10, 12, 50, 52]);
    assert.strictEqual(clusters.length, 2);
    // Sorted by count desc — both have 2, so order by first occurrence
    assert.strictEqual(clusters[0].count, 2);
    assert.strictEqual(clusters[1].count, 2);
  });

  it("sorts clusters by count descending (densest first)", () => {
    const clusters = clusterMatchLines([10, 12, 100, 200, 201, 202, 203, 204, 205]);
    // Cluster 200-205 has 6 matches, cluster 10-12 has 2, cluster 100 has 1
    assert.strictEqual(clusters[0].start, 200);
    assert.strictEqual(clusters[0].count, 6);
    assert.strictEqual(clusters[1].start, 10);
    assert.strictEqual(clusters[1].count, 2);
    assert.strictEqual(clusters[2].start, 100);
    assert.strictEqual(clusters[2].count, 1);
  });

  it("uses custom gap parameter", () => {
    // With gap=5, line 10 and 20 are in different clusters
    const clusters = clusterMatchLines([10, 20], 5);
    assert.strictEqual(clusters.length, 2);
    // With gap=15, they are in the same cluster
    const merged = clusterMatchLines([10, 20], 15);
    assert.strictEqual(merged.length, 1);
  });

  it("handles unsorted input", () => {
    const clusters = clusterMatchLines([100, 10, 50, 12, 52]);
    // 3 clusters: [10,12], [50,52], [100] — 100 is 48 lines from 52 (> gap=30)
    assert.strictEqual(clusters.length, 3);
    // Sorted by count desc: [10,12] and [50,52] both have 2, [100] has 1
    assert.strictEqual(clusters[0].count, 2);
    assert.strictEqual(clusters[2].count, 1);
  });
});

// ---------------------------------------------------------------------------
// selectDetailLevel
// ---------------------------------------------------------------------------

describe("selectDetailLevel", () => {
  it("returns 'full' for 0 matches", () => {
    assert.strictEqual(selectDetailLevel(0, 5), "full");
  });

  it("returns 'full' for 1 match", () => {
    assert.strictEqual(selectDetailLevel(1, 5), "full");
  });

  it("returns 'full' for 3 matches", () => {
    assert.strictEqual(selectDetailLevel(3, 5), "full");
  });

  it("returns 'compact' for 4 matches (with max_matches=5)", () => {
    assert.strictEqual(selectDetailLevel(4, 5), "compact");
  });

  it("returns 'compact' for matches equal to max_matches", () => {
    assert.strictEqual(selectDetailLevel(5, 5), "compact");
  });

  it("returns 'index' when totalMatches > max_matches", () => {
    assert.strictEqual(selectDetailLevel(23, 5), "index");
  });

  it("returns 'index' for 6 matches with max_matches=5", () => {
    assert.strictEqual(selectDetailLevel(6, 5), "index");
  });
});

// ---------------------------------------------------------------------------
// formatSearchDetail
// ---------------------------------------------------------------------------

describe("formatSearchDetail", () => {
  // --- 0 matches ---
  it("returns 'not found' message for 0 matches", () => {
    const result = { matches: [], totalMatches: 0, truncated: false };
    const detail = formatSearchDetail(result, "full", "nonexistent");
    assert.strictEqual(detail, '未找到匹配「nonexistent」的代码');
  });

  // --- 1-3 matches: full level ---
  it("returns full context for 1 match", () => {
    const html = "line1\nline2 TARGET\nline3\nline4\nline5\nline6\nline7";
    const searchResult = searchInHtml(html, "TARGET", { contextLines: 2 });
    const detail = formatSearchDetail(searchResult, "full", "TARGET");
    assert.ok(detail.includes("Match (line"), "should include match header");
    assert.ok(detail.includes("TARGET"), "should include match content");
    // Should show context lines around the match
    const lines = detail.split("\n");
    assert.ok(lines.length >= 3, "should show context lines around match");
  });

  it("returns full context for 3 matches", () => {
    const html = "line1 A\nline2\nline3 A\nline4\nline5 A\nline6\nline7";
    const searchResult = searchInHtml(html, "A", { contextLines: 1, maxMatches: 10 });
    assert.strictEqual(searchResult.totalMatches, 3);
    const detail = formatSearchDetail(searchResult, "full", "A");
    assert.ok(detail.includes("A"), "should include match content");
  });

  // --- 4+ matches: compact level ---
  it("returns compact context for compact level (reduced context lines)", () => {
    const html = Array.from({ length: 30 }, (_, i) => `line ${i + 1} HIT`).join("\n");
    const searchResult = searchInHtml(html, "HIT", { contextLines: 5, maxMatches: 10 });
    const detail = formatSearchDetail(searchResult, "compact", "HIT");
    assert.ok(detail.includes("HIT"), "compact should include match content");
    // Compact should be shorter than full
    const fullDetail = formatSearchDetail(searchResult, "full", "HIT");
    assert.ok(
      detail.length <= fullDetail.length,
      "compact should be no longer than full"
    );
  });

  // --- index level ---
  it("returns index format with line previews for index level", () => {
    const html = Array.from({ length: 20 }, (_, i) => `line ${i + 1} SEARCH_TERM content here`).join("\n");
    const searchResult = searchInHtml(html, "SEARCH_TERM", { maxMatches: 5 });
    const detail = formatSearchDetail(searchResult, "index", "SEARCH_TERM");
    assert.ok(detail.includes("找到"), "should show match count header");
    assert.ok(detail.includes("line "), "should show line numbers");
    assert.ok(detail.includes("提示："), "should include hint to use read_html_range");
    // Should include cluster summary for many matches
    assert.ok(detail.includes("匹配集中区域"), "should show cluster region for many matches");
  });

  it("truncates long lines to 80 chars in index format", () => {
    const longLine = "x".repeat(200) + " TARGET";
    const html = Array.from({ length: 5 }, (_, i) => longLine).join("\n");
    const searchResult = searchInHtml(html, "TARGET", { maxMatches: 10 });
    const detail = formatSearchDetail(searchResult, "index", "TARGET");
    // No line should exceed 80 chars + line number prefix
    for (const line of detail.split("\n")) {
      if (line.startsWith("line ")) {
        assert.ok(line.length <= 120, `index line too long: ${line.length} chars`);
      }
    }
  });

  // --- Auto-downgrade ---
  it("auto-downgrades from full to compact when exceeding DETAIL_CHAR_LIMIT", () => {
    // Create many matches that will produce a long full detail
    const html = Array.from({ length: 50 }, (_, i) => `line ${i + 1} ${"X".repeat(100)} TARGET`).join("\n");
    const searchResult = searchInHtml(html, "TARGET", { contextLines: 5, maxMatches: 50 });
    const detail = formatSearchDetail(searchResult, "full", "TARGET");
    // Should have been auto-downgraded; result should be within limit
    assert.ok(
      detail.length <= DETAIL_CHAR_LIMIT * 3, // allow some slack for first try at downgrade
      `detail should be reasonably short after downgrade, got ${detail.length} chars`
    );
  });

  it("auto-downgrades from compact to index when still exceeding limit", () => {
    // Even compact is too long → should fall back to index
    const html = Array.from({ length: 100 }, (_, i) => `line ${i + 1} ${"Y".repeat(100)} MATCH`).join("\n");
    const searchResult = searchInHtml(html, "MATCH", { contextLines: 5, maxMatches: 100 });
    const detail = formatSearchDetail(searchResult, "compact", "MATCH");
    // Should eventually land on index format which is always short
    assert.ok(
      detail.includes("提示：") || detail.length <= DETAIL_CHAR_LIMIT * 2,
      "should auto-downgrade to index when compact is too long"
    );
  });

  // --- Truncation note ---
  it("includes truncation note when results are truncated", () => {
    const html = Array.from({ length: 20 }, (_, i) => `line ${i + 1} FOUND`).join("\n");
    const searchResult = searchInHtml(html, "FOUND", { maxMatches: 3 });
    assert.strictEqual(searchResult.truncated, true);
    const detail = formatSearchDetail(searchResult, "full", "FOUND");
    assert.ok(detail.includes("已截断"), "should mention truncation");
  });

  // --- Real fixture test ---
  it("formats anim-chopstick search result at appropriate level", async () => {
    const content = await fse.readFile(FIXTURE_PATH, "utf-8");
    const searchResult = searchInHtml(content, "anim-chopstick", { maxMatches: 5 });
    const level = selectDetailLevel(searchResult.totalMatches, 5);
    const detail = formatSearchDetail(searchResult, level, "anim-chopstick");

    // anim-chopstick has many matches → should be index or compact
    assert.ok(detail.length > 0, "detail should not be empty");
    assert.ok(detail.length <= DETAIL_CHAR_LIMIT * 2,
      `detail should be reasonably compact, got ${detail.length} chars`);
  });

  // --- Cluster summary in index format ---
  it("includes cluster summary in index format when matches span multiple regions", async () => {
    const content = await fse.readFile(FIXTURE_PATH, "utf-8");
    const searchResult = searchInHtml(content, "anim-chopstick", { maxMatches: 5 });
    // Force index level (totalMatches > maxMatches)
    const detail = formatSearchDetail(searchResult, "index", "anim-chopstick");
    // With 23 matches all in lines 107-161, it's a single cluster but still gets a summary
    assert.ok(
      detail.includes("匹配集中区域") || detail.includes("区域分布"),
      `should include cluster summary, got: ${detail.substring(0, 400)}`,
    );
    assert.ok(detail.includes("建议"), "should suggest reading range");
  });

  it("omits cluster summary when only a few matching lines", () => {
    // Only 2 matching lines → no cluster summary
    const html = ["line 1", "TARGET", "line 3", "TARGET"].join("\n");
    const searchResult = searchInHtml(html, "TARGET", { maxMatches: 3 });
    const detail = formatSearchDetail(searchResult, "index", "TARGET");
    assert.ok(!detail.includes("区域分布"), `should not include cluster summary for few matches, got: ${detail}`);
  });
});

// ---------------------------------------------------------------------------
// P1: readHtmlRange char budget (dual-budget: lines + chars, first-hit wins)
// ---------------------------------------------------------------------------

describe("readHtmlRange char budget", () => {
  it("stops at char budget when long lines exceed 6000 chars before 150 lines", () => {
    // 10 lines × ~2005 chars each — line budget (150) never binds, char budget must.
    const html = Array.from({ length: 10 }, (_, i) => `L${i + 1}-` + "x".repeat(2000)).join("\n");
    const result = readHtmlRange(html, 1, 10);
    assert.strictEqual(result.truncated, true);
    assert.strictEqual(result.truncatedBy, "chars");
    // ~2012 chars/line incl prefix → lines 1-2 fit (~4024), line 3 would exceed 6000.
    assert.strictEqual(result.startLine, 1);
    assert.strictEqual(result.endLine, 2);
    assert.ok(result.returnedChars <= 6000, `returnedChars ${result.returnedChars} should be <= 6000`);
    assert.strictEqual(result.lines.split("\n").length, 2);
  });

  it("hard-truncates a single 50KB minified line instead of returning it whole", () => {
    const html = "y".repeat(50000);
    const result = readHtmlRange(html, 1, 1);
    assert.strictEqual(result.truncated, true);
    assert.strictEqual(result.truncatedBy, "chars");
    assert.ok(result.lines.includes("[单行超长已截断]"), "should mark single-line truncation");
    assert.ok(result.lines.length <= 8000 + 100, `single line output ${result.lines.length} should be capped`);
  });

  it("line budget still wins for short lines (300 short lines → ends at 150)", () => {
    const html = Array.from({ length: 300 }, (_, i) => `line ${i + 1}`).join("\n");
    const result = readHtmlRange(html, 1, 300);
    assert.strictEqual(result.truncated, true);
    assert.strictEqual(result.truncatedBy, "lines");
    assert.strictEqual(result.endLine, 150);
  });

  it("reports truncatedBy=null when nothing is truncated", () => {
    const html = Array.from({ length: 10 }, (_, i) => `line ${i + 1}`).join("\n");
    const result = readHtmlRange(html, 1, 10);
    assert.strictEqual(result.truncated, false);
    assert.strictEqual(result.truncatedBy, null);
    assert.strictEqual(result.endLine, 10);
  });

  it("respects custom maxChars parameter", () => {
    const html = Array.from({ length: 10 }, (_, i) => `L${i + 1}-` + "x".repeat(2000)).join("\n");
    const result = readHtmlRange(html, 1, 10, undefined, 4000);
    assert.strictEqual(result.truncated, true);
    assert.strictEqual(result.truncatedBy, "chars");
    // ~2012 chars/line → only line 1 fits in 4000.
    assert.strictEqual(result.endLine, 1);
  });

  it("hard limits maxChars to 8000 even if larger value given", () => {
    const html = Array.from({ length: 10 }, (_, i) => `L${i + 1}-` + "x".repeat(2000)).join("\n");
    const result = readHtmlRange(html, 1, 10, undefined, 100000);
    assert.strictEqual(result.truncated, true);
    assert.strictEqual(result.truncatedBy, "chars");
    // 8000 hard cap → lines 1-3 fit (~6036), line 4 (~8048) would exceed.
    assert.strictEqual(result.endLine, 3);
  });
});

// ---------------------------------------------------------------------------
// P1: searchInHtml hard clamps (defense in depth for unbounded callers)
// ---------------------------------------------------------------------------

describe("searchInHtml hard clamps", () => {
  it("clamps maxMatches to 20 even if larger value given", () => {
    // Matches on every 5th line so windows never merge (contextLines=0).
    const html = Array.from({ length: 200 }, (_, i) =>
      (i % 5 === 0 ? `MATCH line ${i + 1}` : `filler ${i + 1}`)).join("\n");
    const result = searchInHtml(html, "MATCH", { contextLines: 0, maxMatches: 60 });
    assert.strictEqual(result.totalMatches, 40);
    assert.strictEqual(result.truncated, true);
    assert.strictEqual(result.matches.length, 20);
  });

  it("clamps contextLines to 10 even if larger value given", () => {
    const lines = Array.from({ length: 100 }, (_, i) => `filler ${i + 1}`);
    lines[49] = "TARGET here";
    const result = searchInHtml(lines.join("\n"), "TARGET", { contextLines: 50 });
    assert.strictEqual(result.totalMatches, 1);
    assert.strictEqual(result.matches.length, 1);
    // 10 + 1 + 10 → window lines 40-60.
    assert.strictEqual(result.matches[0].line, 40);
    assert.strictEqual(result.matches[0].endLine, 60);
  });
});
