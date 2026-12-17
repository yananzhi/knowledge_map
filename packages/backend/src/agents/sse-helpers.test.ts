import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  assertEventSequence,
  filterEvents,
  findEvent,
  getFullText,
  getToolCallResults,
} from "./sse-helpers.js";
import type { SSEEvent } from "./agent-flow.js";

function makeEvent(type: SSEEvent["type"], extra: Record<string, unknown> = {}): SSEEvent {
  return { type, ...extra };
}

describe("sse-helpers", () => {
  const events: SSEEvent[] = [
    makeEvent("text", { content: "你好" }),
    makeEvent("text", { content: "！" }),
    makeEvent("tool_call_start", { tool_name: "create_node", call_id: "c1" }),
    makeEvent("tool_call_end", {
      call_id: "c1",
      result: { tool_name: "create_node", result: "success", display: "创建节点", args: {} },
    }),
    makeEvent("done", { trace_id: "t1" }),
  ];

  describe("assertEventSequence", () => {
    it("passes for matching sequences", () => {
      assertEventSequence(events, ["text", "text", "tool_call_start", "tool_call_end", "done"]);
    });

    it("throws on type mismatch (filtered)", () => {
      // After filtering to only expected types, order must still match
      // events: [text, text, tool_call_start, tool_call_end, done]
      // expected: [text, tool_call_end, done]
      // filtered: [text, text, tool_call_end, done] — mismatch at index 1
      assert.throws(
        () => assertEventSequence(events, ["text", "tool_call_end", "done"]),
        /Event mismatch at index 1|Event sequence mismatch/
      );
    });

    it("ignores event types not in expected list", () => {
      // step_timing is not in expected, so it's filtered out
      const eventsWithTiming: SSEEvent[] = [
        makeEvent("text", { content: "hi" }),
        makeEvent("step_timing", { step_number: 0, duration_ms: 100 }),
        makeEvent("done", { trace_id: "t1" }),
      ];
      assertEventSequence(eventsWithTiming, ["text", "done"]);
    });
  });

  describe("filterEvents", () => {
    it("returns only events of given type", () => {
      const textEvents = filterEvents(events, "text");
      assert.equal(textEvents.length, 2);
    });
  });

  describe("findEvent", () => {
    it("finds first event of type", () => {
      const done = findEvent(events, "done");
      assert.ok(done);
      assert.equal((done as any).trace_id, "t1");
    });

    it("returns undefined for missing type", () => {
      assert.equal(findEvent(events, "error"), undefined);
    });
  });

  describe("getFullText", () => {
    it("concatenates all text events", () => {
      assert.equal(getFullText(events), "你好！");
    });
  });

  describe("getToolCallResults", () => {
    it("extracts tool call results", () => {
      const results = getToolCallResults(events);
      assert.equal(results.length, 1);
      assert.equal(results[0].tool_name, "create_node");
      assert.equal(results[0].result, "success");
    });
  });
});
