/**
 * C7 — agent create_node 与用户 addNode 并发产生 ID 冲突
 *
 * 守护不变式：
 *  - INV-4a：并发 ID 冲突时程序不崩溃——不抛未捕获异常、不卡死
 *  - INV-4b：撞后缀 / 一方失败（被接受），但回退到最近 Git 快照后得到**结构一致**的树
 *
 * 设计原则（来自旬飞，必须遵守）：
 *  并发/cancel 造成的半成品和数据不一致是**被接受的**，Git 快照兜底。本测试守护：
 *    1. 程序不崩溃
 *    2. 快照可回退——混乱后回退到最近快照得一致树
 *  **不守护**"并发下哪一方写赢"、**不守护**"撞后缀时哪一方拿到 ID"。走 mock，不进 test-real。
 *
 * 关键事实（已核对 tools.ts:1239-1316）：
 *  - agent create_node 工具：
 *      1. 校验 node_id 格式（isValidNodeId）
 *      2. 校验 parent 存在（readNode）
 *      3. **查重**（line 1272-1276）：readNode 成功 → 返回 {success:false, display:"节点「X」已存在"}
 *      4. 通过则 mapService.addNode 建节点
 *  - 用户 addNode（mapService.addNode）：**不查重**，直接 writeNode（覆盖同 ID 的 node.json）
 *
 *  所以并发 ID 冲突的可能结果（都可接受，不崩）：
 *    ① agent 查重时用户还没写 → agent 建节点 → 用户后写覆盖（撞后缀，一方丢失）
 *    ② agent 查重时用户已写 → agent 查重命中 → agent 返回 error（一方失败）
 *    ③ 用户写发生在 agent 查重与 agent addNode 之间 → agent addNode 覆盖用户的写
 *  三种时序都不应抛未捕获异常。
 *
 * "用户并发建同 ID"模拟说明（同 C6）：
 *  真实场景下用户通过 routes 层调 mapService.addNode。测试里用 onWriteTool 回调
 *  （agent 写工具执行**完后**立即触发）同步调 mapService.addNode 建同 ID 节点，
 *  覆盖"两路建同 ID 节点"的半重叠场景。withWriteLock 会串行化这两次写，不会真正
 *  并发修改文件，但能验证：agent 建完后用户再建同 ID、或用户先建同 ID agent 再查重，
 *  都不崩、回退后树一致。这是能在单测里精确控制的最接近真实时序的方式。
 *
 *  变体覆盖：
 *    - 变体 A：agent create_node "math-new" + 用户 addNode "math-new"（完全同 ID，
 *      agent 先建→用户覆盖；onWriteTool 在 agent create_node 完后触发）
 *    - 变体 B：用户先 addNode "math-new" → agent create_node "math-new"（agent 查重
 *      命中，返回 error；不 abort，让 agent 流正常走完，验证 error 路径不崩）
 *    - 变体 C：agent create_node "math-new" + 用户 addNode "math-new-b"（不同 ID，
 *      两路都成功，验证并发建不同 ID 也不崩）
 *
 * 回退路径说明（同 C1/C2/C3/C6）：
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
// helpers（从 C1/C6 复制，避免改既有测试文件）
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
 * 运行 agent-flow，在 onWriteTool 回调里触发并发用户 addNode + abort。
 * onUserWrite 回调在 agent 写工具执行完后被调用，模拟"用户同时也在建同 ID 节点"。
 */
