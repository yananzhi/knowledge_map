import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  NODE_ID_RE,
  resolveIdConflicts,
  sanitizeId,
  isTempNodeId,
  tryDeriveSemanticId,
  TEMP_NODE_ID_PREFIX,
} from "./node-id.js";

describe("node-id", () => {
  describe("NODE_ID_RE", () => {
    it("accepts lowercase letter segments joined by hyphens", () => {
      assert.ok(NODE_ID_RE.test("math"));
      assert.ok(NODE_ID_RE.test("math-fraction"));
      assert.ok(NODE_ID_RE.test("a-b-c"));
    });

    it("accepts digits after the first letter in each segment", () => {
      assert.ok(NODE_ID_RE.test("math2"));
      assert.ok(NODE_ID_RE.test("grade4-vocab"));
      assert.ok(NODE_ID_RE.test("physics101"));
      assert.ok(NODE_ID_RE.test("level3-unit2"));
    });

    it("rejects segments starting with digits", () => {
      assert.ok(!NODE_ID_RE.test("2math"));
      assert.ok(!NODE_ID_RE.test("math-2"));
      assert.ok(!NODE_ID_RE.test("grade-4vocab"));
    });

    it("rejects uppercase, underscores, consecutive/leading/trailing hyphens", () => {
      assert.ok(!NODE_ID_RE.test("Math"));
      assert.ok(!NODE_ID_RE.test("math_2"));
      assert.ok(!NODE_ID_RE.test("physics-"));
      assert.ok(!NODE_ID_RE.test("-a-b"));
      assert.ok(!NODE_ID_RE.test("cat--dog"));
      assert.ok(!NODE_ID_RE.test(""));
    });
  });

  describe("resolveIdConflicts", () => {
    it("returns original id when no conflict", () => {
      const m = resolveIdConflicts(["math"], new Set(["science"]));
      assert.equal(m.get("math"), "math");
    });

    it("appends -n2, -n3 on conflict (each segment starts with letter)", () => {
      // First "math" already exists → resolves to math-n2
      const m1 = resolveIdConflicts(["math"], new Set(["math"]));
      assert.equal(m1.get("math"), "math-n2");
      // When math-n2 is also taken → resolves to math-n3
      const m2 = resolveIdConflicts(["math"], new Set(["math", "math-n2"]));
      assert.equal(m2.get("math"), "math-n3");
    });

    it("produces NODE_ID_RE-valid ids", () => {
      const m = resolveIdConflicts(["math", "math"], new Set(["math"]));
      for (const id of m.values()) {
        assert.ok(NODE_ID_RE.test(id), `conflict-resolved ID "${id}" must match NODE_ID_RE`);
      }
    });

    it("throws instead of reusing -n1000 when -n2…-n999 are all taken", () => {
      const used = new Set<string>(["math"]);
      for (let i = 2; i <= 999; i++) used.add(`math-n${i}`);
      assert.throws(() => resolveIdConflicts(["math"], used), /占满/);
    });
  });

  describe("sanitizeId", () => {
    it("lowercases and replaces illegal chars with hyphens", () => {
      assert.equal(sanitizeId("Math Fraction"), "math-fraction");
    });

    it("preserves digits within segments (after first letter)", () => {
      // "math2" → "math2" (digit after letter, no prefix needed)
      assert.equal(sanitizeId("math2"), "math2");
    });

    it("prefixes segment-starting digits with n", () => {
      // "2math" → "n2math" (digit at start of first segment)
      assert.equal(sanitizeId("2math"), "n2math");
      // "grade-4vocab" → "grade-n4vocab" (digit at start of second segment)
      assert.equal(sanitizeId("grade-4vocab"), "grade-n4vocab");
    });
  });

  describe("isTempNodeId", () => {
    it("matches the temp prefix and its suffixed variants", () => {
      assert.ok(isTempNodeId(TEMP_NODE_ID_PREFIX));
      assert.ok(isTempNodeId("new-node-n2"));
      assert.ok(isTempNodeId("new-node-n3"));
    });

    it("rejects semantic ids", () => {
      assert.ok(!isTempNodeId("math"));
      assert.ok(!isTempNodeId("math-fraction"));
      assert.ok(!isTempNodeId("new")); // prefix must be exact "new-node"
      assert.ok(!isTempNodeId("new-nodes")); // "new-nodes" starts with "new-node" but is its own word
    });
  });

  describe("tryDeriveSemanticId", () => {
    it("derives a valid id from an English label and resolves conflicts", () => {
      const id = tryDeriveSemanticId("Fraction", new Set(["math"]));
      assert.equal(id, "fraction");
    });

    it("resolves conflicts against existing ids with n-prefixed suffix", () => {
      const id = tryDeriveSemanticId("fraction", new Set(["fraction"]));
      assert.equal(id, "fraction-n2");
    });

    it("returns null for a pure-Chinese label (sanitize yields empty/illegal)", () => {
      // "新节点" → sanitize → "" → fails NODE_ID_RE
      const id = tryDeriveSemanticId("新节点", new Set());
      assert.equal(id, null);
    });

    it("derives valid id from label with digits (math2 is now legal)", () => {
      // "math2" → sanitize → "math2" → matches NODE_ID_RE ✓
      const id = tryDeriveSemanticId("math2", new Set());
      assert.equal(id, "math2");
    });

    it("derives id from mixed CJK+English label (CJK stripped to hyphens)", () => {
      // "分数 fraction" → sanitize → "fraction" (leading hyphen from CJK stripped)
      const id = tryDeriveSemanticId("分数 fraction", new Set());
      assert.equal(id, "fraction");
    });
  });
});
