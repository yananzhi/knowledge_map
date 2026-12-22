/**
 * generic-spec.test.ts — P2: Skill 驱动的通用子 Agent。
 *
 * constraints 契约：
 * - skill: 必填，当前仅 "review-v2"（未知 skill fail-loud）。
 * - tools: allowlist 子集，缺席 = 全量 [search_bounded, read_bounded, read_visual_report, edit_html]。
 * - maxSteps: 缺席 = 6。
 * - focus/trigger: 自由串，进 user prompt（review-v2 读 focus）。
 *
 * runtime 握手：{ htmlPath, nodeDir, reviewState }（review 兼容形）。
 * 缺席时 buildTools 从 inputs.nodeId + inputs.filename 同步自举（filename 必填，
 * 与 review-spec 同约束）；dispatch_child 路径走 buildRuntime（支持 filename 缺席
 * 时的 findPrimaryHtmlFile 发现）。
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fse from "fs-extra";
import path from "node:path";
import { createMockModel } from "../mock-llm.js";
import { runSubAgent } from "./registry.js";
import { genericSpec } from "./generic-spec.js";
import { REVIEW_V2_SKILL } from "../skills/review-v2/definition.js";
import { LlmRawLogService, type LlmRawLogRecord } from "../../services/llm/llm-raw-log-service.js";
import { removeDirWithRetry } from "../../_test-utils.js";
import type { SubAgentRunInput } from "./types.js";

const TEST_HTML = `<!DOCTYPE html>
<html>
<head><title>Generic Page</title></head>
<body>
<div id="anim-g"><canvas id="g-canvas" width="100" height="100"></canvas></div>
</body>
</html>`;

interface AppendLogCall {
  userId: string;
  sessionId: string;
  title: string | null | undefined;
  record: LlmRawLogRecord;
}

function captureAppendLog(calls: AppendLogCall[]): () => void {
  const original = LlmRawLogService.prototype.appendLog;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  LlmRawLogService.prototype.appendLog = async function (
    this: LlmRawLogService,
    userId: string,
    sessionId: string,
    title: string | null | undefined,
    record: LlmRawLogRecord,
  ): Promise<void> {
    calls.push({ userId, sessionId, title, record });
  } as typeof original;
  return () => {
    LlmRawLogService.prototype.appendLog = original;
  };
}

async function setupNode(testDir: string, userId: string, nodeId: string, htmlFile: string): Promise<string> {
  const nodeDir = path.join(testDir, userId, "nodes", nodeId);
  await fse.ensureDir(nodeDir);
  const htmlPath = path.join(nodeDir, htmlFile);
  await fse.writeFile(htmlPath, TEST_HTML);
  await fse.writeJson(path.join(nodeDir, "node.json"), {
    id: nodeId, label: nodeId, parent: "root", children: [],
    status: "need_review", node_type: "page:intro", html_files: [htmlFile],
  });
  return htmlPath;
}

function runInput(overrides: Partial<SubAgentRunInput> & { model: SubAgentRunInput["model"] }): SubAgentRunInput {
  return {
    taskId: "generic-test",
    type: "generic",
    description: "审核动态图",
    inputs: { nodeId: "gen-node", filename: "gen-node.html", constraints: { skill: "review-v2" } },
    ctx: { userId: "u1", dataDir: "" },
    ...overrides,
  } as SubAgentRunInput;
}

describe("generic-spec (P2)", () => {
  let testDir: string;
  let restoreAppendLog: () => void;
  let appendLogCalls: AppendLogCall[];

  beforeEach(async () => {
    testDir = path.join(process.cwd(), `data-test-generic-spec-${process.pid}-${Date.now()}`);
    await fse.ensureDir(testDir);
    appendLogCalls = [];
    restoreAppendLog = captureAppendLog(appendLogCalls);
  });

  afterEach(async () => {
    restoreAppendLog();
    await removeDirWithRetry(testDir);
  });

  it("未知 skill fail-loud", () => {
    assert.throws(
      () => genericSpec.buildSystemPrompt({ inputs: { constraints: { skill: "nope" } } } as never),
      /unknown skill "nope"/,
    );
  });

  it("system = 通用基座 + review-v2 全文", () => {
    const sys = genericSpec.buildSystemPrompt(
      { inputs: { constraints: { skill: "review-v2" } } } as never,
    );
    assert.ok(sys.includes(REVIEW_V2_SKILL.instructions), "应含 Skill 全文");
    assert.ok(sys.includes("通用子 Agent"), "应含基座标识");
  });

  it("maxSteps 缺席=6，constraints 可覆盖", () => {
    const d = (genericSpec.maxSteps as (i: never) => number)({ inputs: { constraints: { skill: "review-v2" } } } as never);
    assert.equal(d, 6);
    const o = (genericSpec.maxSteps as (i: never) => number)({ inputs: { constraints: { skill: "review-v2", maxSteps: 10 } } } as never);
    assert.equal(o, 10);
  });

  it("tools allowlist：缺席全量 4 件，可收窄", async () => {
    const htmlPath = await setupNode(testDir, "u1", "tools-node", "tools-node.html");
    const nodeDir = path.join(testDir, "u1", "nodes", "tools-node");
    const base = {
      ctx: { userId: "u1", dataDir: testDir, nodeId: "tools-node" },
      runtime: { htmlPath, nodeDir, reviewState: { editsApplied: 0 } },
    } as never;
    const full = genericSpec.buildTools({ ...base, inputs: { constraints: { skill: "review-v2" } } } as never);
    assert.deepEqual(Object.keys(full).sort(), ["edit_html", "read_bounded", "read_visual_report", "search_bounded"]);
    const narrow = genericSpec.buildTools(
      { ...base, inputs: { constraints: { skill: "review-v2", tools: ["search_bounded"] } } } as never,
    );
    assert.deepEqual(Object.keys(narrow), ["search_bounded"]);
  });

  it("buildRuntime：filename 缺席时发现主 HTML；缺 nodeId 抛错", async () => {
    await setupNode(testDir, "u1", "rt-node", "rt-node.html");
    const found = await genericSpec.buildRuntime!({
      inputs: { nodeId: "rt-node" },
      ctx: { userId: "u1", dataDir: testDir },
    });
    assert.ok(found && typeof (found as Record<string, unknown>).htmlPath === "string");
    await assert.rejects(
      genericSpec.buildRuntime!({ inputs: {}, ctx: { userId: "u1", dataDir: testDir } }),
      /nodeId/,
    );
  });

  it("端到端：mock 模型 search→报告，callType=SUBAGENT_GENERIC", async () => {
    const userId = "u1";
    const nodeId = "gen-node";
    const htmlFile = "gen-node.html";
    const htmlPath = await setupNode(testDir, userId, nodeId, htmlFile);
    const nodeDir = path.join(testDir, userId, "nodes", nodeId);

    const model = createMockModel({
      multiRound: [
        { toolCalls: [{ toolName: "search_bounded", args: { query: "canvas" } }] },
        { text: "✅ 审核通过\n- 检查项：动态图 JS\n- 结论：未发现需要修复的问题" },
      ],
    });

    const result = await runSubAgent(runInput({
      model,
      ctx: { userId, dataDir: testDir, nodeId },
      runtime: { htmlPath, nodeDir, reviewState: { editsApplied: 0 } },
      rawLog: { sessionId: "sess-1", sessionTitle: "T", traceId: "trace-1" },
      llmConfigMeta: { protocol: "openai", model: "m", baseUrl: "http://x/v1" },
    }));

    assert.equal(result.status, "completed");
    assert.ok(result.report.includes("审核通过"));
    assert.equal(appendLogCalls.length, 1);
    assert.equal(appendLogCalls[0].record.callType, "SUBAGENT_GENERIC");
    assert.ok(appendLogCalls[0].record.request.tools?.includes("search_bounded"));
    assert.ok(appendLogCalls[0].record.response.toolCalls.some((tc) => tc.toolName === "search_bounded"));
  });

  it("端到端：edit_html 成功计数进 artifacts", async () => {
    const userId = "u1";
    const nodeId = "gen-edit";
    const htmlFile = "gen-edit.html";
    const htmlPath = await setupNode(testDir, userId, nodeId, htmlFile);
    const nodeDir = path.join(testDir, userId, "nodes", nodeId);

    const model = createMockModel({
      multiRound: [
        { toolCalls: [{ toolName: "search_bounded", args: { query: "anim-g" } }] },
        { toolCalls: [{ toolName: "edit_html", args: { old_string: '<div id="anim-g">', new_string: '<div id="anim-g2">' } }] },
        { text: "⚠️ 审核发现 1 个问题，已修复 1 个\n- 已修复：容器 id" },
      ],
    });

    const reviewState = { editsApplied: 0 };
    const result = await runSubAgent(runInput({
      taskId: "generic-edit",
      model,
      inputs: { nodeId, filename: htmlFile, constraints: { skill: "review-v2" } },
      ctx: { userId, dataDir: testDir, nodeId },
      runtime: { htmlPath, nodeDir, reviewState },
    }));

    assert.equal(result.status, "completed");
    assert.equal(reviewState.editsApplied, 1);
    assert.deepEqual([...result.artifacts.updatedNodeIds], [nodeId]);
    assert.ok((await fse.readFile(htmlPath, "utf-8")).includes("anim-g2"));
  });
});
