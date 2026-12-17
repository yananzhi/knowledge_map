/**
 * C6 — agent edit_html / update_node 节点 A 进行中，用户手动编辑同节点 A 并保存
 *
 * 守护不变式：
 *  - INV-4a：并发写同一节点时程序不崩溃——不抛未捕获异常、不卡死
 *  - INV-4b：一方丢失（被接受），但回退到最近 Git 快照后得到**结构一致**的树
 *
 * 设计原则（来自旬飞，必须遵守）：
 *  并发/cancel 造成的半成品和数据不一致是**被接受的**，Git 快照兜底。本测试守护：
 *    1. 程序不崩溃
 *    2. 快照可回退——混乱后回退到最近快照得一致树
 *  **不守护**"并发下数据始终一致"、**不守护**"哪一方写赢"。走 mock，不进 test-real。
 *
 * "用户手动编辑"模拟说明：
 *  真实场景下用户通过 routes 层 PUT /api/nodes/:userId/:nodeId 调 mapService.writeNode /
 *  addHtmlFile 保存编辑。测试里无法精确复现"agent 工具执行到一半时用户保存"的并发时序
 *  （mapService 写入是同步的、有 withWriteLock 串行化）。这里用 onWriteTool 回调
 *  （agent 写工具执行**完后**立即触发）同步调 mapService 写同一节点/同一 HTML，
 *  覆盖"两路写同一节点"的半重叠场景。withWriteLock 会串行化这两次写，不会真正并发
 *  修改文件，但能验证：agent 写完后用户再写、或用户写完后 agent 再写，都不崩、
 *  回退后树一致。这是能在单测里精确控制的最接近真实时序的方式。
 *
 *  onWriteTool 在 agent-flow.ts 的工具执行循环里触发（line ~218-221）：每个 mapDirty
 *  工具执行完后调 onWriteTool?.()。所以回调里 mapService 写入发生在 agent 工具写入
 *  **之后**、下一轮 LLM 流式调用**之前**。abort 也在回调里触发，下一轮检测到 signal
 *  aborted → agent-flow 提前退出。
 *
 * 回退路径说明（同 C1/C2/C3，见 cross-func-c1-c2-c3-cancel-revert.test.ts 文件头注释）：
 *  restoreSnapshot 在 targetCommitHash === HEAD 时 no-op（不清理工作区未提交更改）。
 *  所以本测试在 abort 后**显式 autoCommit** 混乱态（模拟 routes 层
 *  autoCommitIfAvailable 行为），再回退到 baseline 快照（HEAD ≠ target → 真正恢复）。
 */

import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fse from "fs-extra";
import path from "node:path";
import { TestContext, createTestDir, cleanupTestDir } from "./test-context.js";
import { createMockModel } from "./mock-llm.js";
import { executeAgentFlow, type AgentFlowInput, type SSEEvent } from "./agent-flow.js";
import { collectSSEEvents, findEvent } from "./sse-helpers.js";
import { GitStateService } from "../services/git-state-service.js";
import { MapService } from "../services/map-service.js";
import { logWarn } from "../services/logger.js";
import type { MapRoot, KnowledgeNode } from "@knowledge-world/shared";

// ---------------------------------------------------------------------------
// helpers（从 C1/C2/C3 复制，避免改既有测试文件）
// ---------------------------------------------------------------------------

interface TreeConsistencyResult {
  ok: boolean;
  errors: string[];
}

/**
 * 校验树结构一致性：parent↔children 双向一致、children 无重复、root 唯一、无孤儿。
 * 实现同 cross-func-c1-c2-c3-cancel-revert.test.ts 的 assertTreeConsistent。
 */
