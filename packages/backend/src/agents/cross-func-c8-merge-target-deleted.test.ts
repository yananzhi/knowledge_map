/**
 * C8 — agent merge_nodes 进行中，用户删除被合并节点
 *
 * 守护不变式：
 *  - INV-4a：操作对象消失时程序不崩溃——不抛未捕获异常、不卡死
 *  - INV-4b：半成品/数据不一致（被接受），但回退到最近 Git 快照后得到**结构一致**的树
 *
 * 设计原则（来自旬飞，必须遵守）：
 *  并发/cancel 造成的半成品和数据不一致是**被接受的**，Git 快照兜底。本测试守护：
 *    1. 程序不崩溃
 *    2. 快照可回退——混乱后回退到最近快照得一致树
 *  **不守护**"并发下数据始终一致"、**不守护**"merge 与删除哪一方先赢"。走 mock，不进 test-real。
 *
 * merge_nodes 工具语义（已核对 tools.ts:2403-2537）：
 *  参数：node_ids（2-5 个兄弟节点 ID）、merged_node_id（合并产物新 ID）、
 *        merged_node_label、可选 html / html_filename。
 *  执行流程：
 *    1. 校验 merged_node_id 格式
 *    2. 循环 readNode 每个 node_ids —— 任一不存在 → catch → 返回 {success:false, display:"源节点「X」不存在"}
 *    3. 校验同父、查重 merged_node_id 不存在
 *    4. addNode 合并产物、copy HTML、reparent 子节点
 *    5. moveToTrash 每个源节点
 *    6. 全程外层 try/catch 兜底：任何未捕获异常 → 返回 {success:false, display:"合并节点失败: ..."}
 *  所以源节点/合并产物消失时，工具返回 error display（不崩），是预期行为。
 *  若抛未捕获异常则是 bug（用 BUG: 标记）。
 *
 * "用户删除被合并节点"模拟说明（同 C6/C7）：
 *  真实场景下用户通过 routes 层调 mapService.batchPermanentDelete（绕过回收站的永久删除）
 *  或 deleteNode（先 moveToTrash 再 permanentDelete）。测试用 onWriteTool 回调
 *  （agent 写工具执行**完后**立即触发）同步调 mapService.batchPermanentDelete 删节点，
 *  覆盖"agent merge 完后用户立即删被合并节点 + abort"的半重叠场景。
 *  变体 B 模拟"用户先删 → agent merge 查重命中"（不 abort，让流走完验证 error 路径）。
 *
 *  变体覆盖：
 *    - 变体 A：agent merge 完成后，用户删源节点 math-fraction（被合并方）+ abort
 *    - 变体 B：用户先删源节点 math-fraction → agent merge 查重 readNode 抛 → 返回 error
 *    - 变体 C：agent merge 完成后，用户删合并产物 math-fraction-ops + abort
 *
 * 回退路径说明（同 C1/C2/C3/C6/C7）：
 *  restoreSnapshot 在 targetCommitHash === HEAD 时 no-op（不清理工作区未提交更改）。
 *  所以本测试在并发后**显式 autoCommit** 混乱态（模拟 routes 层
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
// helpers（从 C6/C7 复制，避免改既有测试文件）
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
 * 运行带 abortSignal 的 agent-flow。在 onWriteTool 回调里触发并发用户删除 + abort。
 * onUserDelete 回调在 agent 写工具执行完后被调用，模拟"用户同时删除被合并节点"。
 */
