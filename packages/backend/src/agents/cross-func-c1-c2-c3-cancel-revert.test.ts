/**
 * C1 / C2 / C3 — cancel 时序下不崩溃 + 可回退（INV-4a / INV-4b）
 *
 * 守护不变式：
 *  - INV-4a：cancel/abort 时序下程序不崩溃——不抛未捕获异常、不卡死、不留死状态
 *  - INV-4b：cancel 造成的半成品/损坏数据存在与否都行（被接受），但回退到最近
 *    Git 快照后得到**结构一致**的树（parent↔children 双向一致、无孤儿、root 唯一）
 *
 * 设计原则（来自旬飞，必须遵守）：
 *  并发/cancel 造成的半成品和数据不一致是**被接受的**，Git 快照兜底。本测试守护：
 *    1. 程序不崩溃
 *    2. 快照可回退——混乱后回退到最近快照得一致树
 *  **不守护**"cancel 下数据始终一致"。走 mock，不进 test-real，不用真实 LLM。
 *
 * abort 时机实现说明（已核对 agent-flow.ts）：
 *  agent-flow 的 abort 检测在 fullStream 循环里（line 640-665）：AI SDK 的 streamText
 *  在 abortSignal 触发时于 fullStream 注入 `abort` part → agent-flow yield error(timeout)
 *  + done(error:true) 并 return（"exit early without saving"）。
 *  "工具执行中途 abort" 的实际时序是：
 *    第一轮 LLM 流式返回 toolCalls → AI SDK 执行工具 → onStepFinish 触发
 *    onWriteTool 回调 → 在回调里 controller.abort() → 第二轮 LLM 流式调用时
 *    AI SDK 检测到 signal aborted → fullStream 注入 abort part → agent-flow 提前退出。
 *  半成品 = 第一轮工具已执行的写入（create_node/addNode、edit_html 写 HTML、
 *  delete_node/moveToTrash）。这些半成品在 abort 后留在磁盘上（可接受）。
 *
 *  本测试用 onWriteTool 回调实现"中途 abort"（工具执行完 → abort → 下一轮检测）。
 *  这是能精确控制的最近似真实时序的方式。pre-abort（已 abort 的 signal）在
 *  agent-flow.test.ts:540 已覆盖，这里不重复。
 *
 * 回退路径说明（同 C9/C10，见 cross-func-c9-c10-snapshot-revert.test.ts 文件头注释）：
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
import type { MapRoot, KnowledgeNode } from "@knowledge-world/shared";

// ---------------------------------------------------------------------------
// helpers（从 C9/C10 复制，避免改既有测试文件）
// ---------------------------------------------------------------------------

interface TreeConsistencyResult {
  ok: boolean;
  errors: string[];
}

/**
 * 校验树结构一致性：parent↔children 双向一致、children 无重复、root 唯一、无孤儿。
 * 实现同 cross-func-c9-c10-snapshot-revert.test.ts 的 assertTreeConsistent。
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

/**
 * 运行带 abortSignal 的 agent-flow（TestContext.runAgentFlow 不支持传 abortSignal，
 * 所以直接调 executeAgentFlow）。在 onWriteTool 回调里触发 abort。
 */
async function runAgentFlowWithAbort(
  ctx: TestContext,
  userId: string,
  userMessage: string,
  mockResponse: MockLLMResponseForAbort,
  selectedNodeId: string | null,
  dataDir: string,
): Promise<{ events: SSEEvent[]; abortFired: boolean }> {
  const index = await ctx.chatService.readIndex(userId);
  if (!index.active_session_id) {
    await ctx.chatService.createSession(userId);
  }
  const currentIndex = await ctx.chatService.readIndex(userId);
  const sessionId = currentIndex.active_session_id;

  const controller = new AbortController();
  let abortFired = false;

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
      // 第一个写工具执行完后触发 abort——下一轮 LLM 流式调用时
      // AI SDK 检测到 signal aborted → fullStream 注入 abort part → agent-flow 提前退出
      if (!abortFired) {
        abortFired = true;
        controller.abort();
      }
    },
    abortSignal: controller.signal,
  };

  const generator = executeAgentFlow(input);
  const events = await collectSSEEvents(generator);
  return { events, abortFired };
}

