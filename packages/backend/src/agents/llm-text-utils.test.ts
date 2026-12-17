import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { stripMarkdownCodeFence, extractJSONObject } from "./llm-text-utils.js";

describe("stripMarkdownCodeFence", () => {
  it("strips ```json\\n...\\n``` wrapper", () => {
    const input = "```json\n{\"key\": \"value\"}\n```";
    assert.equal(stripMarkdownCodeFence(input), '{"key": "value"}');
  });

  it("strips ```\\n...\\n``` wrapper (no language tag)", () => {
    const input = "```\n{\"key\": \"value\"}\n```";
    const result = stripMarkdownCodeFence(input);
    assert.equal(result, '{"key": "value"}');
  });

  it("strips partial fence: starts with ```json\\n, ends with ```", () => {
    const input = "```json\n{\"key\": \"value\"}\n```";
    const result = stripMarkdownCodeFence(input);
    assert.equal(result, '{"key": "value"}');
  });

  it("handles open fence: starts with ```json\\n but no closing ``` (truncated)", () => {
    const input = "```json\n{\"key\": \"value\"}";
    const result = stripMarkdownCodeFence(input);
    assert.equal(result, '{"key": "value"}');
  });

  it("returns trimmed text when no code fence present", () => {
    const input = "  {\"key\": \"value\"}  ";
    const result = stripMarkdownCodeFence(input);
    assert.equal(result, '{"key": "value"}');
  });

  it("handles empty string", () => {
    assert.equal(stripMarkdownCodeFence(""), "");
  });
});

describe("extractJSONObject", () => {
  it("parses clean JSON without code fence", () => {
    const result = extractJSONObject('{"score": 80, "summary": "good"}');
    assert.deepEqual(result, { score: 80, summary: "good" });
  });

  it("strips ```json code fence and parses", () => {
    const input = "```json\n{\"score\": 80}\n```";
    const result = extractJSONObject(input);
    assert.deepEqual(result, { score: 80 });
  });

  it("strips ``` code fence (no language tag) and parses", () => {
    const input = "```\n{\"score\": 80}\n```";
    const result = extractJSONObject(input);
    assert.deepEqual(result, { score: 80 });
  });

  it("extracts JSON from text with surrounding prose", () => {
    const input = "Here is the evaluation:\n{\"score\": 80}\nDone.";
    const result = extractJSONObject(input);
    assert.deepEqual(result, { score: 80 });
  });

  it("extracts JSON from code-fenced text with surrounding prose", () => {
    const input = "Here is the evaluation:\n```json\n{\"score\": 80}\n```\nLet me know if you need more.";
    const result = extractJSONObject(input);
    assert.deepEqual(result, { score: 80 });
  });

  it("handles nested JSON objects", () => {
    const input = '{"outer": {"inner": 42}}';
    const result = extractJSONObject(input);
    assert.deepEqual(result, { outer: { inner: 42 } });
  });

  it("handles JSON with strings containing braces", () => {
    const input = '{"text": "use {curly} braces", "score": 50}';
    const result = extractJSONObject(input);
    assert.deepEqual(result, { text: "use {curly} braces", score: 50 });
  });

  it("handles JSON with escaped quotes in strings", () => {
    const input = '{"text": "he said \\"hello\\"", "score": 50}';
    const result = extractJSONObject(input);
    assert.deepEqual(result, { text: 'he said "hello"', score: 50 });
  });

  it("returns null when no JSON object found", () => {
    assert.equal(extractJSONObject("no json here"), null);
  });

  it("returns null for empty string", () => {
    assert.equal(extractJSONObject(""), null);
  });

  it("returns null for array (not object)", () => {
    assert.equal(extractJSONObject("[1,2,3]"), null);
  });

  it("handles truncated JSON in code fence — extract what we can", () => {
    // BUG scenario: reasoning model exhausts tokens, JSON is truncated with no closing }
    // Brace counting won't find a balanced pair, but greedy regex might match a partial
    // This should return null since there's no valid JSON
    const input = "```json\n{\"score\": 80, \"summary\": \"go";
    const result = extractJSONObject(input);
    assert.equal(result, null, "truncated JSON without closing brace should return null");
  });

  it("handles truncated JSON with partial closing — extract valid prefix", () => {
    // Another truncation scenario: JSON starts valid but gets cut off mid-field
    const input = "{\"score\": 80, \"summary\": \"goo";
    const result = extractJSONObject(input);
    assert.equal(result, null, "truncated JSON should return null");
  });

  it("handles open code fence with valid JSON", () => {
    const input = "```json\n{\"score\": 80}";
    const result = extractJSONObject(input);
    assert.deepEqual(result, { score: 80 });
  });
});
