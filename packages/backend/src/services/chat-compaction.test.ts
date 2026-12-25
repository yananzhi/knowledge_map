import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { ChatMessage } from "@knowledge-world/shared";
import {
  buildCompactionPrompt,
  createCompactionCheckpoint,
  formatCompactionContext,
  fingerprintMessagePrefix,
  isCompactionValid,
  prepareCompaction,
  projectCompactedHistory,
  validateCompactionSummary,
} from "./chat-compaction.js";

function history(turns: number): ChatMessage[] {
  return Array.from({ length: turns }, (_, index) => {
    const ts = new Date(Date.UTC(2026, 0, index + 1)).toISOString();
    return [
      { id: `u${index}`, role: "user" as const, content: `request ${index}: ${"user requirements and constraints. ".repeat(8)}`, ts, status: "complete" as const, images: [], tool_results: [] },
      { id: `a${index}`, role: "assistant" as const, content: `response ${index}: ${"confirmed work and pending tasks. ".repeat(8)}`, ts, status: "complete" as const, images: [], tool_results: [] },
    ];
  }).flat();
}

describe("chat compaction", () => {
  it("covers only an old complete prefix and keeps the last two user turns", () => {
    const messages = history(4);
    const plan = prepareCompaction(messages);
    assert.deepEqual(plan?.sourceMessages.map(({ id }) => id), ["u0", "a0", "u1", "a1"]);
    assert.deepEqual(plan?.retainedMessages.map(({ id }) => id), ["u2", "a2", "u3", "a3"]);
  });

  it("chains a previous checkpoint from its boundary and invalidates an edited covered message", () => {
    const messages = history(5);
    const firstPlan = prepareCompaction(messages)!;
    const previous = createCompactionCheckpoint(firstPlan, "summary one", "test-model");
    assert.equal(isCompactionValid(messages, previous), true);
    const extended = [...messages, ...history(6).slice(-2)];
    const secondPlan = prepareCompaction(extended, previous)!;
    assert.equal(secondPlan.previousSummary, "summary one");
    assert.equal(secondPlan.sourceMessages[0]?.id, "u3");
    const edited = messages.map((message) => message.id === "u0" ? { ...message, content: "changed" } : message);
    assert.equal(isCompactionValid(edited, previous), false);
  });

  it("falls back to full history if a checkpoint is stale and preserves raw messages", () => {
    const messages = history(3);
    const plan = prepareCompaction(messages)!;
    const checkpoint = createCompactionCheckpoint(plan, "summary", "test-model");
    const projection = projectCompactedHistory(messages, checkpoint);
    assert.equal(projection.checkpointUsed, true);
    assert.deepEqual(projection.messages.map(({ id }) => id), ["u1", "a1", "u2", "a2"]);
    assert.equal(projectCompactedHistory(messages.map((message) => ({ ...message, content: `${message.content}!` })), checkpoint).checkpointUsed, false);
    assert.equal(messages.length, 6);
    assert.equal(fingerprintMessagePrefix(messages.slice(0, 2)), checkpoint.prefix_fingerprint);
  });

  it("rejects a prefix containing images or nonterminal messages", () => {
    const withImage = history(3);
    withImage[0] = { ...withImage[0]!, images: [{ id: "image", name: "image.png", mediaType: "image/png", bytes: 20 }] };
    assert.equal(prepareCompaction(withImage), null);
    const interrupted = history(3);
    interrupted[1] = { ...interrupted[1]!, status: "interrupted" };
    assert.equal(prepareCompaction(interrupted), null);
  });

  it("allows images and unfinished assistant content in retained messages without covering them", () => {
    const messages = history(5);
    messages[8] = { ...messages[8]!, images: [{ id: "image", mediaType: "image/png", bytes: 20 }] };
    messages[9] = { ...messages[9]!, status: "streaming" };
    const plan = prepareCompaction(messages, undefined, "u4");
    assert.deepEqual(plan?.sourceMessageIds, ["u0", "a0", "u1", "a1"]);
    assert.deepEqual(plan?.retainedMessages, messages.slice(4));
  });

  it("does not treat a model-switch notice as a user turn or an unfinished answer", () => {
    const messages = history(3);
    const notice: ChatMessage = { ...messages[0]!, id: "switch", kind: "model-switch", content: "model changed" };
    messages.splice(2, 0, notice);
    const plan = prepareCompaction(messages);
    assert.deepEqual(plan?.sourceMessageIds, ["u0", "a0", "switch"]);
    assert.deepEqual(plan?.retainedMessages.map(({ id }) => id), ["u1", "a1", "u2", "a2"]);
    assert.equal(prepareCompaction(messages, undefined, "switch"), null);
  });

  it("protects the current turn and two completed turns even after a reply starts", () => {
    const messages = history(5);
    messages[9] = { ...messages[9]!, status: "streaming" };
    const plan = prepareCompaction(messages, undefined, "u4");
    assert.deepEqual(plan?.sourceMessageIds, ["u0", "a0", "u1", "a1"]);
    assert.deepEqual(plan?.retainedMessages.map(({ id }) => id), ["u2", "a2", "u3", "a3", "u4", "a4"]);
    assert.equal(prepareCompaction(messages, undefined, "missing"), null);
    assert.equal(prepareCompaction(messages, undefined, "a4"), null);
  });

  it("does not count interrupted or empty tool-card replies as completed turns", () => {
    for (const status of ["streaming", "interrupted", "error"] as const) {
      const messages = history(4);
      messages[7] = { ...messages[7]!, status };
      assert.deepEqual(prepareCompaction(messages)?.sourceMessageIds, ["u0", "a0"]);
    }
    const messages = history(4);
    messages[7] = { ...messages[7]!, content: "", tool_results: [{ call_id: "card", tool_name: "get_node", display: "read", status: "success" }] };
    assert.deepEqual(prepareCompaction(messages)?.sourceMessageIds, ["u0", "a0"]);
  });

  it("keeps an unanswered input and rejects any non-complete source message", () => {
    const messages = history(4).slice(0, -1);
    assert.deepEqual(prepareCompaction(messages)?.sourceMessageIds, ["u0", "a0"]);
    for (const status of ["streaming", "interrupted", "error"] as const) {
      const changed = history(4);
      changed[0] = { ...changed[0]!, status };
      assert.equal(prepareCompaction(changed), null);
    }
  });

  it("keeps selected material, per-card requests and UI pointers as historical background", () => {
    const messages = history(3);
    messages[0] = { ...messages[0]!,
      selection_context: { text: "ORCHID-5831", truncated: false, source: { type: "page", nodeId: "orchid-node" }, location: { headingPath: ["old heading"] }, instruction: "keep exact identifier" },
      selection_contexts: [{ text: "another selected fact", truncated: false, source: { type: "page", nodeId: "other-node" }, location: { headingPath: [] } }],
      current_context: { page: { nodeId: "current-node", htmlFile: "page.html", title: "Historical page" } },
    };
    const prompt = buildCompactionPrompt(prepareCompaction(messages)!);
    for (const token of ["ORCHID-5831", "orchid-node", "keep exact identifier", "another selected fact", "current-node", "page.html", "历史背景"]) assert.ok(prompt.includes(token), token);
    assert.ok(prompt.includes("不是当前有效证据"));
  });

  it("omits display-only tool cards and does not fingerprint their changing decoration", () => {
    const messages = history(3);
    const fingerprint = fingerprintMessagePrefix(messages);
    messages[1] = { ...messages[1]!, tool_results: [{ call_id: "card", tool_name: "read_html_range", display: "display-only secret", detail: "large display detail", status: "success" }] };
    assert.equal(fingerprintMessagePrefix(messages), fingerprint);
    assert.ok(!buildCompactionPrompt(prepareCompaction(messages)!).includes("display-only secret"));
  });

  it("invalidates checkpoints after boundary deletion or referenced context edits", () => {
    const messages = history(3);
    const checkpoint = createCompactionCheckpoint(prepareCompaction(messages)!, "summary", "test");
    assert.equal(isCompactionValid(messages.filter(({ id }) => id !== "a0"), checkpoint), false);
    const changed = messages.map((message) => message.id === "u0" ? { ...message, current_context: { page: { nodeId: "new-node", htmlFile: "page.html", title: "new" } } } : message);
    assert.equal(isCompactionValid(changed, checkpoint), false);
    assert.equal(projectCompactedHistory(changed, checkpoint).checkpointUsed, false);
    assert.equal(prepareCompaction(messages, checkpoint), null);
  });

  it("rejects empty, oversized and non-reducing wrapped summaries", () => {
    const plan = prepareCompaction(history(3))!;
    assert.throws(() => validateCompactionSummary("   ", plan), /没有返回文本/);
    assert.throws(() => validateCompactionSummary("x".repeat(12_001), plan), /超过长度/);
    assert.throws(() => validateCompactionSummary("x".repeat(2_000), plan), /没有缩短/);
    assert.equal(validateCompactionSummary("  short summary  ", plan), "short summary");
  });

  it("measures UTF-8 bytes of the sent wrapper instead of string length", () => {
    const messages = history(3);
    messages[0] = { ...messages[0]!, content: "a".repeat(100) };
    messages[1] = { ...messages[1]!, content: "a".repeat(100) };
    const plan = prepareCompaction(messages)!;
    assert.ok(formatCompactionContext("中".repeat(70)).length < 200);
    assert.throws(() => validateCompactionSummary("中".repeat(70), plan), /没有缩短/);
    messages[0] = { ...messages[0]!, content: "中".repeat(100) };
    messages[1] = { ...messages[1]!, content: "中".repeat(100) };
    assert.equal(validateCompactionSummary("a".repeat(180), prepareCompaction(messages)!), "a".repeat(180));
  });

  it("requires the complete wrapped summary to be strictly smaller", () => {
    const messages = history(3);
    const bytes = Buffer.byteLength(formatCompactionContext("summary"), "utf8");
    messages[0] = { ...messages[0]!, content: "x".repeat(bytes - 1) };
    messages[1] = { ...messages[1]!, content: "y" };
    assert.throws(() => validateCompactionSummary("summary", prepareCompaction(messages)!), /没有缩短/);
    messages[1] = { ...messages[1]!, content: "yy" };
    assert.equal(validateCompactionSummary("summary", prepareCompaction(messages)!), "summary");
  });

  it("counts the previous summary wrapper and selection material in replaced input", () => {
    const messages = history(4);
    const checkpoint = createCompactionCheckpoint(prepareCompaction(messages)!, "previous facts ".repeat(10), "test");
    const extended = [...messages, ...history(5).slice(-2)];
    const plan = prepareCompaction(extended, checkpoint)!;
    assert.equal(plan.previousSummary, checkpoint.summary);
    assert.deepEqual(plan.sourceMessageIds, ["u2", "a2"]);
    const next = createCompactionCheckpoint(plan, "next summary", "test");
    assert.equal(isCompactionValid(extended, next), true);
    assert.equal(next.covered_through_message_id, "a2");
  });
});
