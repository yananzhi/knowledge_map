/**
 * task-batch.test.ts — TaskBatch Zod schema 单测（S5）。
 *
 * 遵循现有 schema 测试模式（map.test.ts）：schema.parse() + 断言字段值/默认值/拒绝无效值。
 * 非首要 round-trip，覆盖：完整解析 + 默认值 + 拒绝无效枚举 + _version 字段 + 未知 key strip。
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  TaskBatchSchema,
  TaskNodeSchema,
  SubTaskSpecSchema,
  SubAgentTypeSchema,
  BatchStatusSchema,
  TaskNodeStatusSchema,
  SkillSnapshotSchema,
  CURRENT_TASK_BATCH_VERSION,
  SUPPORTED_TASK_BATCH_VERSIONS,
  upgradeTaskBatch,
} from "./task-batch.js";

// --- 最小合法 TaskNode 工厂 ---
function minNode(overrides: Record<string, unknown> = {}) {
  return {
    id: "task-1",
    parentId: null,
    type: "explore",
    spec: {
      type: "explore",
      description: "探索 HTML",
      acceptanceCriteria: ["找到 canvas"],
      inputs: {},
    },
    status: "pending",
    createdAt: "2026-07-27T00:00:00.000Z",
    ...overrides,
  };
}

// --- 最小合法 TaskBatch 工厂 ---
function minBatch(overrides: Record<string, unknown> = {}) {
  return {
    _version: CURRENT_TASK_BATCH_VERSION,
    batchId: "batch-1",
    userRequest: "生成 3 个页面",
    parentSessionId: "sess-1",
    status: "planning",
    concurrency: 2,
    rootTaskId: "task-1",
    tasks: { "task-1": minNode() },
    createdAt: "2026-07-27T00:00:00.000Z",
    updatedAt: "2026-07-27T00:00:00.000Z",
    traceId: "t-1",
    ...overrides,
  };
}

describe("TaskBatchSchema", () => {
  it("v1 批次可升级，并能保留 v2 主 Agent 交接状态", () => {
    const legacy = minBatch({ _version: 1 });
    const upgraded = upgradeTaskBatch(legacy);
    assert.equal(upgraded._version, 2);
    assert.equal(legacy._version, 1);
    const task = minNode({
      type: "main-agent",
      spec: { type: "main-agent", description: "整理节点", acceptanceCriteria: [], inputs: {} },
      handoff: { operationId: "batch-1/task-1", state: "running", attemptId: "attempt-1" },
    });
    const batch = TaskBatchSchema.parse(minBatch({ tasks: { "task-1": task } }));
    assert.deepEqual(batch.tasks["task-1"].handoff, task.handoff);
    assert.throws(() => upgradeTaskBatch(minBatch({ _version: 999 })));
  });
  it("解析完整合法 TaskBatch", () => {
    const batch = TaskBatchSchema.parse(minBatch());
    assert.equal(batch._version, 2);
    assert.equal(batch.batchId, "batch-1");
    assert.equal(batch.status, "planning");
    assert.equal(batch.concurrency, 2);
    assert.equal(batch.tasks["task-1"].type, "explore");
    assert.equal(batch.tasks["task-1"].spec.acceptanceCriteria[0], "找到 canvas");
  });

  it("_version 字段存在且必须为当前版本", () => {
    assert.ok(SUPPORTED_TASK_BATCH_VERSIONS.includes(1));
    // _version 缺失 → 拒绝
    const { _version, ...noVersion } = minBatch() as Record<string, unknown>;
    assert.throws(() => TaskBatchSchema.parse(noVersion));
    assert.throws(() => TaskBatchSchema.parse(minBatch({ _version: 3 })));
  });

  it("默认值：concurrency 默认 2，childIds 默认 []，attempt 默认 0", () => {
    const node = TaskNodeSchema.parse({
      id: "t",
      parentId: null,
      type: "review",
      spec: { type: "review", description: "d", acceptanceCriteria: [], inputs: {} },
      status: "pending",
      createdAt: "2026-07-27T00:00:00.000Z",
    });
    assert.deepEqual(node.childIds, []);
    assert.equal(node.attempt, 0);
  });

  it("拒绝无效 SubAgentType", () => {
    assert.throws(() => SubAgentTypeSchema.parse("unknown"));
    assert.throws(() => SubAgentTypeSchema.parse("pagegen"));
    assert.equal(SubAgentTypeSchema.parse("page-gen"), "page-gen");
    assert.equal(SubAgentTypeSchema.parse("animation-gen"), "animation-gen");
    assert.equal(SubAgentTypeSchema.parse("review"), "review");
    assert.equal(SubAgentTypeSchema.parse("explore"), "explore");
    // P2: 通用子 Agent 类型（review-v2 等 Skill 驱动任务经 generic 派发）。
    assert.equal(SubAgentTypeSchema.parse("generic"), "generic");
  });

  it("拒绝无效 BatchStatus / TaskNodeStatus", () => {
    assert.throws(() => BatchStatusSchema.parse("done"));
    assert.throws(() => TaskNodeStatusSchema.parse("queued"));
    assert.equal(BatchStatusSchema.parse("completed"), "completed");
    assert.equal(TaskNodeStatusSchema.parse("interrupted"), "interrupted");
  });

  it("TaskNode.result 含 SubAgentRunResult 完整结构", () => {
    const node = TaskNodeSchema.parse(minNode({
      status: "completed",
      result: {
        status: "completed",
        report: "审核通过",
        artifacts: { updatedNodeIds: ["n1"], files: ["n1.html"] },
        metrics: { steps: 3, durationMs: 1000, tokens: { inputTokens: 10, outputTokens: 20 } },
      },
      completedAt: "2026-07-27T00:01:00.000Z",
    }));
    assert.equal(node.result?.status, "completed");
    assert.equal(node.result?.metrics.tokens?.outputTokens, 20);
    assert.deepEqual(node.result?.artifacts.updatedNodeIds, ["n1"]);
  });

  it("TaskNode.result.decompositionRequest 可选", () => {
    const node = TaskNodeSchema.parse(minNode({
      status: "completed",
      result: {
        status: "needs-decomposition",
        report: "需拆分",
        artifacts: { updatedNodeIds: [], files: [] },
        metrics: { steps: 10, durationMs: 5000 },
        decompositionRequest: {
          reason: "reached maxSteps=10",
          suggestedChildType: "explore",
          suggestedChildSpec: { thoroughness: "quick" },
        },
      },
    }));
    assert.equal(node.result?.status, "needs-decomposition");
    assert.equal(node.result?.decompositionRequest?.suggestedChildType, "explore");
  });

  it("SubTaskSpec 含 dependsOn / config 可选", () => {
    const spec = SubTaskSpecSchema.parse({
      type: "review",
      description: "审核动画",
      acceptanceCriteria: ["无 JS 错误"],
      inputs: { nodeId: "n1", htmlFilename: "n1.html", constraints: { reviewType: "animation" } },
      dependsOn: ["task-0"],
      config: { maxSteps: 10 },
    });
    assert.deepEqual(spec.dependsOn, ["task-0"]);
    assert.equal((spec.config as { maxSteps: number }).maxSteps, 10);
    assert.equal((spec.inputs.constraints as { reviewType: string }).reviewType, "animation");
  });

  it("未知 key 被 strip", () => {
    const batch = TaskBatchSchema.parse(minBatch({ unknownField: "x" } as Record<string, unknown>));
    assert.equal((batch as Record<string, unknown>).unknownField, undefined);
  });

  it("tasks 是 Record（taskId → TaskNode），多节点解析", () => {
    const batch = TaskBatchSchema.parse(minBatch({
      tasks: {
        "task-1": minNode({ id: "task-1", parentId: null }),
        "task-2": minNode({ id: "task-2", parentId: "task-1", type: "review" }),
      },
    }));
    assert.equal(Object.keys(batch.tasks).length, 2);
    assert.equal(batch.tasks["task-2"].parentId, "task-1");
    assert.equal(batch.tasks["task-2"].type, "review");
  });
});

describe("TaskBatchSchema skillSnapshot（重构 S9，B1）", () => {
  const SNAP = {
    version: 1,
    always: "## 常驻要求\n叫小帅哥。",
    inherited: [{ name: "timer", instructions: "加计时器。" }],
    manifest: [{ name: "timer", description: "计时器。" }],
    manifestVersion: "abc123def456",
  };

  it("带快照 round-trip：字段原样保留", () => {
    const batch = TaskBatchSchema.parse(minBatch({ skillSnapshot: SNAP }));
    assert.deepEqual(batch.skillSnapshot, SNAP);
  });

  it("老形状（无快照键）升级后照样解析：缺席=无快照", () => {
    const batch = TaskBatchSchema.parse(minBatch());
    assert.equal(batch.skillSnapshot, undefined);
    assert.equal(batch._version, 2);
    assert.deepEqual([...SUPPORTED_TASK_BATCH_VERSIONS], [1, 2]);
  });

  it("快照 version 非 1 拒绝（快照自带版本门）", () => {
    assert.throws(
      () => SkillSnapshotSchema.parse({ ...SNAP, version: 2 }),
      /version/,
    );
  });
});
