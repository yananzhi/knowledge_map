/**
 * review-ledger.test.ts — P3: runner 在 generic(review-v2) 跑完后写台账。
 *
 * - 新链路跑一次 ⇒ reviews.jsonl 多一行，字段齐（verdict/规模/耗时/tokens/指针）。
 * - 老 review 类型跑一次 ⇒ 台账无新增（老链路不埋点）。
 * - toolResultChars 按步累加进台账；perStep timing 含 toolResultChars。
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fse from "fs-extra";
import path from "node:path";
import { createMockModel } from "../mock-llm.js";
import { runSubAgent } from "./registry.js";
import { ReviewLogService } from "../../services/review-log-service.js";
import { removeDirWithRetry } from "../../_test-utils.js";
import type { SubAgentRunInput } from "./types.js";
import "../sub-agent/generic-spec.js";
import "../sub-agent/review-spec.js";

const TEST_HTML = `<!DOCTYPE html>
<html>
<head><title>Ledger Page</title></head>
<body>
<div id="anim-ledger"><canvas id="ledger-canvas" width="50" height="50"></canvas></div>
</body>
</html>`;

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

describe("runner review ledger (P3)", () => {
  let testDir: string;

  beforeEach(async () => {
    testDir = path.join(process.cwd(), `data-test-review-ledger-${process.pid}-${Date.now()}`);
    await fse.ensureDir(testDir);
  });

  afterEach(async () => {
    await removeDirWithRetry(testDir);
  });

  it("新链路跑一次 ⇒ 台账多一行且字段齐", async () => {
    const userId = "u1";
    const nodeId = "ledger-node";
    const htmlFile = "ledger-node.html";
    const htmlPath = await setupNode(testDir, userId, nodeId, htmlFile);
    const nodeDir = path.join(testDir, userId, "nodes", nodeId);

    const model = createMockModel({
      multiRound: [
        { toolCalls: [{ toolName: "search_bounded", args: { query: "canvas" } }] },
        { text: "✅ 审核通过\n- 检查项：动态图\n- 结论：无问题" },
      ],
    });
    const input: SubAgentRunInput = {
      taskId: "ledger-task-1",
      type: "generic",
      description: "查动画",
      inputs: {
        nodeId, filename: htmlFile,
        constraints: { skill: "review-v2", focus: "diagram", trigger: "review_page", mode: "auto" },
      },
      ctx: { userId, dataDir: testDir, nodeId },
      model,
      runtime: { htmlPath, nodeDir, reviewState: { editsApplied: 0 } },
      rawLog: { sessionId: "sess-1", sessionTitle: "T", traceId: "trace-1" },
      llmConfigMeta: { protocol: "openai", model: "m", baseUrl: "http://x/v1" },
    };
    const result = await runSubAgent(input);
    assert.equal(result.status, "completed");

    const rows = await new ReviewLogService(testDir).readRecent(userId, 10);
    assert.equal(rows.length, 1);
    const row = rows[0];
    assert.equal(row.nodeId, nodeId);
    assert.equal(row.skill, "review-v2");
    assert.equal(row.focus, "diagram");
    assert.equal(row.verdict, "passed");
    assert.equal(row.trigger, "review_page");
    assert.equal(row.mode, "auto");
    assert.equal(row.traceId, "trace-1");
    assert.ok(row.steps >= 1, "steps 应记录");
    assert.ok(row.durationMs >= 0);
    assert.ok(row.toolResultChars > 0, "tool 结果字符应累加");
    assert.ok(row.inputChars >= row.toolResultChars, "input 应含工具回灌");
    assert.ok(row.rawLogRef.includes("sess-1"), `rawLog 指针，got: ${row.rawLogRef}`);
    assert.ok(row.traceRef.includes("ag_ledger-task-1"), `trace 指针，got: ${row.traceRef}`);
  });

  it("老 review 类型跑一次 ⇒ 台账无新增", async () => {
    const userId = "u1";
    const nodeId = "ledger-old";
    const htmlFile = "ledger-old.html";
    const htmlPath = await setupNode(testDir, userId, nodeId, htmlFile);
    const nodeDir = path.join(testDir, userId, "nodes", nodeId);

    const model = createMockModel({ text: "✅ 审核通过" });
    const result = await runSubAgent({
      taskId: "ledger-old-1",
      type: "review",
      description: "查动画",
      inputs: { nodeId, filename: htmlFile, constraints: { reviewType: "animation" } },
      ctx: { userId, dataDir: testDir, nodeId },
      model,
      runtime: { htmlPath, nodeDir, reviewState: { editsApplied: 0 } },
    });
    assert.equal(result.status, "completed");
    assert.deepEqual(await new ReviewLogService(testDir).readRecent(userId, 10), []);
  });

  it("edit 成功 ⇒ editsApplied=1 且 verdict=issues-fixed", async () => {
    const userId = "u1";
    const nodeId = "ledger-edit";
    const htmlFile = "ledger-edit.html";
    const htmlPath = await setupNode(testDir, userId, nodeId, htmlFile);
    const nodeDir = path.join(testDir, userId, "nodes", nodeId);

    const model = createMockModel({
      multiRound: [
        { toolCalls: [{ toolName: "search_bounded", args: { query: "anim-ledger" } }] },
        { toolCalls: [{ toolName: "edit_html", args: { old_string: '<div id="anim-ledger">', new_string: '<div id="anim-ledger2">' } }] },
        { text: "⚠️ 审核发现 1 个问题，已修复 1 个\n- 已修复：容器 id" },
      ],
    });
    const reviewState = { editsApplied: 0 };
    const result = await runSubAgent({
      taskId: "ledger-edit-1",
      type: "generic",
      description: "查动画",
      inputs: { nodeId, filename: htmlFile, constraints: { skill: "review-v2" } },
      ctx: { userId, dataDir: testDir, nodeId },
      model,
      runtime: { htmlPath, nodeDir, reviewState },
    });
    assert.equal(result.status, "completed");
    const rows = await new ReviewLogService(testDir).readRecent(userId, 10);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].editsApplied, 1);
    assert.equal(rows[0].verdict, "issues-fixed");
    assert.equal(rows[0].issuesFound, 1);
  });
});
