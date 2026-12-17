/**
 * explore-spec.test.ts — S3 收编后 explore 子 agent 单测。
 *
 * 通过薄壳 runExploreHtmlAgent 端到端验证：explore spec 注册 → runner 驱动 →
 * 薄壳适配返回。用 createMockModel multiRound 模拟 search_html→文本报告，
 * 不依赖真实 LLM（那是 73/74 test-real 的事）。
 *
 * 覆盖：成功路径 + 工具被调 + raw-log 写入 + 失败路径（HTML 不存在/节点无文件/
 * model 抛错）。
 */

import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fse from "fs-extra";
import path from "node:path";
import { createMockModel } from "../mock-llm.js";
import { runExploreHtmlAgent } from "../explore-html-agent.js";
import { LlmRawLogService, type LlmRawLogRecord } from "../../services/llm/llm-raw-log-service.js";
import { removeDirWithRetry } from "../../_test-utils.js";

// ---------------------------------------------------------------------------
// Test helpers
// ---------------------------------------------------------------------------

const TEST_HTML = `<!DOCTYPE html>
<html>
<head><title>Test Page</title></head>
<body>
<div id="anim-test">
  <canvas id="test-canvas" width="400" height="300"></canvas>
  <button class="btn-start">Start</button>
</div>
<script>
(function() {
  var canvas = document.getElementById("test-canvas");
  var ctx = canvas.getContext("2d");
  function draw() {
    ctx.fillStyle = "red";
    ctx.fillRect(0, 0, 50, 50);
  }
  draw();
})();
</script>
</body>
</html>`;

interface AppendLogCall {
  userId: string;
  sessionId: string;
  title: string | null | undefined;
  record: LlmRawLogRecord;
}

/** Monkey-patch LlmRawLogService.prototype.appendLog to capture calls
 *  without writing to disk (same pattern as review-animation-agent.test.ts). */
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

async function setupTestNode(testDir: string, userId: string, nodeId: string, htmlFile: string): Promise<string> {
  const nodeDir = path.join(testDir, userId, "nodes", nodeId);
  await fse.ensureDir(nodeDir);
  const htmlPath = path.join(nodeDir, htmlFile);
  await fse.writeFile(htmlPath, TEST_HTML);
  await fse.writeJson(path.join(nodeDir, "node.json"), {
    node_id: nodeId,
    node_type: "page",
    html_files: [htmlFile],
  });
  return htmlPath;
}

// ---------------------------------------------------------------------------