async function assertTreeConsistent(
  userId: string,
  mapService: MapService,
): Promise<TreeConsistencyResult> {
  const errors: string[] = [];
  const userDir = path.join(mapService.dataDir, userId);
  const nodesDir = path.join(userDir, "nodes");

  let map: MapRoot;
  try {
    map = await mapService.readMap(userId);
  } catch (e) {
    return { ok: false, errors: [`无法读取 map.json: ${(e as Error).message}`] };
  }

  const diskNodeIds: string[] = [];
  try {
    const entries = await fse.readdir(nodesDir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isDirectory() && !entry.name.startsWith("_")) {
        const nodeFile = path.join(nodesDir, entry.name, "node.json");
        if (await fse.pathExists(nodeFile)) {
          diskNodeIds.push(entry.name);
        }
      }
    }
  } catch (e) {
    return { ok: false, errors: [`无法读取 nodes 目录: ${(e as Error).message}`] };
  }

  const nodes: Record<string, KnowledgeNode> = {};
  for (const id of diskNodeIds) {
    try {
      const raw = await fse.readJson(path.join(nodesDir, id, "node.json"));
      nodes[id] = raw as KnowledgeNode;
    } catch (e) {
      errors.push(`无法读取 node.json: ${id}: ${(e as Error).message}`);
    }
  }

  const nodeIdSet = new Set(Object.keys(nodes));

  const rootChildIds = map.children.map((c) => c.id);
  const rootChildIdSet = new Set<string>();
  for (const cid of rootChildIds) {
    if (rootChildIdSet.has(cid)) {
      errors.push(`map.children 重复: ${cid}`);
    }
    rootChildIdSet.add(cid);
    if (!nodeIdSet.has(cid)) {
      errors.push(`map.children 引用了不存在的节点: ${cid}`);
    }
  }

  for (const [id, node] of Object.entries(nodes)) {
    const seen = new Set<string>();
    for (const childId of node.children ?? []) {
      if (seen.has(childId)) {
        errors.push(`节点 ${id} 的 children 重复: ${childId}`);
      }
      seen.add(childId);
      if (!nodeIdSet.has(childId)) {
        errors.push(`节点 ${id} 的 children 引用了不存在的节点: ${childId}`);
        continue;
      }
      const child = nodes[childId];
      if (child && child.parent !== id) {
        errors.push(
          `双向引用断裂: ${id}.children 含 ${childId}，但 ${childId}.parent = ${String(child.parent)}（应为 ${id}）`,
        );
      }
    }

    const parent = node.parent;
    if (parent === undefined || parent === "root" || parent === "") {
      if (!rootChildIdSet.has(id)) {
        errors.push(`节点 ${id} parent=${String(parent)} 但不在 map.children 中（root 唯一性破坏）`);
      }
      continue;
    }

    if (!nodeIdSet.has(parent)) {
      errors.push(`孤儿节点: ${id}.parent = ${parent} 不存在`);
      continue;
    }

    const parentNode = nodes[parent];
    if (parentNode && !(parentNode.children ?? []).includes(id)) {
      errors.push(`双向引用断裂: ${id}.parent = ${parent}，但 ${parent}.children 不含 ${id}`);
    }
  }

  return { ok: errors.length === 0, errors };
}

/**
 * 断言 fn 不抛未捕获异常、不卡死（带超时）。失败时 assert.fail。
 */
async function expectNoCrash<T>(
  fn: () => Promise<T>,
  timeoutMs = 30000,
): Promise<T> {
  try {
    const result = await Promise.race<T>([
      fn(),
      new Promise<T>((_, reject) =>
        setTimeout(() => reject(new Error(`timeout: operation hung after ${timeoutMs}ms`)), timeoutMs),
      ),
    ]);
    return result;
  } catch (e) {
    assert.fail(`expected no crash but: ${(e as Error).message}`);
  }
}

const VALID_LLM_CONFIG = {
  protocol: "openai" as const,
  provider: "mock",
  model: "mock-model",
  api_key: "test-key",
  base_url: "http://localhost:1234/v1",
};

type MockLLMResponseForAbort = Parameters<typeof createMockModel>[0];

/**
 * 运行带 abortSignal 的 agent-flow。在 onWriteTool 回调里触发并发用户写入 + abort。
 * onUserWrite 回调在 agent 写工具执行完后被调用，模拟"用户同时也在保存同一节点"。
 */
