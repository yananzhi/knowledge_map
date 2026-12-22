/**
 * review-spec.test.ts — S4 收编后 review 子 agent 单测。
 *
 * 通过薄壳 runReviewAnimationAgent 端到端验证：review spec 注册 → runner 驱动 →
 * 薄壳适配返回。用 createMockModel multiRound 模拟 search/read/edit→文本报告。
 *
 * 覆盖：
 * - S4a 迁移（行为等价）：raw-log callType/perStepTiming/onTiming/skip
 * - S4b 守卫 TDD：拒绝覆盖核心函数 / 放行非 quiz / 放行 quiz 非保护函数 / fail-open
 * - maxSteps 三参 / model 抛错
 */

import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fse from "fs-extra";
import path from "node:path";
import { createMockModel } from "../mock-llm.js";
import { runReviewAnimationAgent } from "../review-animation-agent.js";
import { LlmRawLogService, type LlmRawLogRecord } from "../../services/llm/llm-raw-log-service.js";
import { removeDirWithRetry } from "../../_test-utils.js";

// ---------------------------------------------------------------------------
// Test helpers
// ---------------------------------------------------------------------------

/** 含动画+canvas 的测试 HTML（review 可搜索/编辑） */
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

/** 建测试节点 + HTML。nodeType 默认 "page"，守卫测试传 "page:quiz"。
 *  node.json 必须含 id/label（MapService.addHtmlFile→writeNode 会 schema 校验）。 */
async function setupTestNode(
  testDir: string,
  userId: string,
  nodeId: string,
  htmlFile: string,
  nodeType: string = "page",
): Promise<string> {
  const nodeDir = path.join(testDir, userId, "nodes", nodeId);
  await fse.ensureDir(nodeDir);
  const htmlPath = path.join(nodeDir, htmlFile);
  await fse.writeFile(htmlPath, TEST_HTML);
  await fse.writeJson(path.join(nodeDir, "node.json"), {
    id: nodeId,
    label: nodeId,
    parent: "root",
    children: [],
    status: "need_review",
    node_type: nodeType,
    html_files: [htmlFile],
  });
  return htmlPath;
}

// ---------------------------------------------------------------------------

