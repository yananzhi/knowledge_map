/**
 * D6 — agent 正在 edit_html / update_node 节点 A，同时导出节点 A 的子树
 *
 * 守护不变式：
 *  - INV-4a：导出与 agent 编辑并发时程序不崩溃——exportSubtree 不抛未捕获异常
 *  - INV-4b：导出读到半成品/不一致数据时，可被 Git 快照回退兜底
 *
 * 设计原则（来自旬飞，必须遵守）：
 *  并发造成的半成品/不一致**被接受**（Git 快照兜底）。本测试守护：
 *    1. 程序不崩溃（exportSubtree 不抛未捕获异常、agent generator 正常结束）
 *    2. 快照可回退——混乱后回退到最近快照得一致树
 *  **不守护**"导出读到的是完整一致数据"——读到半成品可接受。
 *
 * 关键代码事实（已核对 share-service.ts + map-service.ts）：
 *  - exportSubtree → readFullMap → packZip，全程**不在 withWriteLock 内**，
 *    可与 agent writeNode 真正并发读到半成品 JSON。
 *  - readFullMap.loadNode 有 try/catch（map-service.ts line 310-325）：
 *    读到半成品 node.json（JSON.parse 失败）时 logWarn + 跳过该节点，不抛。
 *  - packZip 读 node.json / html 文件时每个文件都有 try/catch（share-service.ts
 *    line 113-143）：不可读就 logWarn + continue，不抛。
 *  - 因此 exportSubtree 遇到半成品数据时**不会崩**，会跳过损坏文件返回一个
 *    （可能不含该节点的）zip。这是预期的容错机制——INV-4a 成立。
 *
 * 并发时序模拟说明（同 C6 范式）：
 *  onWriteTool 回调在 agent 写工具执行**完后**触发（agent-flow.ts line ~218-221）。
 *  此时 agent 写入已完成，导出读到的是完整数据。要在单测里精确复现"agent 写到一半
 *  时导出"的时序几乎不可能（writeNode 是同步 await 的）。因此本测试分两层：
 *
 *  1. **场景 A（agent 写完后导出）**：onWriteTool 里并发调 exportSubtree。验证
 *     导出不崩 + 返回 Buffer + agent 正常结束 + 回退后一致。此时导出读到的是
 *     agent 刚写完的完整数据，断言导出 zip 含目标节点（数据完整）。
 *  2. **场景 B（导出读到半成品 JSON）**：onWriteTool 里手动写一个**损坏的**
 *     node.json（模拟 agent writeNode 写到一半被中断，留下半截 JSON），然后
 *     调 exportSubtree。验证 exportSubtree 不崩（容错机制兜住）+ 返回 Buffer
 *     （可能不含损坏节点）+ 回退后一致。这直接守护"读到半成品不崩"。
 *
 * 回退路径说明（同 C1/C6）：
 *  restoreSnapshot 在 targetCommitHash === HEAD 时 no-op。所以显式 autoCommit
 *  混乱态后再回退到 baseline（HEAD ≠ target → 真正恢复）。
 */

import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fse from "fs-extra";
import path from "node:path";
import AdmZip from "adm-zip";
import { TestContext, createTestDir, cleanupTestDir } from "./test-context.js";
import { createMockModel } from "./mock-llm.js";
import { executeAgentFlow, type AgentFlowInput, type SSEEvent } from "./agent-flow.js";
import { collectSSEEvents, findEvent } from "./sse-helpers.js";
import { GitStateService } from "../services/git-state-service.js";
import { MapService } from "../services/map-service.js";
import { ShareService } from "../services/share-service.js";
import type { MapRoot, KnowledgeNode } from "@knowledge-world/shared";

// ---------------------------------------------------------------------------
// helpers（从 C6 复制，避免改既有测试文件）
// ---------------------------------------------------------------------------

interface TreeConsistencyResult {
  ok: boolean;
  errors: string[];
}

/**
 * 校验树结构一致性：parent↔children 双向一致、children 无重复、root 唯一、无孤儿。
 * 实现同 cross-func-c6-concurrent-write-same-node.test.ts 的 assertTreeConsistent。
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

type MockLLMResponseForExport = Parameters<typeof createMockModel>[0];

/**
 * 运行 agent-flow，在 onWriteTool 回调里触发并发导出。
 * 与 C6 的 runAgentFlowConcurrentWrite 不同：导出是只读操作，不 abort agent——
 * agent 应继续正常跑完。onExport 回调在 agent 写工具执行完后被调用。
 *
 * onExport 可返回一个 Promise<Buffer>（导出结果），用于断言。
 * 如果 onExport 抛异常，会被 catch 记录到 exportError，不让测试崩
 * （真实 routes 层会 catch 返回 4xx/5xx，不让进程崩）。
 */