async function runAgentFlowConcurrentWrite(
  ctx: TestContext,
  userId: string,
  userMessage: string,
  mockResponse: MockLLMResponseForAbort,
  selectedNodeId: string | null,
  dataDir: string,
  onUserWrite: () => void | Promise<void>,
): Promise<{ events: SSEEvent[]; abortFired: boolean; userWriteRan: boolean }> {
  const index = await ctx.chatService.readIndex(userId);
  if (!index.active_session_id) {
    await ctx.chatService.createSession(userId);
  }
  const currentIndex = await ctx.chatService.readIndex(userId);
  const sessionId = currentIndex.active_session_id;

  const controller = new AbortController();
  let abortFired = false;
  let userWriteRan = false;

  const model = createMockModel(mockResponse);
  const input: AgentFlowInput = {
    userId,
    userMessage,
    selectedNodeId,
    dataDir,
    llmConfig: VALID_LLM_CONFIG,
    modelOverride: model as unknown as AgentFlowInput["modelOverride"],
    sessionId,
    onWriteTool: () => {
      // agent 写工具执行完后，模拟用户同时保存同一节点（并发写）。
      // mapService 的 withWriteLock 会串行化这次写与 agent 已完成的写，
      // 验证两次写重叠不崩。然后 abort，下一轮 LLM 流式调用时检测到
      // signal aborted → agent-flow 提前退出。
      if (!userWriteRan) {
        userWriteRan = true;
        // 用户写入同步执行（mapService 写入在 withWriteLock 内串行化）
        try {
          void onUserWrite();
        } catch (err) {
          // 用户写入抛异常也算"并发冲突被接受"——记录但不让测试崩
          // （真实 routes 层会 catch 返回 4xx/5xx，不让进程崩）
          logWarn("c6-test: concurrent user write threw (accepted)", { err: err instanceof Error ? err.message : String(err) });
        }
      }
      if (!abortFired) {
        abortFired = true;
        controller.abort();
      }
    },
    abortSignal: controller.signal,
  };

  const generator = executeAgentFlow(input);
  const events = await collectSSEEvents(generator);
  return { events, abortFired, userWriteRan };
}

// ---------------------------------------------------------------------------
// C6 — agent edit_html vs 用户 edit_html 同一节点并发
// ---------------------------------------------------------------------------

