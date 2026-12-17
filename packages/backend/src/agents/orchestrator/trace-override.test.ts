/**
 * orchestrator-trace-override.test.ts — runOrchestrator traceId 复用（DEV prebuild 查看 Invalid traceId 事故）。
 *
 * prebuild 批次创建时即有 traceId；后台 resume 续跑必须复用它（而非另起），
 * 否则 Debug 页按 batch.traceId 查看永远落空。TDD 先红。
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import fse from "fs-extra";
import { createMockModel } from "../mock-llm.js";
import { runOrchestrator } from "./orchestrator.js";
import { readTraceLog } from "../trace.js";
import { removeDirWithRetry } from "../../_test-utils.js";
import type { LLMConfig } from "../../services/llm/llm.js";

const TEST_DIR = path.join(process.cwd(), `data-test-trace-override-${process.pid}-${Date.now()}`);

const MOCK_LLM_CONFIG: LLMConfig = {
  protocol: "openai", provider: "mock", model: "mock-model",
  api_key: "mock-key", base_url: "http://mock", max_tokens: 4096,
};

const TEST_HTML = `<!DOCTYPE html><html><head><title>T</title></head><body><div id="a"><canvas id="c"></canvas></div></body></html>`;

describe("runOrchestrator traceId override", () => {
  beforeEach(async () => { await removeDirWithRetry(TEST_DIR); });
  afterEach(async () => { await removeDirWithRetry(TEST_DIR); });

  it("传入 traceId 时复用：result.traceId 一致且 trace 文件可读", async () => {
    const nodeDir = path.join(TEST_DIR, "u1", "nodes", "node-a");
    await fse.ensureDir(nodeDir);
    await fse.writeFile(path.join(nodeDir, "node-a.html"), TEST_HTML);
    await fse.writeJson(path.join(nodeDir, "node.json"), {
      id: "node-a", label: "node-a", parent: "root", children: [],
      status: "need_review", node_type: "page", html_files: ["node-a.html"],
    });
    const traceId = `t_${Date.now()}_abc123`;
    const result = await runOrchestrator({
      userId: "u1", dataDir: TEST_DIR, userRequest: "探索节点", parentSessionId: "sess-1",
      llmConfig: MOCK_LLM_CONFIG,
      plannerModelOverride: createMockModel({
        multiRound: [
          { toolCalls: [{ toolName: "write_subtask_spec", args: {
            taskId: "task-1", type: "explore", description: "探索",
            acceptanceCriteria: [], parentId: "root", inputs: { nodeId: "node-a" },
          } }] },
          { toolCalls: [{ toolName: "dispatch_pending", args: {} }] },
          { text: "done" },
        ],
        subsequentResponse: { toolCalls: [{ toolName: "finalize_batch", args: { summary: "ok" } }] },
      }),
      subAgentModelOverride: createMockModel({ text: "report" }),
      concurrency: 1,
      traceId,
    });
    assert.equal(result.traceId, traceId);
    assert.equal(result.status, "completed");
    const records = await readTraceLog(TEST_DIR, "u1", traceId);
    assert.ok(records.some((r) => r.event === "orchestrator_start"), "trace 文件应有编排事件");
  });
});