async function runAgentFlowConcurrentExport(
  ctx: TestContext,
  userId: string,
  userMessage: string,
  mockResponse: MockLLMResponseForExport,
  selectedNodeId: string | null,
  dataDir: string,
  onExport: () => void | Promise<void>,
): Promise<{ events: SSEEvent[]; exportRan: boolean; exportError: Error | null }> {
  const index = await ctx.chatService.readIndex(userId);
  if (!index.active_session_id) {
    await ctx.chatService.createSession(userId);
  }
  const currentIndex = await ctx.chatService.readIndex(userId);
  const sessionId = currentIndex.active_session_id;

  let exportRan = false;
  let exportError: Error | null = null;
  let exportFinished: Promise<void> | undefined;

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
      // agent 写工具执行完后，模拟用户同时导出同一节点的子树。
      // exportSubtree 不在 withWriteLock 内，可与 agent 写入并发读到半成品。
      // 导出是只读操作，不 abort agent——agent 应继续正常跑完。
      if (!exportRan) {
        exportRan = true;
        // 导出同步执行；若抛异常记录下来但不让 agent-flow 崩
        // （真实 routes 层 catch 返回 4xx/5xx）
        exportFinished = (async () => {
          try {
            await onExport();
          } catch (e) {
            exportError = e as Error;
          }
        })();
      }
    },
  };

  const generator = executeAgentFlow(input);
  const events = await collectSSEEvents(generator);
  await exportFinished;
  return { events, exportRan, exportError };
}

// ---------------------------------------------------------------------------
// D6 — agent edit_html / update_node 节点 A 进行中，同时导出节点 A 的子树
// ---------------------------------------------------------------------------

