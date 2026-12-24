import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { ChatMessage } from "@knowledge-world/shared";
import {
  createCompactionCheckpoint,
  fingerprintMessagePrefix,
  isCompactionValid,
  prepareCompaction,
  projectCompactedHistory,
} from "./chat-compaction.js";

function history(turns: number): ChatMessage[] {
  return Array.from({ length: turns }, (_, index) => {
    const ts = new Date(Date.UTC(2026, 0, index + 1)).toISOString();
    return [
      { id: `u${index}`, role: "user" as const, content: `request ${index}`, ts, status: "complete" as const, images: [], tool_results: [] },
      { id: `a${index}`, role: "assistant" as const, content: `response ${index}`, ts, status: "complete" as const, images: [], tool_results: [] },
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
    withImage[0] = { ...withImage[0]!, images: [{ id: "image", name: "image.png", mime_type: "image/png" }] };
    assert.equal(prepareCompaction(withImage), null);
    const interrupted = history(3);
    interrupted[1] = { ...interrupted[1]!, status: "interrupted" };
    assert.equal(prepareCompaction(interrupted), null);
  });
});
