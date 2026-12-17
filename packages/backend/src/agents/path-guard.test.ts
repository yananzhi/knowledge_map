import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  validateSafePath,
  isValidUserId,
  isValidNodeId,
  isValidVizId,
  isValidHtmlFilename,
  isValidSessionId,
  isValidTraceId,
  maskApiKey,
  wouldCreateCycle,
} from "./path-guard.js";

const DATA_DIR = "/app/data";

describe("validateSafePath", () => {
  it("should allow valid node file path (folder structure)", () => {
    const result = validateSafePath(DATA_DIR, "default", "nodes/math/node.json");
    assert.equal(result.safe, true);
  });

  it("should allow valid mastery file path", () => {
    const result = validateSafePath(DATA_DIR, "default", "nodes/math/mastery.json");
    assert.equal(result.safe, true);
  });

  it("should reject path traversal via ..", () => {
    const result = validateSafePath(DATA_DIR, "default", "../../etc/passwd");
    assert.equal(result.safe, false);
    assert.ok(result.reason?.includes(".."));
  });

  it("should reject .git directory access", () => {
    const result = validateSafePath(DATA_DIR, "default", ".git/config");
    assert.equal(result.safe, false);
    assert.ok(result.reason?.includes(".git"));
  });

  it("should reject .git in nested path", () => {
    const result = validateSafePath(DATA_DIR, "default", "nodes/.git/HEAD");
    assert.equal(result.safe, false);
  });

  it("should reject config.json access", () => {
    const result = validateSafePath(DATA_DIR, "default", "config.json");
    assert.equal(result.safe, false);
    assert.ok(result.reason?.includes("config.json"));
  });

  it("should reject .env access", () => {
    const result = validateSafePath(DATA_DIR, "default", ".env");
    assert.equal(result.safe, false);
  });

  it("should reject credentials.json access", () => {
    const result = validateSafePath(DATA_DIR, "default", "credentials.json");
    assert.equal(result.safe, false);
  });

  it("should allow profile.json (v2.3: 学习数据非敏感，归 ProfileService 内部白名单)", () => {
    const result = validateSafePath(DATA_DIR, "default", "profile.json");
    assert.equal(result.safe, true);
  });

  it("should allow learning-plan.json (v2.3)", () => {
    const result = validateSafePath(DATA_DIR, "default", "learning-plan.json");
    assert.equal(result.safe, true);
  });

  it("should reject _ prefix path on write mode", () => {
    const result = validateSafePath(DATA_DIR, "default", "nodes/_trash.json", "write");
    assert.equal(result.safe, false);
    assert.ok(result.reason?.includes("_"));
  });

  it("should reject _ prefix path on delete mode", () => {
    const result = validateSafePath(DATA_DIR, "default", "nodes/_tmp/somefile.html", "delete");
    assert.equal(result.safe, false);
  });

  it("should allow _ prefix path on read mode", () => {
    const result = validateSafePath(DATA_DIR, "default", "nodes/_inbox.json", "read");
    assert.equal(result.safe, true);
  });

  it("should reject invalid userId with path separators", () => {
    const result = validateSafePath(DATA_DIR, "../etc", "map.json");
    assert.equal(result.safe, false);
    assert.ok(result.reason?.includes("userId"));
  });

  it("should reject empty userId", () => {
    const result = validateSafePath(DATA_DIR, "", "map.json");
    assert.equal(result.safe, false);
  });

  it("should reject userId exceeding 64 chars", () => {
    const longId = "a".repeat(65);
    const result = validateSafePath(DATA_DIR, longId, "map.json");
    assert.equal(result.safe, false);
  });

  it("should reject path escaping user directory", () => {
    const result = validateSafePath(DATA_DIR, "default", "../../../etc/passwd");
    assert.equal(result.safe, false);
  });
});

describe("isValidUserId", () => {
  it("should accept valid userIds", () => {
    assert.equal(isValidUserId("default"), true);
    assert.equal(isValidUserId("user-123"), true);
    assert.equal(isValidUserId("a_b"), true);
  });

  it("should reject empty userId", () => {
    assert.equal(isValidUserId(""), false);
  });

  it("should reject userId with path traversal", () => {
    assert.equal(isValidUserId("../etc"), false);
  });

  it("should reject userId with special chars", () => {
    assert.equal(isValidUserId("user@name"), false);
    assert.equal(isValidUserId("user name"), false);
  });

  it("should reject userId exceeding 64 chars", () => {
    assert.equal(isValidUserId("a".repeat(65)), false);
  });
});

