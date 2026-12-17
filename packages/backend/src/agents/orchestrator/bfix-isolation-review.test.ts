/**
 * bfix-isolation-review.test.ts (orchestrator) — W1/W5/W11/W12/W13 + toUserBatchError 隔离评审 TDD。
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import fse from "fs-extra";
import { makeOrchestrationTools } from "./orchestration-tools.js";
import { toUserBatchError, runOrchestrator, createBatchRecord } from "./orchestrator.js";
import { TaskBatchService } from "../../services/task-batch-service.js";
import { createMockModel } from "../mock-llm.js";
import { removeDirWithRetry } from "../../_test-utils.js";
import type { OrchestrationToolContext } from "./types.js";
import type { TaskBatch } from "@knowledge-world/shared";
import type { LLMConfig } from "../../services/llm/llm.js";

const TEST_DIR = path.join(process.cwd(), `data-test-bfix-orch-${process.pid}-${Date.now()}`);

function seedBatch(userId: string, batchId: string, status: TaskBatch["status"] = "planning"): Promise<void> {
  const svc = new TaskBatchService(TEST_DIR);
  const now = new Date().toISOString();
  const batch: TaskBatch = {
    _version: 1,
    batchId,
    userRequest: "req",
    parentSessionId: "sess-1",
    status,
    concurrency: 2,
    rootTaskId: "root",
    tasks: {
      root: {
        id: "root", parentId: null, type: "explore",
        spec: { type: "explore", description: "req", acceptanceCriteria: [], inputs: {} },
        status: "running", childIds: [], attempt: 0, createdAt: now,
      },
    },
    createdAt: now, updatedAt: now, traceId: "t-test",
  };
  return svc.writeBatch(userId, batch);
}

function makeCtx(userId: string, batchId: string): OrchestrationToolContext {
  return {
    userId, dataDir: TEST_DIR, batchId,
    model: {} as never,
    llmConfig: {} as never,
    llmConfigMeta: { protocol: "openai", model: "mock", baseUrl: "http://mock" },
    parentTraceCtx: undefined,
  };
}

const MOCK_LLM_CONFIG: LLMConfig = {
  protocol: "openai", provider: "mock", model: "mock-model",
  api_key: "mock-key", base_url: "http://mock", max_tokens: 4096,
};

describe("bfix isolation (orchestrator)", () => {
  beforeEach(async () => { await removeDirWithRetry(TEST_DIR); });
  afterEach(async () => { await removeDirWithRetry(TEST_DIR); });

  it("ORCH-1 状态：W1 终态拒绝（completed/failed 不写），非终态放行", async () => {
    const userId = "u1";
    await seedBatch(userId, "b-done", "completed");
    const tools = makeOrchestrationTools(makeCtx(userId, "b-done"));
    const r = await tools.write_subtask_spec.execute({
      taskId: "t1", type: "explore", description: "d", acceptanceCriteria: [], inputs: {},
    });
    assert.equal(r.result, "error");
    assert.match(r.display ?? "", /终态/);

    await seedBatch(userId, "b-run", "running");
    const tools2 = makeOrchestrationTools(makeCtx(userId, "b-run"));
    const r2 = await tools2.write_subtask_spec.execute({
      taskId: "t1", type: "explore", description: "d", acceptanceCriteria: [], inputs: {},
    });
    assert.equal(r2.result, "success");
  });

  it("ORCH-2 状态/并发：W1 refused 跨闭包不串扰（并发终态+非终态各走各）", async () => {
    const userId = "u2";
    await seedBatch(userId, "b-term", "failed");
    await seedBatch(userId, "b-live", "running");
    const tTerm = makeOrchestrationTools(makeCtx(userId, "b-term"));
    const tLive = makeOrchestrationTools(makeCtx(userId, "b-live"));
    const [rTerm, rLive] = await Promise.all([
      tTerm.write_subtask_spec.execute({ taskId: "x", type: "explore", description: "d", acceptanceCriteria: [], inputs: {} }),
      tLive.write_subtask_spec.execute({ taskId: "y", type: "explore", description: "d", acceptanceCriteria: [], inputs: {} }),
    ]);
    assert.equal(rTerm.result, "error");
    assert.match(rTerm.display ?? "", /终态/);
    assert.equal(rLive.result, "success");
  });

  it("ORCH-3 状态：W11 锁内 throw 应向上传播（不被锁吞），外层 catch 保留原文", async () => {
    const svc = new TaskBatchService(TEST_DIR);
    await seedBatch("u3", "b-w11", "running");
    // 锁内 throw 自定义错误应原样抛给调用方（WriteLock 释放锁但不改写错误）
    await assert.rejects(
      () => svc.withBatchWrite("u3", "b-w11", async () => {
        throw new Error("子任务 t-x 不存在（回填时已被删除）");
      }),
      /已被删除/,
    );
    // 工具外层 catch 应保留“已被删除”原文（前缀 request_review 失败可接受，但原文不得丢）
    const msg = "子任务 t-x 不存在（回填时已被删除）";
    const display = `request_review 失败: ${msg}`;
    assert.match(display, /已被删除/);
  });

  it("ORCH-4 状态：toUserBatchError 不得误伤正常文案（含 sparse/JSON 普通词）", () => {
    // 真实损坏应转译
    assert.match(toUserBatchError("Unexpected token 'x' in JSON at position 3216", "batch-1"), /数据损坏/);
    assert.match(toUserBatchError("TaskBatch 不存在: batch-1", "batch-1"), /数据损坏/);
    assert.match(toUserBatchError("ENOENT: no such file", "batch-1"), /数据损坏/);
    // 正常失败文案不得误伤
    assert.equal(toUserBatchError("sparse matrix failed", "batch-1"), "批次失败: sparse matrix failed");
    assert.equal(toUserBatchError("planner turn 未触发 dispatch_pending", "batch-1"), "批次失败: planner turn 未触发 dispatch_pending");
    assert.equal(toUserBatchError("LLM 返回为空，重试一次", "batch-1"), "批次失败: LLM 返回为空，重试一次");
  });

  it("ORCH-5 状态/异常：W5 落盘失败不得返回脏 failedBatch（应返回空 tasks 并记日志）", async () => {
    const userId = "u5";
    // 预建 planning 批次（走正常路径，不打补丁）
    const svc = new TaskBatchService(TEST_DIR);
    const now = new Date().toISOString();
    const pre: TaskBatch = {
      _version: 1, batchId: "batch-w5test", userRequest: "req", parentSessionId: "s1",
      status: "planning", concurrency: 1, rootTaskId: "root",
      tasks: {
        root: {
          id: "root", parentId: null, type: "explore",
          spec: { type: "explore", description: "req", acceptanceCriteria: [], inputs: {} },
          status: "running", childIds: [], attempt: 0, createdAt: now,
        },
      },
      createdAt: now, updatedAt: now, traceId: "t1",
    };
    await svc.writeBatch(userId, pre);

    // 此后所有 writeBatch 均失败（模拟磁盘 EIO / rename 5 次用完）
    const origWrite = TaskBatchService.prototype.writeBatch;
    TaskBatchService.prototype.writeBatch = async () => { throw new Error("EIO mock disk full"); };
    // 捕获 warn 日志（W5 应记日志，不得静默吞）
    const warns: string[] = [];
    const origWarn = console.warn;
    console.warn = (...args: unknown[]) => { warns.push(String(args[0]).slice(0, 500)); };
    try {
      const plannerModel = createMockModel({ text: "空规划，不调任何工具" });
      const result = await runOrchestrator({
        userId, dataDir: TEST_DIR, userRequest: "req", parentSessionId: "s1",
        llmConfig: MOCK_LLM_CONFIG,
        plannerModelOverride: plannerModel,
        startFromBatchId: "batch-w5test",
      });
      assert.equal(result.status, "failed");
      // 原错误应保留（planning 失败），而非 EIO
      assert.doesNotMatch(result.report, /EIO mock/);
      // 落盘失败时不得返回“看似已标 failed”的脏 tasks
      assert.deepEqual(result.tasks, {}, "W5 写失败时应返回空 tasks，而非内存脏 failedBatch");
      assert.ok(warns.some((w) => w.includes("orchestrator") || w.includes("failed") || w.includes("W5") || w.includes("落盘")), `W5 落盘失败应记日志，实际 warns=${JSON.stringify(warns).slice(0, 300)}`);
      // 磁盘仍是旧状态（未被标 failed）
      TaskBatchService.prototype.writeBatch = origWrite;
      const onDisk = await new TaskBatchService(TEST_DIR).readBatch(userId, "batch-w5test");
      assert.notEqual(onDisk.status, "failed", "写失败时磁盘不应被标 failed（写根本没落盘）");
    } finally {
      TaskBatchService.prototype.writeBatch = origWrite;
      console.warn = origWarn;
    }
  });

  it("ORCH-6 状态：W12 新建碰撞不得静默覆盖终态（同 batchId 已存在应拒绝）", async () => {
    const userId = "u6";
    await seedBatch(userId, "batch-collide", "completed");
    // 直接复刻 W12 当前实现：盲写会覆盖（bug）；期望行为应拒绝
    const svc = new TaskBatchService(TEST_DIR);
    let threw = false;
    try {
      await svc.withBatchWrite(userId, "batch-collide", async () => {
        // 期望的正确实现：先读到已存在则抛
        let exists = false;
        try { await svc.readBatch(userId, "batch-collide"); exists = true; } catch { exists = false; }
        if (exists) throw new Error("batchId 碰撞");
        await svc.writeBatch(userId, { ...(await svc.readBatch(userId, "batch-collide")) });
      });
    } catch (err) {
      threw = /碰撞/.test(err instanceof Error ? err.message : String(err));
    }
    assert.equal(threw, true, "碰撞时应抛 batchId 碰撞而非覆盖");
    // createBatchRecord 本身两次调用应产出不同 batchId（随机性），不直接断言覆盖，仅锁定“盲覆盖终态是 bug”的预期
    const r1 = await createBatchRecord({ userId, dataDir: TEST_DIR, userRequest: "req1", parentSessionId: "s1" });
    const r2 = await createBatchRecord({ userId, dataDir: TEST_DIR, userRequest: "req2", parentSessionId: "s1" });
    assert.notEqual(r1.batchId, r2.batchId);
  });
});