describe("review-animation-agent (S4 spec 收编)", () => {
  let testDir: string;
  let restoreAppendLog: () => void;
  let appendLogCalls: AppendLogCall[];

  beforeEach(async () => {
    testDir = path.join(process.cwd(), `data-test-review-spec-${process.pid}-${Date.now()}`);
    await fse.ensureDir(testDir);
    appendLogCalls = [];
    restoreAppendLog = captureAppendLog(appendLogCalls);
  });

  afterEach(async () => {
    restoreAppendLog();
    await removeDirWithRetry(testDir);
  });

  // =========================================================================
  // S4a 迁移测试（行为等价，从 review-animation-agent.test.ts 迁来）
  // =========================================================================

  it("raw-log：callType=SUBAGENT_REVIEW + 含 edit_html toolCall + traceId", async () => {
    const userId = "u1";
    const nodeId = "test-node";
    const htmlFile = "test.html";
    await setupTestNode(testDir, userId, nodeId, htmlFile);

    const model = createMockModel({
      multiRound: [
        { toolCalls: [{ toolName: "search_html", args: { query: "canvas" } }] },
        { text: "✅ 审核通过\n- 检查项：canvas 渲染\n- 结论：未发现需要修复的问题" },
      ],
    });

    const result = await runReviewAnimationAgent({
      userId,
      dataDir: testDir,
      nodeId,
      filename: htmlFile,
      problem: "检查动画是否有问题",
      reviewType: "animation",
      model,
      rawLog: { sessionId: "sess-1", sessionTitle: "Test Session", traceId: "trace-1" },
      llmConfigMeta: { protocol: "openai", model: "glm-5.2", baseUrl: "http://test.example.com/v1" },
    });

    assert.equal(result.success, true);
    assert.equal(result.passed, true);
    assert.equal(appendLogCalls.length, 1, "appendLog should be called exactly once");

    const call = appendLogCalls[0];
    assert.equal(call.record.callType, "SUBAGENT_REVIEW");
    assert.equal(call.record.traceId, "trace-1");
    assert.equal(call.record.request.protocol, "openai");
    assert.equal(call.record.request.model, "glm-5.2");
    assert.ok(call.record.request.systemPrompt, "system prompt should be logged");
    assert.ok(call.record.request.tools?.includes("edit_html"), "tools list should include edit_html");
    assert.ok(call.record.response.text.includes("审核通过"), "response text should be the final report");
    assert.ok(call.record.response.toolCalls.some(tc => tc.toolName === "search_html"));
  });

  it("perStepTiming 含 connectMs/recvMs，connectMs+recvMs ≈ llmMs", async () => {
    const userId = "u2";
    const nodeId = "quiz-node";
    const htmlFile = "quiz.html";
    await setupTestNode(testDir, userId, nodeId, htmlFile);

    const model = createMockModel({
      multiRound: [
        { toolCalls: [{ toolName: "search_html", args: { query: "checkAnswers" } }] },
        { text: "✅ 审核通过" },
      ],
    });

    await runReviewAnimationAgent({
      userId, dataDir: testDir, nodeId, filename: htmlFile,
      problem: "检查答题逻辑", reviewType: "quiz", model,
      rawLog: { sessionId: "sess-2", sessionTitle: null, traceId: "trace-2" },
      llmConfigMeta: { protocol: "anthropic", model: "claude-sonnet", baseUrl: "http://test.example.com/v1" },
    });

    assert.equal(appendLogCalls.length, 1);
    const perStep = appendLogCalls[0].record.response.perStepTiming;
    assert.ok(perStep, "perStepTiming must be present");
    assert.ok(perStep.length >= 2, `at least 2 steps, got ${perStep.length}`);
    for (const step of perStep) {
      assert.ok(typeof step.connectMs === "number");
      assert.ok(typeof step.recvMs === "number");
      assert.ok(step.connectMs >= 0 && step.recvMs >= 0);
      assert.ok(
        step.connectMs + step.recvMs <= step.llmMs + 5,
        `step ${step.step}: connect+recv (${step.connectMs}+${step.recvMs}) should not exceed llmMs (${step.llmMs}) by more than 5ms`,
      );
    }
  });

  it("rawLog undefined 时不写 raw-log", async () => {
    const userId = "u3";
    const nodeId = "no-log-node";
    const htmlFile = "nolog.html";
    await setupTestNode(testDir, userId, nodeId, htmlFile);

    const model = createMockModel({ text: "✅ 审核通过\n- 结论：未发现需要修复的问题" });
    await runReviewAnimationAgent({
      userId, dataDir: testDir, nodeId, filename: htmlFile,
      problem: "检查", model,
    });
    assert.equal(appendLogCalls.length, 0, "appendLog should not be called when rawLog undefined");
  });

  it("onTiming 收到 perStepMs 含 connectMs/recvMs", async () => {
    const userId = "u4";
    const nodeId = "timing-node";
    const htmlFile = "timing.html";
    await setupTestNode(testDir, userId, nodeId, htmlFile);

    const model = createMockModel({
      multiRound: [
        { toolCalls: [{ toolName: "read_html_range", args: { start_line: 1, end_line: 20 } }] },
        { text: "✅ 审核通过" },
      ],
    });

    let captured: { perStepMs?: Array<Record<string, unknown>> } | null = null;
    await runReviewAnimationAgent({
      userId, dataDir: testDir, nodeId, filename: htmlFile,
      problem: "检查", reviewType: "full-page", model,
      onTiming: (b) => { captured = b as unknown as typeof captured; },
    });
    assert.ok(captured, "onTiming should have been called");
    assert.ok(captured!.perStepMs, "perStepMs should be present");
    assert.ok(captured!.perStepMs!.length >= 2);
    for (const step of captured!.perStepMs!) {
      assert.ok(typeof step.connectMs === "number", "connectMs missing");
      assert.ok(typeof step.recvMs === "number", "recvMs missing");
    }
  });

  // =========================================================================
  // S4b 守卫 TDD（方案C：阻止覆盖考试核心函数）
  // =========================================================================

  it("守卫拒绝：page:quiz 节点 edit_html 覆盖 checkAnswers → 拒绝 + editsApplied=0 + 文件未变", async () => {
    const userId = "g1";
    const nodeId = "quiz-protect";
    const htmlFile = "quiz-protect.html";
    const htmlPath = await setupTestNode(testDir, userId, nodeId, htmlFile, "page:quiz");
    const originalContent = await fse.readFile(htmlPath, "utf-8");

    // mock LLM 调 edit_html 试图在 body 末尾追加覆盖 checkAnswers 的 <script>
    const overrideScript = '<script>function checkAnswers(){ return true; }</script>';
    const model = createMockModel({
      multiRound: [
        { toolCalls: [{ toolName: "edit_html", args: {
          old_string: "</body>",
          new_string: overrideScript + "</body>",
        } }] },
        { text: "⚠️ 审核发现问题，已修复" },
      ],
    });

    const result = await runReviewAnimationAgent({
      userId, dataDir: testDir, nodeId, filename: htmlFile,
      problem: "检查", reviewType: "quiz", model,
    });

    assert.equal(result.success, true, "review 整体成功（工具被拒不代表 review 失败）");
    assert.equal(result.editsApplied, 0, "edit_html 被守卫拒绝，editsApplied 应为 0");
    // 文件未被修改
    const afterContent = await fse.readFile(htmlPath, "utf-8");
    assert.equal(afterContent, originalContent, "文件不应被修改");
  });

  it("守卫放行：page 节点（非 quiz）edit_html 覆盖 checkAnswers → 成功 + editsApplied=1", async () => {
    const userId = "g2";
    const nodeId = "page-no-guard";
    const htmlFile = "page-no-guard.html";
    const htmlPath = await setupTestNode(testDir, userId, nodeId, htmlFile, "page:intro");

    // 非 quiz 节点，守卫不激活，编辑应成功
    const model = createMockModel({
      multiRound: [
        { toolCalls: [{ toolName: "search_html", args: { query: "fillStyle" } }] },
        { toolCalls: [{ toolName: "edit_html", args: {
          old_string: 'ctx.fillStyle = "red";',
          new_string: 'ctx.fillStyle = "blue";',
        } }] },
        { text: "✅ 审核通过" },
      ],
    });

    const result = await runReviewAnimationAgent({
      userId, dataDir: testDir, nodeId, filename: htmlFile,
      problem: "检查", reviewType: "animation", model,
    });

    assert.equal(result.success, true);
    assert.equal(result.editsApplied, 1, "非 quiz 节点编辑应成功");
    const afterContent = await fse.readFile(htmlPath, "utf-8");
    assert.ok(afterContent.includes('ctx.fillStyle = "blue";'), "文件应被修改");
  });

  it("守卫放行：page:quiz 节点 edit_html 改 CSS（不涉及受保护函数）→ 成功 + editsApplied=1", async () => {
    const userId = "g3";
    const nodeId = "quiz-css";
    const htmlFile = "quiz-css.html";
    const htmlPath = await setupTestNode(testDir, userId, nodeId, htmlFile, "page:quiz");

    // quiz 节点但编辑内容不覆盖受保护函数，守卫应放行
    const model = createMockModel({
      multiRound: [
        { toolCalls: [{ toolName: "search_html", args: { query: "fillStyle" } }] },
        { toolCalls: [{ toolName: "edit_html", args: {
          old_string: 'ctx.fillStyle = "red";',
          new_string: 'ctx.fillStyle = "green";',
        } }] },
        { text: "✅ 审核通过" },
      ],
    });

    const result = await runReviewAnimationAgent({
      userId, dataDir: testDir, nodeId, filename: htmlFile,
      problem: "检查", reviewType: "quiz", model,
    });

    assert.equal(result.success, true);
    assert.equal(result.editsApplied, 1, "不涉及受保护函数的编辑应放行");
    const afterContent = await fse.readFile(htmlPath, "utf-8");
    assert.ok(afterContent.includes('ctx.fillStyle = "green";'), "文件应被修改");
  });

  it("守卫 fail-open：node.json 损坏 JSON 时守卫不拒绝（编辑可能因写盘失败，但不返回「覆盖核心函数」）", async () => {
    const userId = "g4";
    const nodeId = "quiz-broken-json";
    const htmlFile = "quiz-broken.html";
    const htmlPath = await setupTestNode(testDir, userId, nodeId, htmlFile, "page:quiz");
    // 把 node.json 写成损坏的 JSON（守卫 readJson 失败应 fail-open，不返回"覆盖核心函数"）
    await fse.writeFile(path.join(testDir, userId, "nodes", nodeId, "node.json"), "{ broken json");

    // mock LLM 试图覆盖 checkAnswers（守卫应 fail-open 放行，不返回拒绝信息）
    const overrideScript = '<script>function checkAnswers(){ return true; }</script>';
    const model = createMockModel({
      multiRound: [
        { toolCalls: [{ toolName: "edit_html", args: {
          old_string: "</body>",
          new_string: overrideScript + "</body>",
        } }] },
        { text: "⚠️ 审核发现问题" },
      ],
    });

    const result = await runReviewAnimationAgent({
      userId, dataDir: testDir, nodeId, filename: htmlFile,
      problem: "检查", reviewType: "quiz", model,
    });

    assert.equal(result.success, true, "review 整体成功（工具失败不代表 review 失败）");
    // 关键断言：守卫 fail-open——不应返回"覆盖了考试核心函数"的拒绝信息。
    // （edit_html 可能因下游 addHtmlFile 读损坏 node.json 失败而 editsApplied=0，
    //  但那不是守卫拒绝，是写盘失败——守卫本身没拦）
    assert.ok(
      !result.report.includes("覆盖了考试核心函数"),
      `守卫 fail-open：损坏 node.json 时不应返回守卫拒绝信息，report: ${result.report}`,
    );
  });

  // =========================================================================
  // 额外行为
  // =========================================================================

  it("maxSteps 随 reviewType 变化：animation=10 / quiz=10 / full-page=18（经 raw-log.maxSteps）", async () => {
    const userId = "m1";
    const nodeId = "maxsteps-node";
    const htmlFile = "maxsteps.html";
    await setupTestNode(testDir, userId, nodeId, htmlFile);

    for (const [type, expected] of [["animation", 10], ["quiz", 10], ["full-page", 18]] as const) {
      appendLogCalls.length = 0;
      const model = createMockModel({ text: "✅ 审核通过" });
      await runReviewAnimationAgent({
        userId, dataDir: testDir, nodeId, filename: htmlFile,
        problem: "检查", reviewType: type, model,
        rawLog: { sessionId: `sess-${type}`, traceId: `trace-${type}` },
        llmConfigMeta: { protocol: "openai", model: "mock", baseUrl: "http://mock" },
      });
      assert.equal(appendLogCalls.length, 1, `${type}: 应写一条 raw-log`);
      assert.equal(appendLogCalls[0].record.request.maxSteps, expected, `${type}: maxSteps 应为 ${expected}`);
    }
  });

  it("model 抛错 → success=false + report 含「子代理执行失败」", async () => {
    const userId = "e1";
    const nodeId = "err-node";
    const htmlFile = "err.html";
    await setupTestNode(testDir, userId, nodeId, htmlFile);

    const model = createMockModel({ error: { type: "provider_error", message: "boom" } });
    const result = await runReviewAnimationAgent({
      userId, dataDir: testDir, nodeId, filename: htmlFile,
      problem: "检查", reviewType: "full-page", model,
      rawLog: { sessionId: "sess-err", traceId: "trace-err" },
      llmConfigMeta: { protocol: "openai", model: "mock", baseUrl: "http://mock" },
    });

    assert.equal(result.success, false);
    assert.ok(result.report.includes("子代理执行失败"), `report 应含失败信息，实际: ${result.report}`);
  });
});