async function runAgentFlowConcurrentDelete(
  ctx: TestContext,
  userId: string,
  userMessage: string,
  mockResponse: MockLLMResponseForAbort,
  selectedNodeId: string | null,
  dataDir: string,
  onUserDelete: () => void | Promise<void>,
): Promise<{ events: SSEEvent[]; abortFired: boolean; userDeleteRan: boolean }> {
  const index = await ctx.chatService.readIndex(userId);
  if (!index.active_session_id) {
    await ctx.chatService.createSession(userId);
  }
  const currentIndex = await ctx.chatService.readIndex(userId);
  const sessionId = currentIndex.active_session_id;

  const controller = new AbortController();
  let abortFired = false;
  let userDeleteRan = false;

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
      // agent merge_nodes 执行完后，模拟用户同时删除被合并节点（并发删除）。
      // 然后_abort，下一轮 LLM 流式调用时检测到 signal aborted → agent-flow 提前退出。
      if (!userDeleteRan) {
        userDeleteRan = true;
        try {
          void onUserDelete();
        } catch (err) {
          // 用户删除抛异常也算"并发冲突被接受"——记录但不让测试崩
          // （真实 routes 层会 catch 返回 4xx/5xx，不让进程崩）
          logWarn("c8-test: concurrent user delete threw (accepted)", { err: err instanceof Error ? err.message : String(err) });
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
  return { events, abortFired, userDeleteRan };
}

/**
 * 运行 agent-flow（不 abort），用于"用户先删→agent merge 查重命中返回 error"的变体。
 * 让 agent 流正常走完，验证 merge_nodes 查重失败路径不崩。
 */
async function runAgentFlowNoAbort(
  ctx: TestContext,
  userId: string,
  userMessage: string,
  mockResponse: MockLLMResponseForAbort,
  selectedNodeId: string | null,
  dataDir: string,
): Promise<{ events: SSEEvent[] }> {
  const index = await ctx.chatService.readIndex(userId);
  if (!index.active_session_id) {
    await ctx.chatService.createSession(userId);
  }
  const currentIndex = await ctx.chatService.readIndex(userId);
  const sessionId = currentIndex.active_session_id;

  const model = createMockModel(mockResponse);
  const input: AgentFlowInput = {
    userId,
    userMessage,
    selectedNodeId,
    dataDir,
    llmConfig: VALID_LLM_CONFIG,
    modelOverride: model as unknown as AgentFlowInput["modelOverride"],
    sessionId,
  };

  const generator = executeAgentFlow(input);
  const events = await collectSSEEvents(generator);
  return { events };
}

/** 构造一个最小 KnowledgeNode，供 mapService.addNode 使用。 */
function makeNodeInput(id: string, parent: string, label: string) {
  return {
    id,
    label,
    parent,
    status: "unvisited" as const,
    children: [],
    relations: [],
    level: "general" as const,
    tags: [],
  };
}

// ---------------------------------------------------------------------------
// C8 — agent merge_nodes 进行中，用户删除被合并节点
// ---------------------------------------------------------------------------

describe("C8: agent merge_nodes vs 用户删除被合并节点 → 不崩 + 可回退 (INV-4a/4b)", () => {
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
    // 在 math 下建两个兄弟节点，供 merge_nodes 合并
    await ctx.mapService.addNode("user1", "math", makeNodeInput("math-fraction", "math", "分数"));
    await ctx.mapService.addNode("user1", "math", makeNodeInput("math-decimal", "math", "小数"));
    // baseline 快照（含 math-fraction / math-decimal）
    await git.ensureRepo("user1");
    await git.autoCommit("user1", "baseline: 含 math-fraction + math-decimal 节点");
  });

  afterEach(async () => {
    await cleanupTestDir(testDir);
  });

  // -------------------------------------------------------------------------
  // 变体 A：agent merge 完成后，用户删源节点 math-fraction（被合并方）+ abort
  // 时序：agent merge 把 [math-fraction, math-decimal] → math-fraction-ops
  //       → onWriteTool 触发 → 用户 batchPermanentDelete math-fraction → abort
  // 注：merge_nodes 已把 math-fraction moveToTrash，batchPermanentDelete 删的是
  //     nodes/math-fraction 目录（merge 后已不存在）→ no-op，但不应崩。
  //     这覆盖"操作对象消失——可接受"。
  // -------------------------------------------------------------------------
  it("变体A: agent merge 完成后用户删源节点 math-fraction + abort：generator 正常结束，不崩", async () => {
    const head = await git.getHeadCommit("user1");

    const { events, abortFired, userDeleteRan } = await expectNoCrash(() =>
      runAgentFlowConcurrentDelete(
        ctx,
        "user1",
        "帮我把分数和小数合并成一个节点",
        {
          multiRound: [
            {
              toolCalls: [{
                toolName: "merge_nodes",
                args: {
                  node_ids: ["math-fraction", "math-decimal"],
                  merged_node_id: "math-fraction-ops",
                  merged_node_label: "分数与小数",
                },
              }],
            },
            { text: "好的，已合并" },
          ],
        },
        "math",
        testDir,
        // 用户并发删源节点 math-fraction（模拟用户同时删除被合并节点）
        async () => {
          await ctx.mapService.batchPermanentDelete("user1", ["math-fraction"]);
        },
      ),
    );

    assert.ok(abortFired, "abort 应在 merge_nodes 执行后触发");
    assert.ok(userDeleteRan, "用户并发删除应在 onWriteTool 回调里执行");

    // generator 正常结束：有 done 事件，不卡死
    const doneEvent = findEvent(events, "done") as SSEEvent | undefined;
    assert.ok(doneEvent, `应有 done 事件，实际: ${events.map((e) => e.type).join(", ")}`);

    // abort 后应有 error(timeout) 事件（AI SDK 注入 abort part → agent-flow yield error）
    const errorEvent = findEvent(events, "error") as SSEEvent | undefined;
    assert.ok(errorEvent, "abort 后应有 error 事件");

    // 操作对象消失可接受——不崩即可。merge 已完成则 math-fraction-ops 应存在；
    // 用户 batchPermanentDelete 删 math-fraction（已被 merge moveToTrash）是 no-op
    // 或删 trash 残留，不影响 nodes 目录。
    const fullMap = await ctx.mapService.readFullMap("user1");
    // merge 产物存在则树里有它；即便 merge 因某种原因未完成，也不应崩
    assert.ok(
      fullMap.nodes["math-fraction-ops"] || fullMap.nodes["math-fraction"],
      "merge 产物或源节点至少一个应存在（不崩即可）",
    );

    // 显式提交混乱态（模拟 routes 层 autoCommitIfAvailable），让回退有 target
    await git.autoCommit("user1", "chaos: agent merge + 用户并发删源节点");

    // 回退到 baseline——不崩
    await expectNoCrash(() => git.revertToCommit("user1", head.fullHash));

    // 回退后树一致
    const after = await assertTreeConsistent("user1", ctx.mapService);
    assert.ok(after.ok, "回退后树不一致: " + after.errors.join("; "));

    // 回退后 math-fraction / math-decimal 应恢复，math-fraction-ops 应不存在
    const afterMap = await ctx.mapService.readFullMap("user1");
    assert.ok(afterMap.nodes["math-fraction"], "回退后 math-fraction 应恢复");
    assert.ok(afterMap.nodes["math-decimal"], "回退后 math-decimal 应恢复");
    assert.ok(!afterMap.nodes["math-fraction-ops"], "回退后 math-fraction-ops 应被清除");
  });

  // -------------------------------------------------------------------------
  // 变体 B：用户先删源节点 math-fraction → agent merge 查重 readNode 抛 → 返回 error
  // 时序：用户先 batchPermanentDelete math-fraction → agent merge_nodes 循环
  //       readNode("math-fraction") 抛 → catch → 返回 {success:false, display:"源节点不存在"}
  //       不 abort，流走完，验证 error 路径不崩
  // -------------------------------------------------------------------------
  it("变体B: 用户先删源节点 math-fraction，agent merge 查重命中返回 error：generator 正常结束，不崩", async () => {
    const head = await git.getHeadCommit("user1");

    // 用户先删源节点 math-fraction（模拟用户先于 agent 操作）
    await ctx.mapService.batchPermanentDelete("user1", ["math-fraction"]);

    // agent 再 merge_nodes 含 math-fraction —— readNode 会抛，工具返回 success:false
    const { events } = await expectNoCrash(() =>
      runAgentFlowNoAbort(
        ctx,
        "user1",
        "帮我把分数和小数合并",
        {
          multiRound: [
            {
              toolCalls: [{
                toolName: "merge_nodes",
                args: {
                  node_ids: ["math-fraction", "math-decimal"],
                  merged_node_id: "math-fraction-ops",
                  merged_node_label: "分数与小数",
                },
              }],
            },
            { text: "好的" },
          ],
        },
        "math",
        testDir,
      ),
    );

    // generator 正常结束：有 done 事件（merge_nodes 返回 error display，不崩）
    const doneEvent = findEvent(events, "done") as SSEEvent | undefined;
    assert.ok(doneEvent, `应有 done 事件，实际: ${events.map((e) => e.type).join(", ")}`);

    // agent 查重命中 → 工具执行了（有 tool_call_end），结果是 error
    const toolCallEnds = events.filter((e) => e.type === "tool_call_end");
    assert.ok(toolCallEnds.length > 0, "应有 tool_call_end 事件（merge_nodes 执行了）");

    // 源节点 math-fraction 不应被恢复（用户删了，agent merge 失败没动它）
    const fullMap = await ctx.mapService.readFullMap("user1");
    assert.ok(!fullMap.nodes["math-fraction"], "math-fraction 应已被用户删除");
    // math-decimal 仍在（agent merge 失败，没动它）
    assert.ok(fullMap.nodes["math-decimal"], "math-decimal 应仍存在（merge 失败未动）");
    // 合并产物不应被创建（merge 在 readNode 阶段就失败了）
    assert.ok(!fullMap.nodes["math-fraction-ops"], "merge 失败不应创建合并产物");

    // 显式提交混乱态，回退
    await git.autoCommit("user1", "chaos: 用户先删源节点 + agent merge 查重失败");
    await expectNoCrash(() => git.revertToCommit("user1", head.fullHash));

    // 回退后树一致
    const after = await assertTreeConsistent("user1", ctx.mapService);
    assert.ok(after.ok, "回退后树不一致: " + after.errors.join("; "));

    // 回退后 math-fraction 应恢复（baseline 有它）
    const afterMap = await ctx.mapService.readFullMap("user1");
    assert.ok(afterMap.nodes["math-fraction"], "回退后 math-fraction 应恢复");
    assert.ok(afterMap.nodes["math-decimal"], "回退后 math-decimal 应恢复");
  });

  // -------------------------------------------------------------------------
  // 变体 C：agent merge 完成后，用户删合并产物 math-fraction-ops + abort
  // 时序：agent merge 把 [math-fraction, math-decimal] → math-fraction-ops
  //       → onWriteTool 触发 → 用户 batchPermanentDelete math-fraction-ops → abort
  // 用户删的是 merge 刚创建的合并产物，覆盖"删合并目标方"语义。
  // -------------------------------------------------------------------------
  it("变体C: agent merge 完成后用户删合并产物 math-fraction-ops + abort：generator 正常结束，不崩", async () => {
    const head = await git.getHeadCommit("user1");

    const { events, abortFired, userDeleteRan } = await expectNoCrash(() =>
      runAgentFlowConcurrentDelete(
        ctx,
        "user1",
        "帮我把分数和小数合并成一个节点",
        {
          multiRound: [
            {
              toolCalls: [{
                toolName: "merge_nodes",
                args: {
                  node_ids: ["math-fraction", "math-decimal"],
                  merged_node_id: "math-fraction-ops",
                  merged_node_label: "分数与小数",
                },
              }],
            },
            { text: "好的，已合并" },
          ],
        },
        "math",
        testDir,
        // 用户并发删合并产物 math-fraction-ops（模拟用户删除合并目标方）
        async () => {
          await ctx.mapService.batchPermanentDelete("user1", ["math-fraction-ops"]);
        },
      ),
    );

    assert.ok(abortFired, "abort 应在 merge_nodes 执行后触发");
    assert.ok(userDeleteRan, "用户并发删除应在 onWriteTool 回调里执行");

    const doneEvent = findEvent(events, "done") as SSEEvent | undefined;
    assert.ok(doneEvent, `应有 done 事件，实际: ${events.map((e) => e.type).join(", ")}`);

    const errorEvent = findEvent(events, "error") as SSEEvent | undefined;
    assert.ok(errorEvent, "abort 后应有 error 事件");

    // 操作对象消失可接受——不崩即可。merge 产物可能被用户删了，也可能 batchPermanentDelete
    // 在 merge 写完前/后有竞态，不断言其是否存在，只断言树可读不崩。
    await ctx.mapService.readFullMap("user1");

    // 显式提交混乱态，回退
    await git.autoCommit("user1", "chaos: agent merge + 用户并发删合并产物");
    await expectNoCrash(() => git.revertToCommit("user1", head.fullHash));

    // 回退后树一致
    const after = await assertTreeConsistent("user1", ctx.mapService);
    assert.ok(after.ok, "回退后树不一致: " + after.errors.join("; "));

    // 回退后 math-fraction / math-decimal 应恢复，math-fraction-ops 应不存在
    const afterMap = await ctx.mapService.readFullMap("user1");
    assert.ok(afterMap.nodes["math-fraction"], "回退后 math-fraction 应恢复");
    assert.ok(afterMap.nodes["math-decimal"], "回退后 math-decimal 应恢复");
    assert.ok(!afterMap.nodes["math-fraction-ops"], "回退后 math-fraction-ops 应被清除");
  });
});