describe("D6: agent 编辑节点时并发导出不崩+可回退", () => {
  let ctx: TestContext;
  let testDir: string;
  let git: GitStateService;
  let shareService: ShareService;

  beforeEach(async () => {
    testDir = createTestDir();
    ctx = new TestContext(testDir);
    git = new GitStateService(testDir);
    shareService = new ShareService(ctx.mapService);
    await ctx.initUser("user1", [
      { id: "math", label: "数学" },
      { id: "chinese", label: "语文" },
    ]);
    // 创建带 HTML 的节点 math-fraction，供 agent 编辑 / 导出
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

  it("agent edit_html 与 exportSubtree 并发：导出不崩 + 返回 Buffer + generator 正常结束", async () => {
    const head = await git.getHeadCommit("user1");

    // agent 通过 edit_html 把"原始内容"替换成大段 x
    const agentHtml = "<div>" + "x".repeat(5000) + "</div>";

    let exportedZip: Buffer | null = null;

    const { events, exportRan, exportError } = await expectNoCrash(() =>
      runAgentFlowConcurrentExport(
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
        // 并发导出 math-fraction 子树
        async () => {
          exportedZip = await shareService.exportSubtree("user1", "math-fraction");
        },
      ),
    );

    // 导出执行了
    assert.ok(exportRan, "导出应在 onWriteTool 回调里执行");
    // 导出不崩——exportError 应为 null（exportSubtree 有 try/catch 容错）
    assert.equal(exportError, null, `导出不应抛未捕获异常，实际: ${exportError?.message}`);
    // 导出返回 Buffer
    assert.ok(Buffer.isBuffer(exportedZip), "导出应返回 Buffer");

    // generator 正常结束：有 done 事件，不卡死
    const doneEvent = findEvent(events, "done");
    assert.ok(doneEvent, `应有 done 事件，实际: ${events.map((e) => e.type).join(", ")}`);

    // 导出的 zip 可被解析回（manifest + 至少 math-fraction 节点）
    // 此时 onWriteTool 在 edit_html 执行完后触发，agent 写入已完成，
    // 导出读到的是完整数据，断言 zip 含 math-fraction 节点。
    const zip = new AdmZip(exportedZip!);
    const manifestEntry = zip.getEntry("manifest.json");
    assert.ok(manifestEntry, "导出 zip 应含 manifest.json");
    const nodeJsonEntry = zip.getEntry("nodes/math-fraction/node.json");
    assert.ok(nodeJsonEntry, "导出 zip 应含 math-fraction/node.json");

    // 显式提交混乱态（模拟 routes 层 autoCommitIfAvailable），让回退有 target
    await git.autoCommit("user1", "chaos: agent edit_html + 并发导出");

    // 回退到 baseline——不崩
    await expectNoCrash(() => git.revertToCommit("user1", head.fullHash));

    // 回退后树一致
    const after = await assertTreeConsistent("user1", ctx.mapService);
    assert.ok(after.ok, "回退后树不一致: " + after.errors.join("; "));

    // 回退后 HTML 恢复到 baseline 内容
    const htmlPath = path.join(testDir, "user1", "nodes", "math-fraction", "math-fraction.html");
    const content = await fse.readFile(htmlPath, "utf-8");
    assert.ok(content.includes("原始内容"), "回退后 HTML 应恢复到 baseline 内容");
  });

  it("agent update_node 与 exportSubtree 并发：导出不崩 + 返回 Buffer + generator 正常结束", async () => {
    const head = await git.getHeadCommit("user1");

    let exportedZip: Buffer | null = null;

    const { events, exportRan, exportError } = await expectNoCrash(() =>
      runAgentFlowConcurrentExport(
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
        // 并发导出 math 子树（含 math-fraction）
        async () => {
          exportedZip = await shareService.exportSubtree("user1", "math");
        },
      ),
    );

    assert.ok(exportRan, "导出应在 onWriteTool 回调里执行");
    assert.equal(exportError, null, `导出不应抛未捕获异常，实际: ${exportError?.message}`);
    assert.ok(Buffer.isBuffer(exportedZip), "导出应返回 Buffer");

    const doneEvent = findEvent(events, "done");
    assert.ok(doneEvent, `应有 done 事件，实际: ${events.map((e) => e.type).join(", ")}`);

    // 导出 math 子树应含 math + math-fraction 节点
    const zip = new AdmZip(exportedZip!);
    assert.ok(zip.getEntry("manifest.json"), "导出 zip 应含 manifest.json");
    assert.ok(zip.getEntry("nodes/math/node.json"), "导出 zip 应含 math/node.json");

    await git.autoCommit("user1", "chaos: agent update_node + 并发导出");
    await expectNoCrash(() => git.revertToCommit("user1", head.fullHash));

    const after = await assertTreeConsistent("user1", ctx.mapService);
    assert.ok(after.ok, "回退后树不一致: " + after.errors.join("; "));

    // 回退后 label 恢复到 baseline
    const restoredNode = await ctx.mapService.readNode("user1", "math-fraction");
    assert.equal(restoredNode.label, "分数", "回退后 label 应恢复到 baseline");
  });

  it("导出读到半成品 node.json（模拟 agent 写到一半中断）：exportSubtree 不崩（可恢复 Error）", async () => {
    const head = await git.getHeadCommit("user1");

    // 这个场景：onWriteTool 触发时，手动写一个**损坏的** node.json
    // （模拟 agent writeNode 写到一半被中断，留下半截 JSON），
    // 然后调 exportSubtree。验证 exportSubtree 不崩（容错机制兜住半成品）。
    //
    // exportSubtree → readFullMap → readNode → fse.readJson 抛 SyntaxError
    // → readFullMap.loadNode 的 try/catch 兜住（map-service.ts line 323-325）
    // → 该节点被跳过。
    //
    // 由于目标节点 math-fraction 本身被跳过，exportSubtree 的 line 68-70
    // 检测 `!allNodes[nodeId]` 时会抛 `node math-fraction not found`。
    // 这是**可恢复的 Error**（不是未捕获异常/崩）——routes 层会 catch 返回 4xx。
    // 按设计原则，导出读到半成品失败是可接受的（Git 快照兜底）。
    // 本测试守护：exportSubtree 抛的是可恢复 Error（含 "not found" 信息），
    // 而非未捕获的 SyntaxError 或进程崩溃。
    const { events, exportRan, exportError } = await expectNoCrash(() =>
      runAgentFlowConcurrentExport(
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
                  new_string: "<div>agent 写的内容</div>",
                },
              }],
            },
            { text: "好的" },
          ],
        },
        "math-fraction",
        testDir,
        async () => {
          // 手动写一个半成品 node.json（模拟 agent 写到一半中断）
          // 写一段无法被 JSON.parse 的内容（缺少闭合括号）
          const nodeJsonPath = path.join(
            testDir, "user1", "nodes", "math-fraction", "node.json",
          );
          await fse.writeFile(nodeJsonPath, '{"id":"math-fraction","label":"分数', "utf-8");

          // 此时调 exportSubtree。
          // 预期：readFullMap 跳过损坏节点 → exportSubtree 抛 "node not found"
          // （可恢复 Error，routes 层会 catch 返回 4xx，不是崩）
          try {
            await shareService.exportSubtree("user1", "math-fraction");
          } catch (e) {
            // 捕获到可恢复 Error——这是预期行为（读到半成品 → 节点被跳过 → 导出失败）
            // 守护：抛的是可恢复 Error（含 not found），而非 SyntaxError 崩溃
            const msg = (e as Error).message;
            if (!msg.includes("not found")) {
              throw new Error(`导出应抛 "not found" 可恢复 Error 或成功，实际抛: ${msg}`);
            }
            // 可恢复 Error 被接受，不重新抛出
          }
        },
      ),
    );

    assert.ok(exportRan, "导出应在 onWriteTool 回调里执行");
    // 导出不崩——exportError 为 null 表示导出要么成功、要么抛了被接受的可恢复 Error
    assert.equal(exportError, null, `导出不应抛未捕获异常，实际: ${exportError?.message}`);

    // generator 正常结束
    const doneEvent = findEvent(events, "done");
    assert.ok(doneEvent, `应有 done 事件，实际: ${events.map((e) => e.type).join(", ")}`);

    // 显式提交混乱态 + 回退
    await git.autoCommit("user1", "chaos: 半成品 node.json + 并发导出");
    await expectNoCrash(() => git.revertToCommit("user1", head.fullHash));

    // 回退后树一致 + node.json 恢复可读
    const after = await assertTreeConsistent("user1", ctx.mapService);
    assert.ok(after.ok, "回退后树不一致: " + after.errors.join("; "));

    const restoredNode = await ctx.mapService.readNode("user1", "math-fraction");
    assert.equal(restoredNode.label, "分数", "回退后 label 应恢复到 baseline");
  });
});
