import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { resolveIdConflicts, sanitizeId, NODE_ID_RE } from "./node-id-utils.js";

describe("node-id-utils", () => {
  describe("NODE_ID_RE", () => {
    it("accepts valid IDs", () => {
      assert.ok(NODE_ID_RE.test("math"));
      assert.ok(NODE_ID_RE.test("math-fraction"));
      assert.ok(NODE_ID_RE.test("a-b-c"));
      assert.ok(NODE_ID_RE.test("science-mechanics"));
    });

    it("accepts digits after the first letter in each segment", () => {
      assert.ok(NODE_ID_RE.test("math2"));
      assert.ok(NODE_ID_RE.test("grade4-vocab"));
      assert.ok(NODE_ID_RE.test("physics101"));
    });

    it("rejects segments starting with digits", () => {
      assert.ok(!NODE_ID_RE.test("2math"));
      assert.ok(!NODE_ID_RE.test("math-2"));
      assert.ok(!NODE_ID_RE.test("grade-4vocab"));
    });

    it("rejects invalid IDs", () => {
      assert.ok(!NODE_ID_RE.test("Math"));          // uppercase
      assert.ok(!NODE_ID_RE.test("math_fraction")); // underscore
      assert.ok(!NODE_ID_RE.test("physics-"));      // trailing hyphen
      assert.ok(!NODE_ID_RE.test("-a-b"));          // leading hyphen
      assert.ok(!NODE_ID_RE.test("cat--dog"));      // consecutive hyphens
    });
  });

  describe("resolveIdConflicts", () => {
    it("returns original ID when no conflict", () => {
      const result = resolveIdConflicts(["math"], new Set(["chinese", "english"]));
      assert.equal(result.get("math"), "math");
    });

    it("appends -n2 when ID conflicts", () => {
      const result = resolveIdConflicts(["math"], new Set(["math", "chinese"]));
      assert.equal(result.get("math"), "math-n2");
    });

    it("increments suffix when -n2 also conflicts", () => {
      const result = resolveIdConflicts(
        ["math"],
        new Set(["math", "math-n2", "math-n3"]),
      );
      assert.equal(result.get("math"), "math-n4");
    });

    it("resolves multiple IDs in order", () => {
      const result = resolveIdConflicts(
        ["math", "chinese"],
        new Set(["math"]),
      );
      assert.equal(result.get("math"), "math-n2");
      assert.equal(result.get("chinese"), "chinese");
    });

    it("resolves when first clone already uses -n2", () => {
      // Simulate second clone: math-n2 already exists from first clone
      const result = resolveIdConflicts(
        ["math"],
        new Set(["math", "math-n2"]),
      );
      assert.equal(result.get("math"), "math-n3");
    });

    it("all resolved IDs are valid per NODE_ID_RE", () => {
      const result = resolveIdConflicts(
        ["math", "math-algebra", "math-algebra-intro"],
        new Set(["math", "math-algebra"]),
      );
      for (const [, resolved] of result) {
        assert.ok(NODE_ID_RE.test(resolved), `resolved ID "${resolved}" should be valid`);
      }
    });

    it("each suffix segment starts with a letter", () => {
      // Even with many conflicts, suffixes are n2, n3, ... — each starts with 'n'
      const existing = new Set(["math"]);
      for (let i = 2; i <= 100; i++) {
        existing.add(`math-n${i}`);
      }
      const result = resolveIdConflicts(["math"], existing);
      const resolved = result.get("math")!;
      // The key invariant: every segment starts with a letter (no -<digit>)
      assert.ok(!/-\d/.test(resolved), `resolved ID "${resolved}" should not have a digit-leading segment`);
      assert.ok(NODE_ID_RE.test(resolved), `resolved ID "${resolved}" should be valid`);
    });
  });

  describe("sanitizeId", () => {
    it("lowercases input", () => {
      assert.equal(sanitizeId("Math"), "math");
      assert.equal(sanitizeId("MATH-FRACTION"), "math-fraction");
    });

    it("replaces non-allowed characters with hyphens", () => {
      assert.equal(sanitizeId("math_fraction"), "math-fraction");
      assert.equal(sanitizeId("math space"), "math-space");
    });

    it("collapses consecutive hyphens", () => {
      assert.equal(sanitizeId("math___fraction"), "math-fraction");
    });

    it("strips leading/trailing hyphens", () => {
      assert.equal(sanitizeId("-math-"), "math");
    });

    it("preserves digits within segments (after first letter)", () => {
      assert.equal(sanitizeId("math2"), "math2");
      assert.equal(sanitizeId("grade4vocab"), "grade4vocab");
      assert.equal(sanitizeId("physics123"), "physics123");
    });

    it("prefixes segment-leading digits with n", () => {
      assert.equal(sanitizeId("math-2"), "math-n2");
      assert.equal(sanitizeId("2math"), "n2math");
    });

    it("produces valid IDs when digits follow letters", () => {
      const result = sanitizeId("math2");
      assert.equal(result, "math2");
      assert.ok(NODE_ID_RE.test(result), "math2 should be valid");
    });
  });
});