// re-export type to avoid importing from mock-llm (keeps the helper self-contained)
type MockLLMResponseForAbort = Parameters<typeof createMockModel>[0];

// ---------------------------------------------------------------------------
// C1 — create_node 中途 cancel
// ---------------------------------------------------------------------------

describe("C1: create_node 中途 cancel → 不崩 + 回退后树一致 (INV-4a/4b)", () => {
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
    // baseline 快照
    await git.ensureRepo("user1");
    await git.autoCommit("user1", "baseline: 两个 subject");
  });

  afterEach(async () => {
    await cleanupTestDir(testDir);
  });

  it("agent 正在 create_node 时 cancel：generator 正常结束（done），不卡死", async () => {
    const head = await git.getHeadCommit("user1");

    // multiRound: 第一轮 create_node，第二轮 text（abort 会在第二轮 doStream 时生效）
    const { events, abortFired } = await expectNoCrash(() =>
      runAgentFlowWithAbort(
        ctx,
        "user1",
        "我想学分数",
        {
          multiRound: [
            {
              toolCalls: [{
                toolName: "create_node",
                args: { node_id: "math-fraction", node_label: "分数", parent_id: "math" },
              }],
            },
            { text: "好的，我来帮你创建分数节点！" },
          ],
        },
        "math",
        testDir,
      ),
    );

    // abort 在 onWriteTool 里触发了（证明 create_node 执行完才 abort）
    assert.ok(abortFired, "abort 应在 create_node 执行后触发（onWriteTool 回调）");

    // generator 正常结束：有 done 事件，不卡死
    const doneEvent = findEvent(events, "done") as SSEEvent | undefined;
    assert.ok(doneEvent, `应有 done 事件，实际: ${events.map(e => e.type).join(", ")}`);

    // abort 后应有 error(timeout) 事件（AI SDK 注入 abort part → agent-flow yield error）
    const errorEvent = findEvent(events, "error") as SSEEvent | undefined;
    assert.ok(errorEvent, "abort 后应有 error 事件");

    // 半成品 math-fraction 可能存在也可能不存在（取决于 create_node 是否在 abort 前完成写入）
    // —— 不断言一致性，只断言程序不崩

    // 显式提交混乱态（模拟 routes 层 autoCommitIfAvailable），让回退有 target
    await git.autoCommit("user1", "chaos: create_node 半成品");

    // 回退到 baseline——不崩
    await expectNoCrash(() => git.revertToCommit("user1", head.fullHash));

    // 回退后树一致
    const after = await assertTreeConsistent("user1", ctx.mapService);
    assert.ok(after.ok, "回退后树不一致: " + after.errors.join("; "));
  });

  it("cancel 后半成品节点被回退清除（若存在）", async () => {
    const head = await git.getHeadCommit("user1");

    await runAgentFlowWithAbort(
      ctx,
      "user1",
      "我想学分数",
      {
        multiRound: [
          {
            toolCalls: [{
              toolName: "create_node",
              args: { node_id: "math-fraction", node_label: "分数", parent_id: "math" },
            }],
          },
          { text: "好的" },
        ],
      },
      "math",
      testDir,
    );

    await git.autoCommit("user1", "chaos: create_node 半成品");
    await git.revertToCommit("user1", head.fullHash);

    const fullMap = await ctx.mapService.readFullMap("user1");
    // 回退后 math-fraction 应不存在（baseline 没有它）
    assert.ok(!fullMap.nodes["math-fraction"], "回退后半成品节点应被清除");
  });
});

// ---------------------------------------------------------------------------
// C2 — edit_html 大文件中途 cancel
// ---------------------------------------------------------------------------

