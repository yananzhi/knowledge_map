/**
 * TDD bug-reproduction + regression tests for shared remap helpers.
 *
 * Bug being fixed: the old clone-only `remapCloneHtmlUrls` in map-service used a
 * hardcoded regex `/\/api\/pages\/([^/]+)\/([a-z]+(-[a-z]+)*)\//g` which cannot
 * match node IDs containing digits (e.g. `math2`, `grade4-vocab`). After the
 * Node-ID relaxation that allows digits, clone/rename of such nodes silently
 * left stale URLs pointing at the old ID. The shared `remapHtmlUrls` builds its
 * matcher from idMap keys and handles digit-containing IDs correctly.
 *
 * Per CLAUDE.md TDD routine: the BUG: test below reproduced the failure against
 * the old regex; after the fix it asserts the expected (correct) behavior.
 */
import { test, describe, it } from "node:test";
import assert from "node:assert/strict";
import { remapHtmlUrls, remapExtraJsonIds } from "./remap.js";

describe("share/remap: remapHtmlUrls", () => {
  it("BUG: rewrites URLs whose nodeId contains digits", () => {
    // Old regex [a-z]+(-[a-z]+)* would NOT match "math2" or "grade4-vocab".
    const idMap = new Map<string, string>([
      ["math2", "math2-n1"],
      ["grade4-vocab", "grade4-vocab-n1"],
    ]);
    const html = [
      '<a href="/api/pages/u1/math2/sec1">m</a>',
      '<a href="/api/pages/u1/grade4-vocab/sec2">g</a>',
    ].join("");
    const out = remapHtmlUrls(html, idMap, "u1");
    assert.ok(out.includes("/api/pages/u1/math2-n1/sec1"), `math2 rewrite missing: ${out}`);
    assert.ok(out.includes("/api/pages/u1/grade4-vocab-n1/sec2"), `grade4-vocab rewrite missing: ${out}`);
  });

  it("longest-id-first so category is not eaten by cat", () => {
    const idMap = new Map<string, string>([
      ["cat", "cat-n2"],
      ["category", "category-n3"],
    ]);
    const html = '<a href="/api/pages/u1/category/y">s</a>';
    const out = remapHtmlUrls(html, idMap, "u1");
    assert.ok(out.includes("/api/pages/u1/category-n3/y"), `category rewrite: ${out}`);
    assert.ok(!out.includes("cat-n2"), `category should not be partially matched as cat: ${out}`);
  });

  it("rewrites userId segment to importingUserId", () => {
    const idMap = new Map<string, string>([["alpha", "alpha-n1"]]);
    const html = '<a href="/api/pages/exporter/alpha/x">a</a>';
    const out = remapHtmlUrls(html, idMap, "importer");
    assert.ok(out.includes("/api/pages/importer/alpha-n1/x"), `userId rewrite: ${out}`);
    assert.ok(!out.includes("/api/pages/exporter/"), `old userId should be gone: ${out}`);
  });

  it("no-op when idMap is empty", () => {
    const html = '<a href="/api/pages/u1/foo/x">f</a>';
    assert.equal(remapHtmlUrls(html, new Map(), "u1"), html);
  });

  it("rewrites no-trailing-slash / query / hash shapes", () => {
    const idMap = new Map<string, string>([["page-b", "page-b-n2"]]);
    const html = [
      '<a href="/api/pages/u1/page-b">x</a>',
      '<a href="/api/pages/u1/page-b?x=1">y</a>',
      '<a href="/api/pages/u1/page-b#s">z</a>',
    ].join("");
    const out = remapHtmlUrls(html, idMap, "u1");
    assert.ok(out.includes('href="/api/pages/u1/page-b-n2"'), `bare: ${out}`);
    assert.ok(out.includes('href="/api/pages/u1/page-b-n2?x=1"'), `query: ${out}`);
    assert.ok(out.includes('href="/api/pages/u1/page-b-n2#s"'), `hash: ${out}`);
  });

  it("internalizes absolute URLs to site-relative paths (host dropped)", () => {
    const idMap = new Map<string, string>([["page-b", "page-b-n2"]]);
    const html = '<a href="https://evil.test/api/pages/u1/page-b/x">y</a>';
    const out = remapHtmlUrls(html, idMap, "importer");
    assert.ok(!out.includes("evil.test"), `host must be dropped: ${out}`);
    assert.ok(out.includes('href="/api/pages/importer/page-b-n2/x"'), `internalized: ${out}`);
  });

  it("rewrites srcset and data-href substrings with the same rule", () => {
    const idMap = new Map<string, string>([["page-b", "page-b-n2"]]);
    const html = '<img srcset="/api/pages/u1/page-b/x 2x" data-href="/api/pages/u1/page-b">';
    const out = remapHtmlUrls(html, idMap, "u1");
    assert.ok(out.includes("/api/pages/u1/page-b-n2/x 2x"), `srcset: ${out}`);
    assert.ok(out.includes('data-href="/api/pages/u1/page-b-n2"'), `data-href: ${out}`);
  });

  it("leaves off-package ids and external CDN images untouched", () => {
    const idMap = new Map<string, string>([["page-b", "page-b-n2"]]);
    const html = '<a href="/api/pages/u1/other/x">o</a><img src="https://cdn/x.png">';
    const out = remapHtmlUrls(html, idMap, "u1");
    assert.ok(out.includes("/api/pages/u1/other/x"), `off-package: ${out}`);
    assert.ok(out.includes('src="https://cdn/x.png"'), `cdn: ${out}`);
  });
});

describe("share/remap: remapExtraJsonIds", () => {
  it("remaps wrongbook parent_node_id, source_exam_nodes, exam_node_id", () => {
    const idMap = new Map<string, string>([
      ["exam2", "exam2-n1"],
      ["node3", "node3-n1"],
    ]);
    const raw = JSON.stringify({
      parent_node_id: "exam2",
      entries: [
        {
          source_exam_nodes: ["node3", "other"],
          wrong_records: [{ exam_node_id: "exam2" }],
        },
      ],
    });
    const out = JSON.parse(remapExtraJsonIds(raw, idMap));
    assert.equal(out.parent_node_id, "exam2-n1");
    assert.deepEqual(out.entries[0].source_exam_nodes, ["node3-n1"]);
    assert.equal(out.entries[0].wrong_records[0].exam_node_id, "exam2-n1");
  });

  it("prunes package-external ids from source_exam_nodes (no wild pointers)", () => {
    const idMap = new Map<string, string>([["node3", "node3-n1"]]);
    const raw = JSON.stringify({ parent_node_id: "node3", entries: [{ source_exam_nodes: ["node3", "ghost"] }] });
    const out = JSON.parse(remapExtraJsonIds(raw, idMap));
    assert.deepEqual(out.entries[0].source_exam_nodes, ["node3-n1"]);
  });

  it("no-op when idMap is empty", () => {
    const raw = '{"parent_node_id":"x"}';
    assert.equal(remapExtraJsonIds(raw, new Map()), raw);
  });

  it("throws a named Chinese error on unparseable extra json (no silent bad write)", () => {
    assert.throws(
      () => remapExtraJsonIds("not json", new Map([["a", "b"]]), "wrongbook.json"),
      /wrongbook\.json.*合法 JSON/,
    );
  });
});
