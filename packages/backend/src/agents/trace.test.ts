import { describe, it, beforeEach, afterEach } from "node:test";
import { removeDirWithRetry } from "../_test-utils.js";
import assert from "node:assert/strict";
import path from "node:path";
import {
  generateTraceId,
  generateSpanId,
  rootSpan,
  childSpan,
  agentLog,
  appendTraceLog,
  readTraceLog,
} from "./trace.js";
import { runSpan, currentSpan } from "./trace-span-als.js";

const TEST_DIR = path.join(process.cwd(), "data-test-trace");

describe("Trace", () => {
  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  afterEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  describe("generateTraceId", () => {
    it("format matches t_{timestamp}_{random}", () => {
      const id = generateTraceId();
      assert.match(id, /^t_\d+_[a-z0-9]+$/);
    });

    it("two calls produce different ids", () => {
      const id1 = generateTraceId();
      const id2 = generateTraceId();
      assert.notEqual(id1, id2);
    });
  });

  describe("appendTraceLog + readTraceLog", () => {
    it("write and read back trace records", async () => {
      const traceId = generateTraceId();
      await appendTraceLog(TEST_DIR, "user1", traceId, { event: "request", user_message: "hello" });
      await appendTraceLog(TEST_DIR, "user1", traceId, { event: "done" });

      const records = await readTraceLog(TEST_DIR, "user1", traceId);
      assert.equal(records.length, 2);
      assert.equal(records[0].event, "request");
      assert.equal(records[1].event, "done");
    });

    it("each line is valid JSON", async () => {
      const traceId = generateTraceId();
      await appendTraceLog(TEST_DIR, "user1", traceId, { event: "test", key: "value" });

      const records = await readTraceLog(TEST_DIR, "user1", traceId);
      assert.equal(records.length, 1);
      assert.equal(records[0].key, "value");
      assert.ok(records[0].ts);
    });

    it("returns empty array for non-existent trace", async () => {
      const records = await readTraceLog(TEST_DIR, "user1", "non-existent");
      assert.deepEqual(records, []);
    });

    it("records include ts field", async () => {
      const traceId = generateTraceId();
      await appendTraceLog(TEST_DIR, "user1", traceId, { event: "request" });

      const records = await readTraceLog(TEST_DIR, "user1", traceId);
      assert.ok(records[0].ts);
      assert.match(records[0].ts as string, /^\d{4}-\d{2}-\d{2}T/);
    });
  });

  describe("agentLog", () => {
    it("outputs JSON with ts, trace_id, event", () => {
      const output: string[] = [];
      const origLog = console.log;
      console.log = (...args: unknown[]) => {
        output.push(args.map(String).join(" "));
      };

      try {
        agentLog("t_123_abc", "tool_call_start", { tool_name: "update_map" });
        assert.equal(output.length, 1);
        const parsed = JSON.parse(output[0]);
        assert.equal(parsed.trace_id, "t_123_abc");
        assert.equal(parsed.event, "tool_call_start");
        assert.equal(parsed.tool_name, "update_map");
        assert.ok(parsed.ts);
      } finally {
        console.log = origLog;
      }
    });
  });

  describe("span id & span context", () => {
    it("generateSpanId format matches s_{timestamp}_{random}", () => {
      const id = generateSpanId();
      assert.match(id, /^s_\d+_[a-z0-9]+$/);
    });

    it("two span ids are different", () => {
      const id1 = generateSpanId();
      const id2 = generateSpanId();
      assert.notEqual(id1, id2);
    });

    it("rootSpan has depth 0 and no parentSpanId", () => {
      const span = rootSpan("t_1_abc");
      assert.equal(span.depth, 0);
      assert.equal(span.parentSpanId, undefined);
      assert.equal(span.traceId, "t_1_abc");
      assert.match(span.spanId, /^s_/);
    });

    it("childSpan has depth = parent.depth + 1 and parentSpanId set", () => {
      const parent = rootSpan("t_1_abc", "task-root");
      const child = childSpan(parent, "task-child");
      assert.equal(child.depth, 1);
      assert.equal(child.parentSpanId, parent.spanId);
      assert.equal(child.traceId, parent.traceId);
      assert.equal(child.taskId, "task-child");

      const grandchild = childSpan(child);
      assert.equal(grandchild.depth, 2);
      assert.equal(grandchild.parentSpanId, child.spanId);
      assert.equal(grandchild.taskId, undefined);
    });
  });

  describe("nested span trace via ALS", () => {
    it("appendTraceLog inside runSpan carries span fields", async () => {
      const traceId = generateTraceId();
      const span = rootSpan(traceId, "task-1");
      await runSpan(span, async () => {
        await appendTraceLog(TEST_DIR, "user1", traceId, { event: "request" });
      });

      const records = await readTraceLog(TEST_DIR, "user1", traceId);
      assert.equal(records.length, 1);
      assert.equal(records[0].event, "request");
      assert.equal(records[0].span_id, span.spanId);
      assert.equal(records[0].depth, 0);
      assert.equal(records[0].parent_span_id, undefined);
      assert.equal(records[0].task_id, "task-1");
    });

    it("nested child span records parent_span_id and depth", async () => {
      const traceId = generateTraceId();
      const root = rootSpan(traceId);
      const child = childSpan(root, "child-task");
      await runSpan(root, async () => {
        await appendTraceLog(TEST_DIR, "user1", traceId, { event: "root_event" });
        await runSpan(child, async () => {
          await appendTraceLog(TEST_DIR, "user1", traceId, { event: "child_event" });
        });
      });

      const records = await readTraceLog(TEST_DIR, "user1", traceId);
      assert.equal(records.length, 2);
      const rootRec = records[0];
      const childRec = records[1];
      assert.equal(rootRec.event, "root_event");
      assert.equal(rootRec.depth, 0);
      assert.equal(rootRec.parent_span_id, undefined);
      assert.equal(childRec.event, "child_event");
      assert.equal(childRec.depth, 1);
      assert.equal(childRec.parent_span_id, root.spanId);
      assert.equal(childRec.span_id, child.spanId);
      assert.equal(childRec.task_id, "child-task");
    });

    it("appendTraceLog outside runSpan has no span fields (backward compat)", async () => {
      const traceId = generateTraceId();
      // 不在 runSpan 内调用——对齐现有 17 个调用点的行为
      await appendTraceLog(TEST_DIR, "user1", traceId, { event: "request" });

      const records = await readTraceLog(TEST_DIR, "user1", traceId);
      assert.equal(records.length, 1);
      assert.equal(records[0].span_id, undefined);
      assert.equal(records[0].depth, undefined);
      assert.equal(records[0].parent_span_id, undefined);
      assert.equal(records[0].task_id, undefined);
    });

    it("ALS propagates across await inside runSpan", async () => {
      const traceId = generateTraceId();
      const span = rootSpan(traceId);
      await runSpan(span, async () => {
        // 跨 await 取 store
        assert.equal(currentSpan()?.spanId, span.spanId);
        await Promise.resolve();
        assert.equal(currentSpan()?.spanId, span.spanId);
        await appendTraceLog(TEST_DIR, "user1", traceId, { event: "after_await" });
      });

      const records = await readTraceLog(TEST_DIR, "user1", traceId);
      assert.equal(records[0].span_id, span.spanId);
    });

    it("currentSpan returns undefined outside runSpan", () => {
      assert.equal(currentSpan(), undefined);
    });
  });
});