describe("isValidNodeId", () => {
  it("should accept single-segment IDs (root subjects)", () => {
    assert.equal(isValidNodeId("math"), true);
    assert.equal(isValidNodeId("chinese"), true);
  });

  it("should accept multi-segment IDs", () => {
    assert.equal(isValidNodeId("math-fraction"), true);
    assert.equal(isValidNodeId("math-fraction-add"), true);
  });

  it("should reject _ prefix IDs", () => {
    assert.equal(isValidNodeId("_trash"), false);
    assert.equal(isValidNodeId("_inbox"), false);
  });

  it("should reject uppercase", () => {
    assert.equal(isValidNodeId("Math"), false);
  });

  it("should reject path traversal", () => {
    assert.equal(isValidNodeId("../../etc"), false);
  });

  it("should reject trailing hyphen", () => {
    assert.equal(isValidNodeId("math-"), false);
  });

  it("should reject double hyphen", () => {
    assert.equal(isValidNodeId("math--fraction"), false);
  });

  it("should reject numbers-only segments", () => {
    assert.equal(isValidNodeId("123"), false);
  });
});

describe("isValidVizId", () => {
  it("should accept viz IDs with digits", () => {
    assert.equal(isValidVizId("viz-1"), true);
    assert.equal(isValidVizId("viz-2"), true);
  });

  it("should accept pure letter viz IDs", () => {
    assert.equal(isValidVizId("reflection-demo"), true);
  });

  it("should reject IDs starting with digit", () => {
    assert.equal(isValidVizId("1bad"), false);
  });

  it("should reject empty", () => {
    assert.equal(isValidVizId(""), false);
  });

  it("should reject uppercase", () => {
    assert.equal(isValidVizId("Viz-1"), false);
  });

  it("should reject underscore", () => {
    assert.equal(isValidVizId("_bad"), false);
  });
});

describe("isValidSessionId", () => {
  it("should accept valid session IDs", () => {
    assert.equal(isValidSessionId("s_20260515_100000"), true);
  });

  it("should reject invalid formats", () => {
    assert.equal(isValidSessionId("abc"), false);
    assert.equal(isValidSessionId("s_123"), false);
  });
});

describe("isValidTraceId", () => {
  it("should accept valid trace IDs", () => {
    assert.equal(isValidTraceId("t_1747302595123_a1b2"), true);
  });

  it("should reject invalid formats", () => {
    assert.equal(isValidTraceId("abc"), false);
    assert.equal(isValidTraceId("t_123"), false);
  });
});

describe("maskApiKey", () => {
  it("should mask all but last 4 chars", () => {
    assert.equal(maskApiKey("sk-abcdef1234567890"), "****7890");
  });

  it("should show last 4 for 5-char key", () => {
    assert.equal(maskApiKey("sk-ab"), "****k-ab");
  });

  it("should handle empty key", () => {
    assert.equal(maskApiKey(""), "****");
  });

  it("should handle 4-char key", () => {
    assert.equal(maskApiKey("abcd"), "****");
  });
});

describe("isValidHtmlFilename", () => {
  it("should accept primary HTML filenames", () => {
    assert.equal(isValidHtmlFilename("math-fraction.html"), true);
    assert.equal(isValidHtmlFilename("math-fraction-intro.html"), true);
  });

  it("should accept viz sub-directory HTML filenames", () => {
    assert.equal(isValidHtmlFilename("viz/refraction-demo.html"), true);
    assert.equal(isValidHtmlFilename("viz/reflection.html"), true);
  });

  it("should reject path traversal via ..", () => {
    assert.equal(isValidHtmlFilename("../../etc/passwd"), false);
    assert.equal(isValidHtmlFilename("viz/../config.json"), false);
  });

  it("should reject absolute paths", () => {
    assert.equal(isValidHtmlFilename("/etc/passwd"), false);
    assert.equal(isValidHtmlFilename("C:\\Windows\\system32"), false);
  });

  it("should reject deeply nested paths", () => {
    assert.equal(isValidHtmlFilename("a/b/c.html"), false);
  });

  it("should reject non-HTML extensions", () => {
    assert.equal(isValidHtmlFilename("config.json"), false);
    assert.equal(isValidHtmlFilename("viz/data.txt"), false);
  });

  it("should reject filenames starting with special chars", () => {
    assert.equal(isValidHtmlFilename(".env.html"), false);
    assert.equal(isValidHtmlFilename("-bad.html"), false);
  });
});

describe("wouldCreateCycle", () => {
  const nodes = {
    A: { parent: "root" },
    B: { parent: "A" },
    C: { parent: "B" },
  };

  it("should detect cycle when moving parent under descendant", () => {
    assert.equal(wouldCreateCycle("A", "C", nodes), true);
  });

  it("should allow moving to non-descendant", () => {
    const nodes2 = {
      A: { parent: "root" },
      B: { parent: "root" },
    };
    assert.equal(wouldCreateCycle("A", "B", nodes2), false);
  });

  it("should detect moving to self", () => {
    assert.equal(wouldCreateCycle("A", "A", nodes), true);
  });

  it("should handle deep chain", () => {
    assert.equal(wouldCreateCycle("A", "C", nodes), true); // C -> B -> A, cycle
  });

  it("should allow moving to root (no parent)", () => {
    const nodes3 = {
      A: { parent: "B" },
      B: { parent: undefined },
    };
    assert.equal(wouldCreateCycle("A", "root", nodes3), false);
  });
});
