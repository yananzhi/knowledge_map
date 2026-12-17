import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fse from "fs-extra";
import path from "node:path";
import {
  LlmRawLogService,
  slugify,
  formatRecord,
  type LlmRawLogRecord,
} from "./llm/llm-raw-log-service.js";
import { removeDirWithRetry } from "../_test-utils.js";

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

function makeRecord(overrides?: Partial<LlmRawLogRecord>): LlmRawLogRecord {
  return {
    traceId: "t_1234567890_abc123",
    sessionId: "s_20260611_120000_000",
    callType: "MAIN_CHAT",
    request: {
      protocol: "anthropic",
      model: "claude-sonnet-4-20250514",
      baseUrl: "https://api.anthropic.com/v1",
      systemPrompt: "You are a helpful assistant.",
      messages: [
        { role: "user", content: "Hello" },
        { role: "assistant", content: "Hi there!" },
        { role: "user", content: "How are you?" },
      ],
      tools: ["create_node", "update_node"],
      maxOutputTokens: 4096,
      maxSteps: 30,
    },
    response: {
      finishReason: "tool-calls",
      text: "I will create a node for you.",
      toolCalls: [
        {
          toolName: "create_node",
          toolCallId: "call_abc123",
          input: { node_id: "math-fraction", label: "分数" },
        },
      ],
      usage: {
        inputTokens: 2345,
        outputTokens: 567,
        reasoningTokens: 123,
        totalTokens: 2912,
      },
      durationMs: 3420,
    },
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// slugify
// ---------------------------------------------------------------------------

describe("slugify", () => {
  it("preserves Chinese characters", () => {
    assert.equal(slugify("交互式正方体展开图折叠动画"), "交互式正方体展开图折叠动画");
  });

  it("replaces special characters with underscore", () => {
    assert.equal(slugify("a/b:c*d?e"), "a_b_c_d_e");
  });

  it("replaces whitespace with underscore", () => {
    assert.equal(slugify("hello world test"), "hello_world_test");
  });

  it("collapses multiple underscores", () => {
    assert.equal(slugify("a  b///c"), "a_b_c");
  });

  it("trims leading/trailing underscores", () => {
    assert.equal(slugify(" hello "), "hello");
  });

  it("truncates to 50 characters", () => {
    const long = "a".repeat(100);
    assert.equal(slugify(long).length, 50);
  });

  it("returns empty string for whitespace-only input", () => {
    assert.equal(slugify("   "), "");
  });
});

// ---------------------------------------------------------------------------
// formatRecord
// ---------------------------------------------------------------------------

describe("formatRecord", () => {
  it("produces human-readable output with thick separator header", () => {
    const record = makeRecord();
    const output = formatRecord(record);

    assert.ok(output.includes("═".repeat(79)));
    assert.ok(output.includes("MAIN_CHAT"));
    assert.ok(output.includes("t_1234567890_abc123"));
  });

  it("includes request metadata", () => {
    const record = makeRecord();
    const output = formatRecord(record);

    assert.ok(output.includes("Protocol: anthropic"));
    assert.ok(output.includes("Model: claude-sonnet-4-20250514"));
    assert.ok(output.includes("Max Tokens: 4096"));
    assert.ok(output.includes("Max Steps: 30"));
    assert.ok(output.includes("Tools: create_node, update_node"));
  });

  it("includes system prompt with char count", () => {
    const record = makeRecord();
    const output = formatRecord(record);

    assert.ok(output.includes("▶ SYSTEM PROMPT"));
    assert.ok(output.includes("You are a helpful assistant."));
  });

  it("includes messages with role labels", () => {
    const record = makeRecord();
    const output = formatRecord(record);

    assert.ok(output.includes("[USER] Hello"));
    assert.ok(output.includes("[ASSISTANT] Hi there!"));
    assert.ok(output.includes("▶ MESSAGES (3 messages)"));
  });

  it("includes response with finish reason and duration", () => {
    const record = makeRecord();
    const output = formatRecord(record);

    assert.ok(output.includes("finish_reason: tool-calls"));
    assert.ok(output.includes("duration: 3420ms"));
  });

  it("includes tool calls with YAML-style formatting", () => {
    const record = makeRecord();
    const output = formatRecord(record);

    assert.ok(output.includes("1. create_node (call_abc123)"));
    assert.ok(output.includes('"node_id": "math-fraction"'));
  });

  it("includes usage stats", () => {
    const record = makeRecord();
    const output = formatRecord(record);

    assert.ok(output.includes("Input: 2345 tokens"));
    assert.ok(output.includes("reasoning: 123"));
    assert.ok(output.includes("Total: 2912 tokens"));
  });

  it("keeps long content intact (raw logs must be complete)", () => {
    const longText = "x".repeat(1000);
    const record = makeRecord({
      request: {
        ...makeRecord().request,
        systemPrompt: longText,
      },
    });
    const output = formatRecord(record);

    assert.ok(!output.includes("truncated"));
    assert.ok(output.includes(longText));
  });

  it("handles empty tool calls", () => {
    const record = makeRecord({
      response: {
        ...makeRecord().response,
        toolCalls: [],
      },
    });
    const output = formatRecord(record);

    assert.ok(!output.includes("[TOOL CALLS]"));
  });

  it("handles missing usage", () => {
    const record = makeRecord({
      response: {
        ...makeRecord().response,
        usage: undefined,
      },
    });
    const output = formatRecord(record);

    assert.ok(!output.includes("[USAGE]"));
  });

  it("handles missing system prompt", () => {
    const record = makeRecord({
      request: {
        ...makeRecord().request,
        systemPrompt: undefined,
      },
    });
    const output = formatRecord(record);

    assert.ok(!output.includes("▶ SYSTEM PROMPT"));
  });

  it("includes TITLE_GENERATION call type", () => {
    const record = makeRecord({ callType: "TITLE_GENERATION" });
    const output = formatRecord(record);

    assert.ok(output.includes("TITLE_GENERATION"));
  });
});

// ---------------------------------------------------------------------------
// LlmRawLogService file operations
// ---------------------------------------------------------------------------

describe("LlmRawLogService", () => {
  const tmpDir = path.join(import.meta.dirname, "../../tmp-test-llm-raw-log");
  let service: LlmRawLogService;

  beforeEach(async () => {
    await fse.ensureDir(tmpDir);
    service = new LlmRawLogService(tmpDir);
  });

  afterEach(async () => {
    await removeDirWithRetry(tmpDir);
  });

  describe("makeFileName", () => {
    it("uses sessionId only when no title", () => {
      assert.equal(service.makeFileName("s_123", null), "s_123.log");
      assert.equal(service.makeFileName("s_123", undefined), "s_123.log");
      assert.equal(service.makeFileName("s_123", ""), "s_123.log");
    });

    it("appends slugified title", () => {
      assert.equal(service.makeFileName("s_123", "Hello World"), "s_123-Hello_World.log");
    });

    it("preserves Chinese in title", () => {
      assert.equal(service.makeFileName("s_123", "一元二次方程"), "s_123-一元二次方程.log");
    });
  });

  describe("appendLog", () => {
    it("creates log file and appends content", async () => {
      const record = makeRecord();
      await service.appendLog("user1", "s_123", null, record);

      const logDir = path.join(tmpDir, "user1", "llm-raw-logs");
      const files = await fse.readdir(logDir);
      assert.ok(files.includes("s_123.log"));

      const content = await fse.readFile(path.join(logDir, "s_123.log"), "utf-8");
      assert.ok(content.includes("MAIN_CHAT"));
      assert.ok(content.includes("Hello"));
    });

    it("appends multiple records to the same file", async () => {
      const record1 = makeRecord({ callType: "MAIN_CHAT" });
      const record2 = makeRecord({ callType: "GUIDANCE_GENERATION" });

      await service.appendLog("user1", "s_123", null, record1);
      await service.appendLog("user1", "s_123", null, record2);

      const content = await fse.readFile(
        path.join(tmpDir, "user1", "llm-raw-logs", "s_123.log"),
        "utf-8",
      );
      assert.ok(content.includes("MAIN_CHAT"));
      assert.ok(content.includes("GUIDANCE_GENERATION"));
    });

    it("uses title in filename when provided", async () => {
      const record = makeRecord();
      await service.appendLog("user1", "s_123", "Test Title", record);

      const logDir = path.join(tmpDir, "user1", "llm-raw-logs");
      const files = await fse.readdir(logDir);
      assert.ok(files.includes("s_123-Test_Title.log"));
    });
  });

  describe("renameLogFile", () => {
    it("renames file when title changes", async () => {
      const record = makeRecord();
      await service.appendLog("user1", "s_123", "Old Title", record);

      await service.renameLogFile("user1", "s_123", "Old Title", "New Title");

      const logDir = path.join(tmpDir, "user1", "llm-raw-logs");
      const files = await fse.readdir(logDir);
      assert.ok(!files.includes("s_123-Old_Title.log"));
      assert.ok(files.includes("s_123-New_Title.log"));
    });

    it("does nothing if old file does not exist", async () => {
      // Should not throw
      await service.renameLogFile("user1", "s_123", "Old Title", "New Title");
    });

    it("does nothing if filename is the same", async () => {
      const record = makeRecord();
      await service.appendLog("user1", "s_123", "Same Title", record);

      await service.renameLogFile("user1", "s_123", "Same Title", "Same Title");

      const logDir = path.join(tmpDir, "user1", "llm-raw-logs");
      const files = await fse.readdir(logDir);
      assert.equal(files.length, 1);
    });
  });

  describe("deleteLogFile", () => {
    it("deletes the log file", async () => {
      const record = makeRecord();
      await service.appendLog("user1", "s_123", "Test Title", record);

      await service.deleteLogFile("user1", "s_123", "Test Title");

      const logDir = path.join(tmpDir, "user1", "llm-raw-logs");
      const files = await fse.readdir(logDir);
      assert.equal(files.length, 0);
    });

    it("does not throw if file does not exist", async () => {
      await service.deleteLogFile("user1", "s_123", "Nonexistent");
    });
  });
});