describe("C2: edit_html 大文件中途 cancel → 不崩 + 回退后树一致 (INV-4a/4b)", () => {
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
    // 先创建一个带 HTML 的节点供 edit_html 编辑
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
    // 写一个初始 HTML 文件
    const nodeDir = path.join(testDir, "user1", "nodes", "math-fraction");
    await fse.ensureDir(nodeDir);
    await fse.writeFile(
      path.join(nodeDir, "math-fraction.html"),
      "<html><body><h1>分数</h1><p>原始内容</p></body></html>",
    );
    // baseline 快照（含 math-fraction + HTML）
    await git.ensureRepo("user1");
    await git.autoCommit("user1", "baseline: 含 math-fraction 节点");
  });

  afterEach(async () => {
    await cleanupTestDir(testDir);
  });

  it("agent 正在 edit_html 时 cancel：generator 正常结束，HTML 可能损坏但不崩", async () => {
    const head = await git.getHeadCommit("user1");

    // 大 HTML content（模拟大文件编辑）
    const largeHtml = "<div>" + "x".repeat(5000) + "</div>";

    const { events, abortFired } = await expectNoCrash(() =>
      runAgentFlowWithAbort(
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
                  new_string: largeHtml,
                },
              }],
            },
            { text: "好的，已修改" },
          ],
        },
        "math-fraction",
        testDir,
      ),
    );

    // abort 在 edit_html 执行后触发
    assert.ok(abortFired, "abort 应在 edit_html 执行后触发");

    // generator 正常结束
    const doneEvent = findEvent(events, "done");
    assert.ok(doneEvent, "应有 done 事件");

    // HTML 可能已损坏（edit_html 写了一半），不断言 HTML 内容一致性

    // 显式提交混乱态，回退
    await git.autoCommit("user1", "chaos: edit_html 半成品");
    await expectNoCrash(() => git.revertToCommit("user1", head.fullHash));

    // 回退后树一致
    const after = await assertTreeConsistent("user1", ctx.mapService);
    assert.ok(after.ok, "回退后树不一致: " + after.errors.join("; "));
  });

  it("cancel 后损坏的 HTML 被回退恢复到 baseline 内容", async () => {
    const head = await git.getHeadCommit("user1");
    const htmlPath = path.join(testDir, "user1", "nodes", "math-fraction", "math-fraction.html");

    await runAgentFlowWithAbort(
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
    );

    await git.autoCommit("user1", "chaos: edit_html 半成品");
    await git.revertToCommit("user1", head.fullHash);

    // 回退后 HTML 应恢复到 baseline 内容
    const content = await fse.readFile(htmlPath, "utf-8");
    assert.ok(content.includes("原始内容"), "回退后 HTML 应恢复到 baseline 内容");
  });
});

// ---------------------------------------------------------------------------
// C3 — 双重删除（agent delete_node + 并发 batchPermanentDelete）
// ---------------------------------------------------------------------------