async function runAgentFlowConcurrentCreate(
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
      // agent create_node 执行完后，模拟用户同时建同 ID 节点（并发 ID 冲突）。
      // mapService 的 withWriteLock 会串行化这次写与 agent 已完成的写，
      // 验证两次建同 ID 重叠不崩。然后 abort，下一轮 LLM 流式调用时检测到
      // signal aborted → agent-flow 提前退出。
      if (!userWriteRan) {
        userWriteRan = true;
        try {
          void onUserWrite();
        } catch (err) {
          // 用户写入抛异常也算"并发冲突被接受"——记录但不让测试崩
          // （真实 routes 层会 catch 返回 4xx/5xx，不让进程崩）
          logWarn("c7-test: concurrent user create threw (accepted)", { err: err instanceof Error ? err.message : String(err) });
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

/**
 * 运行 agent-flow（不 abort），用于"用户先建→agent 查重命中返回 error"的变体。
 * 让 agent 流正常走完，验证 create_node 查重失败路径不崩。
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
// C7 — agent create_node 与用户 addNode 并发 ID 冲突
// ---------------------------------------------------------------------------

describe("C7: agent create_node 与用户 addNode 并发 ID 冲突 → 不崩 + 可回退 (INV-4a/4b)", () => {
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
    await git.ensureRepo("user1");
    await git.autoCommit("user1", "baseline: 两个 subject");
  });

  afterEach(async () => {
    await cleanupTestDir(testDir);
  });

  // -------------------------------------------------------------------------
  // 变体 A：agent create_node "math-new" + 用户 addNode "math-new"（完全同 ID）
  // 时序：agent 先建 → onWriteTool 触发 → 用户覆盖同 ID → abort
  // -------------------------------------------------------------------------
  it("变体A: agent 建完 math-new 后用户 addNode 同 ID 覆盖 + abort：generator 正常结束，不崩", async () => {
    const head = await git.getHeadCommit("user1");

    const { events, abortFired, userWriteRan } = await expectNoCrash(() =>
      runAgentFlowConcurrentCreate(
        ctx,
        "user1",
        "帮我建一个分数节点",
        {
          multiRound: [
            {
              toolCalls: [{
                toolName: "create_node",
                args: { node_id: "math-new", node_label: "新节点", parent_id: "math" },
              }],
            },
            { text: "好的，已创建" },
          ],
        },
        "math",
        testDir,
        // 用户并发建同 ID 节点（模拟用户同时也在建 math-new）
        async () => {
          await ctx.mapService.addNode("user1", "math", makeNodeInput("math-new", "math", "用户建的新节点"));
        },
      ),
    );

    assert.ok(abortFired, "abort 应在 create_node 执行后触发");
    assert.ok(userWriteRan, "用户并发 addNode 应在 onWriteTool 回调里执行");

    // generator 正常结束：有 done 事件，不卡死
    const doneEvent = findEvent(events, "done") as SSEEvent | undefined;
    assert.ok(doneEvent, `应有 done 事件，实际: ${events.map((e) => e.type).join(", ")}`);

    // abort 后应有 error(timeout) 事件
    const errorEvent = findEvent(events, "error") as SSEEvent | undefined;
    assert.ok(errorEvent, "abort 后应有 error 事件");

    // 撞后缀 / 一方覆盖可接受——不断言哪个赢，只断言 node.json 可读（不崩）
    const node = await ctx.mapService.readNode("user1", "math-new");
    assert.ok(node.label.includes("新节点"), `label 应含"新节点"（无论哪方写赢），实际: ${node.label}`);

    // 显式提交混乱态（模拟 routes 层 autoCommitIfAvailable），让回退有 target
    await git.autoCommit("user1", "chaos: agent+用户并发建同 ID math-new");

    // 回退到 baseline——不崩
    await expectNoCrash(() => git.revertToCommit("user1", head.fullHash));

    // 回退后树一致
    const after = await assertTreeConsistent("user1", ctx.mapService);
    assert.ok(after.ok, "回退后树不一致: " + after.errors.join("; "));
  });

  // -------------------------------------------------------------------------
  // 变体 B：用户先 addNode "math-new" → agent create_node "math-new"（查重命中）
  // 时序：用户先建 → agent 查重 readNode 成功 → 返回 error（不 abort，流走完）
  // -------------------------------------------------------------------------
  it("变体B: 用户先建 math-new，agent create_node 查重命中返回 error：generator 正常结束，不崩", async () => {
    const head = await git.getHeadCommit("user1");

    // 用户先建 math-new（模拟用户先于 agent 操作）
    await ctx.mapService.addNode("user1", "math", makeNodeInput("math-new", "math", "用户先建的节点"));

    // agent 再 create_node 同 ID —— 查重会命中，工具返回 success:false
    const { events } = await expectNoCrash(() =>
      runAgentFlowNoAbort(
        ctx,
        "user1",
        "帮我建一个 math-new 节点",
        {
          multiRound: [
            {
              toolCalls: [{
                toolName: "create_node",
                args: { node_id: "math-new", node_label: "agent 建的", parent_id: "math" },
              }],
            },
            { text: "好的" },
          ],
        },
        "math",
        testDir,
      ),
    );

    // generator 正常结束：有 done 事件（create_node 返回 error display，不崩）
    const doneEvent = findEvent(events, "done") as SSEEvent | undefined;
    assert.ok(doneEvent, `应有 done 事件，实际: ${events.map((e) => e.type).join(", ")}`);

    // agent 查重命中 → 工具执行了（有 tool_call_end），结果是 error
    const toolCallEnds = events.filter((e) => e.type === "tool_call_end");
    assert.ok(toolCallEnds.length > 0, "应有 tool_call_end 事件（create_node 执行了）");

    // 节点仍存在（用户先建的，agent 没覆盖）
    const node = await ctx.mapService.readNode("user1", "math-new");
    assert.equal(node.label, "用户先建的节点", "agent 查重失败不应覆盖用户先建的节点");

    // 显式提交混乱态，回退
    await git.autoCommit("user1", "chaos: 用户先建 + agent 查重失败");
    await expectNoCrash(() => git.revertToCommit("user1", head.fullHash));

    // 回退后树一致
    const after = await assertTreeConsistent("user1", ctx.mapService);
    assert.ok(after.ok, "回退后树不一致: " + after.errors.join("; "));

    // 回退后 math-new 应不存在（baseline 没有它）
    const fullMap = await ctx.mapService.readFullMap("user1");
    assert.ok(!fullMap.nodes["math-new"], "回退后 math-new 应被清除");
  });

  // -------------------------------------------------------------------------
  // 变体 C：agent create_node "math-new" + 用户 addNode "math-new-b"（不同 ID）
  // 时序：agent 建 math-new → onWriteTool 触发 → 用户建 math-new-b → abort
  // 两路都成功，验证并发建不同 ID 也不崩
  // -------------------------------------------------------------------------
  it("变体C: agent 建 math-new + 用户建 math-new-b（不同 ID）：两路都成功，不崩 + 回退后树一致", async () => {
    const head = await git.getHeadCommit("user1");

    const { events, abortFired, userWriteRan } = await expectNoCrash(() =>
      runAgentFlowConcurrentCreate(
        ctx,
        "user1",
        "帮我建一个 math-new 节点",
        {
          multiRound: [
            {
              toolCalls: [{
                toolName: "create_node",
                args: { node_id: "math-new", node_label: "agent 新节点", parent_id: "math" },
              }],
            },
            { text: "好的" },
          ],
        },
        "math",
        testDir,
        // 用户并发建不同 ID 节点（不冲突，两路都成功）
        async () => {
          await ctx.mapService.addNode("user1", "math", makeNodeInput("math-new-b", "math", "用户新节点"));
        },
      ),
    );

    assert.ok(abortFired, "abort 应在 create_node 执行后触发");
    assert.ok(userWriteRan, "用户并发 addNode 应在 onWriteTool 回调里执行");

    const doneEvent = findEvent(events, "done") as SSEEvent | undefined;
    assert.ok(doneEvent, `应有 done 事件，实际: ${events.map((e) => e.type).join(", ")}`);

    // 两路都成功——两个节点都应存在（agent 建的 math-new 在 abort 前已写入；
    // 用户建的 math-new-b 在 onWriteTool 里同步写入）
    const fullMap = await ctx.mapService.readFullMap("user1");
    assert.ok(fullMap.nodes["math-new"], "math-new 应存在（agent 建的）");
    assert.ok(fullMap.nodes["math-new-b"], "math-new-b 应存在（用户建的）");

    // 显式提交混乱态，回退
    await git.autoCommit("user1", "chaos: agent+用户并发建不同 ID");
    await expectNoCrash(() => git.revertToCommit("user1", head.fullHash));

    // 回退后树一致
    const after = await assertTreeConsistent("user1", ctx.mapService);
    assert.ok(after.ok, "回退后树不一致: " + after.errors.join("; "));

    // 回退后两个新节点都应不存在（baseline 没有它们）
    const afterMap = await ctx.mapService.readFullMap("user1");
    assert.ok(!afterMap.nodes["math-new"], "回退后 math-new 应被清除");
    assert.ok(!afterMap.nodes["math-new-b"], "回退后 math-new-b 应被清除");
  });
});