describe("C6: agent 写 vs 用户写同一节点并发不崩+可回退", () => {
  let ctx: TestContext;
  let testDir: string;
  let git: GitStateService;

  beforeEach(async () => {
    testDir = createTestDir();
    ctx = new TestContext(testDir);
    git = new GitStateService(testDir);
    await ctx.initUser("user1", [
      { id: "math", label: "数学" },
      { id: "chinese", label: "语文" },
    ]);
    // 创建带 HTML 的节点 math-fraction，供 agent / 用户并发编辑
    await ctx.mapService.addNode("user1", "math", {
      id: "math-fraction",
      label: "分数",
      parent: "math",
      status: "unvisited",
      children: [],
      relations: [],
      level: "general",
      tags: [],
    });
    const nodeDir = path.join(testDir, "user1", "nodes", "math-fraction");
    await fse.ensureDir(nodeDir);
    await fse.writeFile(
      path.join(nodeDir, "math-fraction.html"),
      "<html><body><h1>分数</h1><p>原始内容</p></body></html>",
    );
    // baseline 快照（含 math-fraction + HTML）
    await git.ensureRepo("user1");
    await git.autoCommit("user1", "baseline: 含 math-fraction 节点 + HTML");
  });

  afterEach(async () => {
    await cleanupTestDir(testDir);
  });

  it("agent edit_html 与用户 edit_html 并发：generator 正常结束（done），不抛未捕获异常", async () => {
    const head = await git.getHeadCommit("user1");

    // agent 通过 edit_html 把"原始内容"替换成大段 x
    const agentHtml = "<div>" + "x".repeat(5000) + "</div>";

    const { events, abortFired, userWriteRan } = await expectNoCrash(() =>
      runAgentFlowConcurrentWrite(
        ctx,
        "user1",
        "帮我修改分数页面",
        {
          multiRound: [
            {
              toolCalls: [{
                toolName: "edit_html",
                args: {
                  node_id: "math-fraction",
                  old_string: "原始内容",
                  new_string: agentHtml,
                },
              }],
            },
            { text: "好的，已修改" },
          ],
        },
        "math-fraction",
        testDir,
        // 用户并发写同一 HTML 文件（模拟用户手动编辑保存）
        async () => {
          await ctx.mapService.addHtmlFile(
            "user1",
            "math-fraction",
            "math-fraction.html",
            "<html><body><h1>分数</h1><p>用户手动编辑的内容</p></body></html>",
          );
        },
      ),
    );

    // abort 在 edit_html 执行后触发（onWriteTool 回调）
    assert.ok(abortFired, "abort 应在 edit_html 执行后触发");
    // 用户并发写执行了
    assert.ok(userWriteRan, "用户并发写应在 onWriteTool 回调里执行");

    // generator 正常结束：有 done 事件，不卡死
    const doneEvent = findEvent(events, "done") as SSEEvent | undefined;
    assert.ok(doneEvent, `应有 done 事件，实际: ${events.map((e) => e.type).join(", ")}`);

    // abort 后应有 error(timeout) 事件（AI SDK 注入 abort part → agent-flow yield error）
    const errorEvent = findEvent(events, "error") as SSEEvent | undefined;
    assert.ok(errorEvent, "abort 后应有 error 事件");

    // 一方丢失可接受——不断言哪个写赢，只断言 HTML 文件存在（不崩）
    const htmlPath = path.join(testDir, "user1", "nodes", "math-fraction", "math-fraction.html");
    assert.ok(await fse.pathExists(htmlPath), "HTML 文件应存在（无论哪方写赢）");

    // 显式提交混乱态（模拟 routes 层 autoCommitIfAvailable），让回退有 target
    await git.autoCommit("user1", "chaos: agent+用户并发写 HTML");

    // 回退到 baseline——不崩
    await expectNoCrash(() => git.revertToCommit("user1", head.fullHash));

    // 回退后树一致
    const after = await assertTreeConsistent("user1", ctx.mapService);
    assert.ok(after.ok, "回退后树不一致: " + after.errors.join("; "));
  });

  it("并发写后回退：HTML 恢复到 baseline 内容（一方丢失被回退清除）", async () => {
    const head = await git.getHeadCommit("user1");
    const htmlPath = path.join(testDir, "user1", "nodes", "math-fraction", "math-fraction.html");

    await runAgentFlowConcurrentWrite(
      ctx,
      "user1",
      "帮我修改分数页面",
      {
        multiRound: [
          {
            toolCalls: [{
              toolName: "edit_html",
              args: {
                node_id: "math-fraction",
                old_string: "原始内容",
                new_string: "<div>" + "y".repeat(5000) + "</div>",
              },
            }],
          },
          { text: "好的" },
        ],
      },
      "math-fraction",
      testDir,
      async () => {
        await ctx.mapService.addHtmlFile(
          "user1",
          "math-fraction",
          "math-fraction.html",
          "<html><body><p>用户覆盖内容</p></body></html>",
        );
      },
    );

    await git.autoCommit("user1", "chaos: 并发写 HTML 半成品");
    await git.revertToCommit("user1", head.fullHash);

    // 回退后 HTML 应恢复到 baseline 内容（无论并发时哪方写赢）
    const content = await fse.readFile(htmlPath, "utf-8");
    assert.ok(content.includes("原始内容"), "回退后 HTML 应恢复到 baseline 内容");
  });

  it("agent update_node 与用户 update_node 并发改 node.json：不崩 + 回退后树一致", async () => {
    const head = await git.getHeadCommit("user1");

    // agent 通过 update_node 改 label + 写 HTML
    const { events, abortFired, userWriteRan } = await expectNoCrash(() =>
      runAgentFlowConcurrentWrite(
        ctx,
        "user1",
        "更新分数节点的名称和页面",
        {
          multiRound: [
            {
              toolCalls: [{
                toolName: "update_node",
                args: {
                  node_id: "math-fraction",
                  label: "分数（agent 改）",
                  html: "<h1>agent 写的页面</h1>",
                },
              }],
            },
            { text: "好的，已更新" },
          ],
        },
        "math-fraction",
        testDir,
        // 用户并发改同一节点的 label（模拟用户手动编辑 node.json 字段保存）
        async () => {
          const node = await ctx.mapService.readNode("user1", "math-fraction");
          node.label = "分数（用户改）";
          await ctx.mapService.writeNode("user1", node);
        },
      ),
    );

    assert.ok(abortFired, "abort 应在 update_node 执行后触发");
    assert.ok(userWriteRan, "用户并发写应在 onWriteTool 回调里执行");

    const doneEvent = findEvent(events, "done");
    assert.ok(doneEvent, "应有 done 事件");

    // 一方丢失可接受——不断言 label 是哪个值，只断言 node.json 可读（不崩）
    const node = await ctx.mapService.readNode("user1", "math-fraction");
    assert.ok(node.label.includes("分数"), `label 应含"分数"（无论哪方写赢），实际: ${node.label}`);

    await git.autoCommit("user1", "chaos: agent+用户并发 update_node");
    await expectNoCrash(() => git.revertToCommit("user1", head.fullHash));

    const after = await assertTreeConsistent("user1", ctx.mapService);
    assert.ok(after.ok, "回退后树不一致: " + after.errors.join("; "));

    // 回退后 label 恢复到 baseline
    const restoredNode = await ctx.mapService.readNode("user1", "math-fraction");
    assert.equal(restoredNode.label, "分数", "回退后 label 应恢复到 baseline");
  });
});