describe("C3: 双重删除同一节点 → 不抛未捕获异常 + 回退后树一致 (INV-4a/4b)", () => {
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
    // 加一个叶子节点供删除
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
    await git.ensureRepo("user1");
    await git.autoCommit("user1", "baseline: 含 math-fraction 叶子节点");
  });

  afterEach(async () => {
    await cleanupTestDir(testDir);
  });

  it("agent delete_node 与 batchPermanentDelete 并发：不抛未捕获异常，generator 正常结束", async () => {
    const head = await git.getHeadCommit("user1");

    // 在 delete_node 工具执行前/后，用 mapService.batchPermanentDelete 也删同一节点
    // 模拟"用户同时也在删同一节点"的并发场景。
    // 实现：onWriteTool 回调里（delete_node 执行完后）调 batchPermanentDelete。
    // 此时 delete_node 已把节点 moveToTrash（移到 _trash/），batchPermanentDelete
    // 再删时 _trash 里可能已无该节点 → 返回 0，不抛异常。
    let concurrentDeleteRan = false;
    let concurrentDeleteError: Error | null = null;

    const index = await ctx.chatService.readIndex("user1");
    if (!index.active_session_id) {
      await ctx.chatService.createSession("user1");
    }
    const currentIndex = await ctx.chatService.readIndex("user1");
    const sessionId = currentIndex.active_session_id;

    const controller = new AbortController();
    let abortFired = false;

    const model = createMockModel({
      multiRound: [
        {
          toolCalls: [{
            toolName: "delete_node",
            args: { node_id: "math-fraction" },
          }],
        },
        { text: "好的，已删除" },
      ],
    });

    const input: AgentFlowInput = {
      userId: "user1",
      userMessage: "删除分数节点",
      selectedNodeId: "math",
      dataDir: testDir,
      llmConfig: VALID_LLM_CONFIG,
      modelOverride: model as unknown as AgentFlowInput["modelOverride"],
      sessionId,
      onWriteTool: () => {
        // delete_node 执行完后，并发再删一次（模拟用户同时操作）
        try {
          // batchPermanentDelete 对已 moveToTrash 的节点：_trash 里找得到就删，
          // 找不到就跳过。双重删除任一路径都不应抛异常。
          ctx.mapService.batchPermanentDelete("user1", ["math-fraction"]).catch((e: unknown) => {
            concurrentDeleteError = e instanceof Error ? e : new Error(String(e));
          });
          concurrentDeleteRan = true;
        } catch (e) {
          concurrentDeleteError = e instanceof Error ? e : new Error(String(e));
        }
        if (!abortFired) {
          abortFired = true;
          controller.abort();
        }
      },
      abortSignal: controller.signal,
    };

    const events = await expectNoCrash(async () => {
      const generator = executeAgentFlow(input);
      return collectSSEEvents(generator);
    });

    // 并发删除分支执行了
    assert.ok(concurrentDeleteRan, "并发 batchPermanentDelete 应被调用");
    // 并发删除不应抛未捕获异常（allow settling）
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(concurrentDeleteError, null, `并发删除不应抛异常: ${concurrentDeleteError?.message}`);

    // generator 正常结束
    const doneEvent = findEvent(events, "done");
    assert.ok(doneEvent, "应有 done 事件");

    // 显式提交混乱态，回退
    await git.autoCommit("user1", "chaos: 双重删除半成品");
    await expectNoCrash(() => git.revertToCommit("user1", head.fullHash));

    // 回退后树一致
    const after = await assertTreeConsistent("user1", ctx.mapService);
    assert.ok(after.ok, "回退后树不一致: " + after.errors.join("; "));
  });

  it("双重删除后回退：math-fraction 恢复到 baseline", async () => {
    const head = await git.getHeadCommit("user1");

    // 先用 batchPermanentDelete 删一次（模拟用户先删）
    await ctx.mapService.batchPermanentDelete("user1", ["math-fraction"]);
    // 再让 agent delete_node 删同一节点（已不存在 → 工具返回 error display，不抛异常）
    const index = await ctx.chatService.readIndex("user1");
    if (!index.active_session_id) {
      await ctx.chatService.createSession("user1");
    }
    const currentIndex = await ctx.chatService.readIndex("user1");
    const sessionId = currentIndex.active_session_id;

    const model = createMockModel({
      multiRound: [
        {
          toolCalls: [{
            toolName: "delete_node",
            args: { node_id: "math-fraction" },
          }],
        },
        { text: "好的" },
      ],
    });

    const input: AgentFlowInput = {
      userId: "user1",
      userMessage: "删除分数节点",
      selectedNodeId: "math",
      dataDir: testDir,
      llmConfig: VALID_LLM_CONFIG,
      modelOverride: model as unknown as AgentFlowInput["modelOverride"],
      sessionId,
    };

    const events = await expectNoCrash(async () => {
      const generator = executeAgentFlow(input);
      return collectSSEEvents(generator);
    });

    // generator 正常结束（delete_node 对不存在的节点返回 error display，不崩）
    const doneEvent = findEvent(events, "done");
    assert.ok(doneEvent, "双重删除后应有 done 事件");

    await git.autoCommit("user1", "chaos: 双重删除半成品");
    await git.revertToCommit("user1", head.fullHash);

    const after = await assertTreeConsistent("user1", ctx.mapService);
    assert.ok(after.ok, "回退后树不一致: " + after.errors.join("; "));

    const fullMap = await ctx.mapService.readFullMap("user1");
    assert.ok(fullMap.nodes["math-fraction"], "回退后 math-fraction 应恢复");
  });
});
