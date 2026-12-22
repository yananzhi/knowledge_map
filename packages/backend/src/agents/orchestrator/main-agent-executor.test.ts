import { describe, it } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import fse from "fs-extra";
import type { TaskNode } from "@knowledge-world/shared";
import { MapService } from "../../services/map-service.js";
import { ActiveTurnRegistry } from "../../services/debug/active-turn-registry.js";
import { sessionTurnRegistry } from "../../services/concurrency/session-turn-registry.js";
import { buildMainAgentExecutor } from "./main-agent-executor.js";
import { TestContext } from "../test-context.js";
import { createMockModel } from "../mock-llm.js";
import { removeDirWithRetry } from "../../_test-utils.js";

const task: TaskNode = {
  id: "move", parentId: "root", type: "main-agent", status: "running", childIds: [], attempt: 1, createdAt: "2026-11-05T00:00:00Z",
  spec: { type: "main-agent", description: "移动 a 到 b", acceptanceCriteria: ["a 在 b 下"], inputs: { constraints: { verification: { tool: "move_node", args: { node_id: "a", new_parent_id: "b" } } } } },
  handoff: { operationId: "batch/move", state: "running", attemptId: "attempt" },
};

describe("主 Agent 交接执行器", () => {
  it("真实 Agent 流调用移动工具并提交回执后更新地图", async () => {
    const dir = path.join(process.cwd(), `data-test-main-executor-${process.pid}-${Date.now()}`);
    const ctx = new TestContext(dir);
    try {
      await ctx.initUser("u", [{ id: "a", label: "A" }, { id: "b", label: "B" }]);
      const session = await ctx.chatService.createSession("u");
      const execute = buildMainAgentExecutor({
        userId: "u", dataDir: dir, batchId: "batch", sessionId: session.id, userRequest: "移动 a 到 b",
        llmConfig: { protocol: "openai", provider: "mock", model: "mock-model", api_key: "test-key", base_url: "http://localhost:1234/v1" },
        mapService: ctx.mapService,
        modelOverride: createMockModel({ multiRound: [
          { toolCalls: [{ toolName: "get_node", args: { node_id: "a" } }] },
          { toolCalls: [{ toolName: "move_node", args: { node_id: "a", new_parent_id: "b" } }] },
          { toolCalls: [{ toolName: "finish_handoff", args: { report: "已移动" } }] },
          { text: "完成" },
        ] }),
      });
      const result = await execute({ task, attemptId: "attempt", signal: new AbortController().signal });
      assert.equal(result.status, "completed", result.report);
      assert.equal((await ctx.mapService.readNode("u", "a")).parent, "b");
    } finally {
      await removeDirWithRetry(dir);
    }
  });

  it("交接 operationId 从执行器贯穿到删除日志", async () => {
    const dir = path.join(process.cwd(), `data-test-main-delete-operation-${process.pid}-${Date.now()}`);
    const ctx = new TestContext(dir);
    try {
      await ctx.initUser("u", [{ id: "old", label: "旧页" }]);
      const session = await ctx.chatService.createSession("u");
      const deletion: TaskNode = {
        ...task,
        id: "delete",
        spec: { ...task.spec, inputs: { constraints: { verification: { tool: "delete_node", args: { node_id: "old" } } } } },
        handoff: { operationId: "batch/delete", state: "running", attemptId: "attempt" },
      };
      const execute = buildMainAgentExecutor({
        userId: "u", dataDir: dir, batchId: "batch", sessionId: session.id, userRequest: "删除旧页",
        llmConfig: { protocol: "openai", provider: "mock", model: "mock-model", api_key: "test-key", base_url: "http://localhost:1234/v1" },
        mapService: ctx.mapService,
        modelOverride: createMockModel({ multiRound: [
          { toolCalls: [{ toolName: "delete_node", args: { node_id: "old" } }] },
          { toolCalls: [{ toolName: "finish_handoff", args: { report: "已删除" } }] },
          { text: "完成" },
        ] }),
      });
      const result = await execute({ task: deletion, attemptId: "attempt", signal: new AbortController().signal });
      assert.equal(result.status, "completed", result.report);
      const journalDir = path.join(dir, "u", "operations", "node-delete");
      const journalFiles = await fse.readdir(journalDir);
      assert.equal(journalFiles.length, 1);
      const journal = await fse.readJson(path.join(journalDir, journalFiles[0]));
      assert.equal(journal.operationId, "batch/delete");
      assert.equal(journal.state, "completed");
      await assert.rejects(() => ctx.mapService.readNode("u", "old"), /ENOENT/);
    } finally {
      await removeDirWithRetry(dir);
    }
  });

  it("删除目标仍有引用时等待用户确认，不自动 force", async () => {
    const dir = path.join(process.cwd(), `data-test-main-ref-${process.pid}-${Date.now()}`);
    const ctx = new TestContext(dir);
    try {
      await ctx.initUser("u", [{ id: "old", label: "旧页" }, { id: "parent", label: "父页" }]);
      await ctx.mapService.addLinkNode("u", "parent", { id: "old-link", label: "引用", link_target: "old" });
      const session = await ctx.chatService.createSession("u");
      const deletion: TaskNode = { ...task, id: "delete", spec: { ...task.spec, inputs: { constraints: { verification: { tool: "delete_node", args: { node_id: "old" } } } } } };
      const execute = buildMainAgentExecutor({
        userId: "u", dataDir: dir, batchId: "batch", sessionId: session.id, userRequest: "删除旧页",
        llmConfig: { protocol: "openai", provider: "mock", model: "mock-model", api_key: "test-key", base_url: "http://localhost:1234/v1" },
        mapService: ctx.mapService,
        modelOverride: createMockModel({ multiRound: [
          { toolCalls: [{ toolName: "delete_node", args: { node_id: "old" } }] },
          { text: "需要确认" },
        ] }),
      });
      const result = await execute({ task: deletion, attemptId: "attempt", signal: new AbortController().signal });
      assert.equal(result.status, "needs_user");
      assert.ok(result.report.includes("引用"));
      assert.deepEqual(result.confirmation?.referrers, ["old-link"]);
      assert.equal(result.confirmation?.nodeId, "old");
      assert.match(result.confirmation?.nodeHash ?? "", /^[0-9a-f]{64}$/);
      assert.equal((await ctx.mapService.readNode("u", "old")).id, "old");
      assert.equal((await ctx.mapService.readNode("u", "old-link")).link_target, "old");
      assert.ok(result.confirmation);
      const confirmed: TaskNode = { ...deletion, handoff: { operationId: "batch/delete", state: "running", attemptId: "attempt-2",
        confirmation: { ...result.confirmation, approved: true } } };
      await ctx.mapService.addLinkNode("u", "parent", { id: "new-link", label: "新增引用", link_target: "old" });
      const resumed = buildMainAgentExecutor({
        userId: "u", dataDir: dir, batchId: "batch", sessionId: session.id, userRequest: "删除旧页",
        llmConfig: { protocol: "openai", provider: "mock", model: "mock-model", api_key: "test-key", base_url: "http://localhost:1234/v1" },
        mapService: ctx.mapService,
        modelOverride: createMockModel({ multiRound: [
          { toolCalls: [{ toolName: "delete_node", args: { node_id: "old", force: ["old-link"] } }] },
          { toolCalls: [{ toolName: "finish_handoff", args: { report: "已删除" } }] },
          { text: "完成" },
        ] }),
      });
      const changed = await resumed({ task: confirmed, attemptId: "attempt-2", signal: new AbortController().signal });
      assert.equal(changed.status, "needs_user");
      assert.deepEqual(changed.confirmation?.referrers, ["new-link", "old-link"]);
      assert.equal((await ctx.mapService.readNode("u", "old")).id, "old");
      assert.ok(changed.confirmation);
      const reconfirmed: TaskNode = { ...deletion, handoff: { operationId: "batch/delete", state: "running", attemptId: "attempt-3",
        confirmation: { ...changed.confirmation, approved: true } } };
      const finalExecutor = buildMainAgentExecutor({
        userId: "u", dataDir: dir, batchId: "batch", sessionId: session.id, userRequest: "删除旧页",
        llmConfig: { protocol: "openai", provider: "mock", model: "mock-model", api_key: "test-key", base_url: "http://localhost:1234/v1" },
        mapService: ctx.mapService,
        modelOverride: createMockModel({ multiRound: [
          { toolCalls: [{ toolName: "delete_node", args: { node_id: "old", force: ["new-link", "old-link"] } }] },
          { toolCalls: [{ toolName: "finish_handoff", args: { report: "已删除" } }] }, { text: "完成" },
        ] }),
      });
      const final = await finalExecutor({ task: reconfirmed, attemptId: "attempt-3", signal: new AbortController().signal });
      assert.equal(final.status, "completed", final.report);
      await assert.rejects(() => ctx.mapService.readNode("u", "old"), /ENOENT/);
    } finally {
      await removeDirWithRetry(dir);
    }
  });
  it("只有工具证据与地图一致、回执成功时才返回完成", async () => {
    const mapService = new MapService(path.join(process.cwd(), "data-test-handoff-executor"));
    mapService.readNode = async () => ({ parent: "b" } as Awaited<ReturnType<MapService["readNode"]>>);
    const execute = buildMainAgentExecutor({
      userId: "u", dataDir: "d", batchId: "batch", sessionId: "s", userRequest: "整理地图",
      llmConfig: { protocol: "openai", provider: "mock", model: "mock", api_key: "key", base_url: "http://mock" },
      mapService, registry: new ActiveTurnRegistry(), sessionExists: async () => true,
      runFlow: async (input) => {
        const evidence = [{ name: "move_node", args: { node_id: "a", new_parent_id: "b" }, result: { success: true } }];
        assert.equal(await input.handoffAcknowledge?.("已移动", evidence), true);
      },
    });
    assert.deepEqual(await execute({ task, attemptId: "attempt", signal: new AbortController().signal }), { status: "completed", report: "已移动" });
  });

  it("会话忙或锁无法获取时不执行并保留重试状态", async () => {
    const registry = new ActiveTurnRegistry();
    const controller = new AbortController();
    const active = registry.register({ userId: "u", sessionId: "s", controller });
    active.markRunning();
    let runs = 0;
    const execute = buildMainAgentExecutor({
      userId: "u", dataDir: "d", batchId: "batch", sessionId: "s", userRequest: "整理地图",
      llmConfig: { protocol: "openai", provider: "mock", model: "mock", api_key: "key", base_url: "http://mock" },
      mapService: new MapService(path.join(process.cwd(), "data-test-handoff-executor")), registry, sessionExists: async () => true,
      runFlow: async () => { runs++; },
    });
    const result = await execute({ task, attemptId: "attempt", signal: new AbortController().signal });
    assert.equal(result.status, "retry_wait");
    assert.equal(runs, 0);
    active.dispose();
  });

  it("同一会话占位被占时返回 retry_wait，不执行 runFlow", async () => {
    const dir = path.join(process.cwd(), `data-test-main-executor-lease-${process.pid}-${Date.now()}`);
    const ctx = new TestContext(dir);
    try {
      await ctx.initUser("u", [{ id: "a", label: "A" }, { id: "b", label: "B" }]);
      const session = await ctx.chatService.createSession("u");
      const held = sessionTurnRegistry.tryClaim("u", session.id);
      assert.ok(held, "session placeholder should be free");
      let runs = 0;
      const execute = buildMainAgentExecutor({
        userId: "u", dataDir: dir, batchId: "batch", sessionId: session.id, userRequest: "整理地图",
        llmConfig: { protocol: "openai", provider: "mock", model: "mock", api_key: "key", base_url: "http://mock" },
        mapService: ctx.mapService, registry: new ActiveTurnRegistry(), sessionExists: async () => true,
        runFlow: async () => { runs++; },
      });
      try {
        const result = await execute({ task, attemptId: "attempt", signal: new AbortController().signal });
        assert.equal(result.status, "retry_wait");
        assert.equal(runs, 0);
        assert.equal(sessionTurnRegistry.state("u", session.id).holder?.turnId, held.turnId);
      } finally {
        held.release();
      }
    } finally {
      await removeDirWithRetry(dir);
    }
  });

  it("用户确认后目标节点被修改时，不再执行删除", async () => {
    const mapService = new MapService(path.join(process.cwd(), "data-test-handoff-executor"));
    mapService.readNode = async () => ({ id: "old", label: "已修改" } as Awaited<ReturnType<MapService["readNode"]>>);
    const confirmed: TaskNode = { ...task, spec: { ...task.spec, inputs: { constraints: { verification: { tool: "delete_node", args: { node_id: "old" } } } } },
      handoff: { operationId: "batch/move", state: "running", attemptId: "attempt", confirmation: {
        kind: "delete_referrers", nodeId: "old", nodeHash: "a".repeat(64), referrers: ["old-link"], approved: true,
      } } };
    let runs = 0;
    const execute = buildMainAgentExecutor({
      userId: "u", dataDir: "d", batchId: "batch", sessionId: "s", userRequest: "删除旧页",
      llmConfig: { protocol: "openai", provider: "mock", model: "mock", api_key: "key", base_url: "http://mock" },
      mapService, registry: new ActiveTurnRegistry(), sessionExists: async () => true, runFlow: async () => { runs++; },
    });
    const result = await execute({ task: confirmed, attemptId: "attempt", signal: new AbortController().signal });
    assert.equal(result.status, "needs_user");
    assert.match(result.report, /变化/);
    assert.equal(runs, 0);
  });
});
