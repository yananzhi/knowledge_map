import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { redactApiKey, redactPath, isDebugLLM } from "./logger.js";

describe("redactApiKey", () => {
  it("masks empty string", () => {
    assert.equal(redactApiKey(""), "***");
  });

  it("masks short key (<=8 chars) entirely", () => {
    assert.equal(redactApiKey("sk-1234"), "***");
  });

  it("masks 8-char key entirely", () => {
    assert.equal(redactApiKey("12345678"), "***");
  });

  it("shows first 4 and last 4 chars for long key", () => {
    assert.equal(redactApiKey("sk-abcdefghijklmnop"), "sk-a***mnop");
  });

  it("handles typical OpenAI-style key", () => {
    const key = "sk-proj-1234567890abcdef1234567890abcdef";
    const redacted = redactApiKey(key);
    assert.equal(redacted, "sk-p***cdef");
    assert.equal(redacted.length, 11); // 4 + 3 + 4
  });

  it("handles 9-char key (just over threshold)", () => {
    assert.equal(redactApiKey("123456789"), "1234***6789");
  });
});

describe("redactPath", () => {
  it("replaces dataDir prefix with <data>", () => {
    const result = redactPath(
      "/home/user/.local/share/knowledge-map/default/nodes/math.json",
      "/home/user/.local/share/knowledge-map",
    );
    assert.equal(result, "<data>/default/nodes/math.json");
  });

  it("handles Windows-style paths", () => {
    const result = redactPath(
      "C:\\Users\\john\\AppData\\Roaming\\knowledge-map\\default\\nodes\\math.json",
      "C:\\Users\\john\\AppData\\Roaming\\knowledge-map",
    );
    assert.equal(result, "<data>/default/nodes/math.json");
  });

  it("handles trailing slash in dataDir", () => {
    const result = redactPath(
      "/home/user/data/default/nodes/math.json",
      "/home/user/data/",
    );
    assert.equal(result, "<data>/default/nodes/math.json");
  });

  it("returns path unchanged if it does not start with dataDir", () => {
    const result = redactPath("/etc/passwd", "/home/user/data");
    assert.equal(result, "/etc/passwd");
  });

  it("returns <data> when path equals dataDir exactly", () => {
    const result = redactPath("/home/user/data", "/home/user/data");
    assert.equal(result, "<data>");
  });

  it("handles empty path", () => {
    const result = redactPath("", "/home/user/data");
    assert.equal(result, "");
  });

  it("handles empty dataDir", () => {
    const result = redactPath("/home/user/data/nodes", "");
    assert.equal(result, "/home/user/data/nodes");
  });
});

describe("isDebugLLM", () => {
  it("returns false when DEBUG_LLM is not set", () => {
    const original = process.env.DEBUG_LLM;
    delete process.env.DEBUG_LLM;
    assert.equal(isDebugLLM(), false);
    if (original !== undefined) process.env.DEBUG_LLM = original;
  });

  it("returns true when DEBUG_LLM=true", () => {
    const original = process.env.DEBUG_LLM;
    process.env.DEBUG_LLM = "true";
    assert.equal(isDebugLLM(), true);
    if (original !== undefined) process.env.DEBUG_LLM = original;
    else delete process.env.DEBUG_LLM;
  });

  it("returns false when DEBUG_LLM is set to other values", () => {
    const original = process.env.DEBUG_LLM;
    process.env.DEBUG_LLM = "1";
    assert.equal(isDebugLLM(), false);
    if (original !== undefined) process.env.DEBUG_LLM = original;
    else delete process.env.DEBUG_LLM;
  });
});