describe("explore-html-agent (S3 spec 收编)", () => {
  let testDir: string;
  let restoreAppendLog: () => void;
  let appendLogCalls: AppendLogCall[];

  beforeEach(async () => {
    testDir = path.join(process.cwd(), `data-test-explore-spec-${process.pid}-${Date.now()}`);
    await fse.ensureDir(testDir);
    appendLogCalls = [];
    restoreAppendLog = captureAppendLog(appendLogCalls);
  });

  afterEach(async () => {
    restoreAppendLog();
    await removeDirWithRetry(testDir);
  });

  it("成功路径：search_html→文本报告 → success=true + report 含预期文本", async () => {
    const userId = "u1";
    const nodeId = "test-node";
    const htmlFile = "test.html";
    await setupTestNode(testDir, userId, nodeId, htmlFile);

    // round 0 调 search_html，round 1 返回定位报告
    const model = createMockModel({
      multiRound: [
        { toolCalls: [{ toolName: "search_html", args: { query: "canvas" } }] },
        { text: "找到目标：\n- 行号范围：line 6 - line 8\n- 关键标识符：id=\"anim-test\"" },
      ],
    });

    const result = await runExploreHtmlAgent({
      userId,
      dataDir: testDir,
      nodeId,
      task: "找到 canvas 元素的位置",
      filename: htmlFile,
      thoroughness: "medium",
      model,
      rawLog: { sessionId: "sess-1", sessionTitle: "Test Session", traceId: "trace-1" },
      llmConfigMeta: { protocol: "openai", model: "mock-model", baseUrl: "http://test.example.com/v1" },
    });

    assert.equal(result.success, true, `expected success, report: ${result.report}`);
    assert.ok(result.report.includes("anim-test"), `report 应含工具结果反馈，实际: ${result.report}`);
    assert.ok(result.durationMs >= 0);
    assert.ok(result.tokenUsage, "tokenUsage 应有值");
    assert.ok(result.tokenUsage!.inputTokens !== undefined);
  });

  it("search_html 工具走 runner：raw-log 记录含 search_html toolCall + callType=SUBAGENT_EXPLORE", async () => {
    const userId = "u2";
    const nodeId = "canvas-node";
    const htmlFile = "canvas-node.html";
    await setupTestNode(testDir, userId, nodeId, htmlFile);

    const model = createMockModel({
      multiRound: [
        { toolCalls: [{ toolName: "search_html", args: { query: "btn-start" } }] },
        { text: "已定位按钮" },
      ],
    });

    await runExploreHtmlAgent({
      userId,
      dataDir: testDir,
      nodeId,
      task: "找按钮",
      filename: htmlFile,
      model,
      rawLog: { sessionId: "sess-2", traceId: "trace-2" },
      llmConfigMeta: { protocol: "openai", model: "mock", baseUrl: "http://mock" },
    });

    assert.equal(appendLogCalls.length, 1, "appendLog 应调一次");
    const call = appendLogCalls[0];
    assert.equal(call.record.callType, "SUBAGENT_EXPLORE");
    assert.equal(call.record.traceId, "trace-2");
    assert.ok(
      call.record.response.toolCalls.some(tc => tc.toolName === "search_html"),
      "raw-log toolCalls 应含 search_html",
    );
    assert.ok(call.record.request.tools?.includes("search_html"), "request.tools 应含 search_html");
  });

  it("失败路径：HTML 文件不存在 → success=false + report 含「不存在」", async () => {
    const userId = "u3";
    const nodeId = "missing-node";
    const nodeDir = path.join(testDir, userId, "nodes", nodeId);
    await fse.ensureDir(nodeDir);
    await fse.writeJson(path.join(nodeDir, "node.json"), {
      node_id: nodeId,
      node_type: "page",
      html_files: ["missing.html"],
    });

    const model = createMockModel({ text: "should not run" });
    const result = await runExploreHtmlAgent({
      userId,
      dataDir: testDir,
      nodeId,
      task: "找东西",
      filename: "missing.html",
      model,
    });

    assert.equal(result.success, false);
    assert.ok(result.report.includes("不存在"), `report 应含「不存在」，实际: ${result.report}`);
    assert.equal(result.durationMs, 0);
    // 预读失败提前返回，不应写 raw-log
    assert.equal(appendLogCalls.length, 0);
  });

  it("失败路径：节点无 HTML 文件（未传 filename 且 findPrimaryHtmlFile 找不到）→ success=false", async () => {
    const userId = "u4";
    const nodeId = "empty-node";
    const nodeDir = path.join(testDir, userId, "nodes", nodeId);
    // 只建目录 + node.json，不建 HTML，也不在 node.json 写 html_files
    await fse.ensureDir(nodeDir);
    await fse.writeJson(path.join(nodeDir, "node.json"), {
      node_id: nodeId,
      node_type: "page",
      html_files: [],
    });

    const model = createMockModel({ text: "should not run" });
    const result = await runExploreHtmlAgent({
      userId,
      dataDir: testDir,
      nodeId,
      task: "找东西",
      // 不传 filename，触发 findPrimaryHtmlFile 兜底
      model,
    });

    assert.equal(result.success, false);
    assert.ok(result.report.includes("没有HTML文件"), `report 应含「没有HTML文件」，实际: ${result.report}`);
  });

  it("失败路径：model 抛错 → success=false + report 含「子代理执行失败」", async () => {
    const userId = "u5";
    const nodeId = "err-node";
    const htmlFile = "err-node.html";
    await setupTestNode(testDir, userId, nodeId, htmlFile);

    const model = createMockModel({ error: { type: "provider_error", message: "boom" } });
    const result = await runExploreHtmlAgent({
      userId,
      dataDir: testDir,
      nodeId,
      task: "找东西",
      filename: htmlFile,
      model,
      rawLog: { sessionId: "sess-err", traceId: "trace-err" },
      llmConfigMeta: { protocol: "openai", model: "mock", baseUrl: "http://mock" },
    });

    assert.equal(result.success, false);
    assert.ok(result.report.includes("子代理执行失败"), `report 应含失败信息，实际: ${result.report}`);
  });

  it("thoroughness 影响 maxSteps：quick=3 / medium=6 / very thorough=10（经 raw-log.maxSteps 验证）", async () => {
    const userId = "u6";
    const nodeId = "thorough-node";
    const htmlFile = "thorough-node.html";
    await setupTestNode(testDir, userId, nodeId, htmlFile);

    for (const [level, expected] of [["quick", 3], ["medium", 6], ["very thorough", 10]] as const) {
      appendLogCalls.length = 0;
      const model = createMockModel({ text: "done" });
      await runExploreHtmlAgent({
        userId,
        dataDir: testDir,
        nodeId,
        task: "找东西",
        filename: htmlFile,
        thoroughness: level,
        model,
        rawLog: { sessionId: `sess-${level}`, traceId: `trace-${level}` },
        llmConfigMeta: { protocol: "openai", model: "mock", baseUrl: "http://mock" },
      });
      assert.equal(appendLogCalls.length, 1, `${level}: 应写一条 raw-log`);
      assert.equal(
        appendLogCalls[0].record.request.maxSteps,
        expected,
        `${level}: maxSteps 应为 ${expected}`,
      );
    }
  });

  describe("buildRuntime（方向 A：dispatch_child 跳过薄壳时装配 bodyContent）", () => {
    it("给了 filename → 读盘注入 bodyContent", async () => {
      const userId = "u-br1";
      const nodeId = "br-node";
      const htmlFile = "br-node.html";
      await setupTestNode(testDir, userId, nodeId, htmlFile);

      const spec = (await import("./explore-spec.js")).exploreSpec;
      assert.ok(spec.buildRuntime, "explore 应提供 buildRuntime（bodyContent 推不出来）");
      const rt = await spec.buildRuntime({
        inputs: { nodeId, filename: htmlFile },
        ctx: { userId, dataDir: testDir },
      });
      assert.ok(rt, "应返回 runtime");
      assert.equal(typeof rt!.bodyContent, "string");
      assert.ok(
        (rt!.bodyContent as string).includes("anim-test"),
        `bodyContent 应是页面正文，实际片段: ${String(rt!.bodyContent).slice(0, 120)}`,
      );
    });

    it("未给 filename → 用 findPrimaryHtmlFile 兜底", async () => {
      const userId = "u-br2";
      const nodeId = "br-node2";
      const htmlFile = "br-node2.html";
      await setupTestNode(testDir, userId, nodeId, htmlFile);

      const spec = (await import("./explore-spec.js")).exploreSpec;
      const rt = await spec.buildRuntime!({
        inputs: { nodeId }, // 不给 filename
        ctx: { userId, dataDir: testDir },
      });
      assert.equal(typeof rt?.bodyContent, "string", "应兜底找到主 HTML 并读出正文");
    });

    it("缺 nodeId → 抛可读错误", async () => {
      const spec = (await import("./explore-spec.js")).exploreSpec;
      await assert.rejects(
        () => spec.buildRuntime!({ inputs: {}, ctx: { userId: "u", dataDir: testDir } }),
        /需要 inputs\.nodeId/,
      );
    });

    it("HTML 文件不存在 → 抛可读错误（dispatch_child 据此不建必死节点）", async () => {
      const spec = (await import("./explore-spec.js")).exploreSpec;
      await assert.rejects(
        () =>
          spec.buildRuntime!({
            inputs: { nodeId: "ghost-node", filename: "ghost-node.html" },
            ctx: { userId: "u-br3", dataDir: testDir },
          }),
        /不存在，无法探索/,
      );
    });

    it("节点目录无任何 HTML → 抛可读错误", async () => {
      const spec = (await import("./explore-spec.js")).exploreSpec;
      await assert.rejects(
        () =>
          spec.buildRuntime!({
            inputs: { nodeId: "empty-node" },
            ctx: { userId: "u-br4", dataDir: testDir },
          }),
        /没有 HTML 文件/,
      );
    });
  });
});
