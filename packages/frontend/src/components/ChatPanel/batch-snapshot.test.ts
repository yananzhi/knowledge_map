/**
 * batch-snapshot.test.ts — 快照→事件转换器单测（A 项 TDD 先行）。
 *
 * 轮询拿到的是全量快照，面板吃的是增量事件：转换器做差分，把快照翻译成
 * 喂给 batchProgressReducer 的 BatchProgressEvent 序列（复用已测 reducer）。
 */
import { describe, it, expect } from "vitest";
import { batchSnapshotToEvents } from "./batch-snapshot.js";
import type { BatchProgressSnapshot } from "../../services/api/batch.js";
import { batchProgressReducer, type BatchProgressState } from "./batch-progress-reducer.js";

function snap(overrides: Partial<BatchProgressSnapshot> = {}): BatchProgressSnapshot {
  return {
    batchId: "batch-abc",
    status: "running",
    rootRequest: "生成 3 个数学页面",
    total: 2,
    pending: 1,
    running: 1,
    completed: 0,
    failed: 0,
    tasks: [
      { taskId: "t1", taskType: "page-gen", parentId: "root", label: "分数页", status: "running" },
      { taskId: "t2", taskType: "page-gen", parentId: "root", label: "小数页", status: "pending" },
    ],
    updatedAt: "2026-09-12T00:00:00.000Z",
    ...overrides,
  };
}

function reduceAll(events: ReturnType<typeof batchSnapshotToEvents>): BatchProgressState | null {
  let s: BatchProgressState | null = null;
  for (const e of events) s = batchProgressReducer(s, e);
  return s;
}

describe("batchSnapshotToEvents (A)", () => {
  it("等待用户的交接从 running 转为 pending 时显示等待原因", () => {
    const initial = reduceAll(batchSnapshotToEvents(null, snap({ tasks: [
      { taskId: "main", taskType: "main-agent", parentId: "root", label: "整理", status: "running" },
    ] })));
    const next = snap({ tasks: [
      { taskId: "main", taskType: "main-agent", parentId: "root", label: "整理", status: "pending", reportSummary: "等待用户确认" },
    ] });
    const state = batchSnapshotToEvents(initial, next).reduce(batchProgressReducer, initial);
    expect(state?.tasks.main.status).toBe("pending");
    expect(state?.tasks.main.reportSummary).toBe("等待用户确认");
    const resumed = snap({ tasks: [
      { taskId: "main", taskType: "main-agent", parentId: "root", label: "整理", status: "running" },
    ] });
    const resumedState = batchSnapshotToEvents(state, resumed).reduce(batchProgressReducer, state);
    expect(resumedState?.tasks.main.status).toBe("running");
    expect(resumedState?.tasks.main.reportSummary).toBeUndefined();
  });
  it("首轮快照 → batch_start + running 发 subtask_start、pending 发 subtask_pending", () => {
    const events = batchSnapshotToEvents(null, snap());
    expect(events[0]).toMatchObject({ type: "batch_start", batchId: "batch-abc" });
    expect(events).toContainEqual({ type: "subtask_start", taskId: "t1", taskType: "page-gen", parentId: "root", label: "分数页" });
    expect(events).toContainEqual({ type: "subtask_pending", taskId: "t2", taskType: "page-gen", parentId: "root", label: "小数页" });
    // 跑完 reducer：两任务都在树上，态对（pending 灰 / running 蓝）
    const state = reduceAll(events);
    expect(state?.status).toBe("running");
    expect(state?.tasks["t1"]?.status).toBe("running");
    expect(state?.tasks["t2"]?.status).toBe("pending");
  });

  it("增量快照 → 只发新增/终态变化，不重发已有 running", () => {
    const first = reduceAll(batchSnapshotToEvents(null, snap()));
    const next = snap({
      status: "running",
      completed: 1,
      running: 0,
      pending: 1,
      tasks: [
        { taskId: "t1", taskType: "page-gen", parentId: "root", label: "分数页", status: "completed", reportSummary: "建好" },
        { taskId: "t2", taskType: "page-gen", parentId: "root", label: "小数页", status: "pending" },
      ],
    });
    const events = batchSnapshotToEvents(first, next);
    // 不重发 batch_start / t1 的 subtask_start，只发 t1 的 subtask_end
    expect(events.some((e) => e.type === "batch_start")).toBe(false);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ type: "subtask_end", taskId: "t1", status: "completed" });
  });

  it("终态快照 → 带 batch_done（含计数小结）", () => {
    const first = reduceAll(batchSnapshotToEvents(null, snap()));
    const done = snap({
      status: "completed",
      completed: 2,
      running: 0,
      pending: 0,
      tasks: [
        { taskId: "t1", taskType: "page-gen", parentId: "root", label: "分数页", status: "completed", reportSummary: "建好" },
        { taskId: "t2", taskType: "page-gen", parentId: "root", label: "小数页", status: "completed", reportSummary: "建好" },
      ],
    });
    const events = batchSnapshotToEvents(first, done);
    const last = events[events.length - 1];
    expect(last).toMatchObject({ type: "batch_done", batchId: "batch-abc", status: "completed" });
    const state = events.reduce((s, e) => batchProgressReducer(s, e), first);
    expect(state?.status).toBe("completed");
    expect(state?.tasks["t2"]?.status).toBe("completed");
  });

  it("reviewing 快照 → batch_review", () => {
    const first = reduceAll(batchSnapshotToEvents(null, snap()));
    const events = batchSnapshotToEvents(first, snap({ status: "reviewing" }));
    expect(events.some((e) => e.type === "batch_review")).toBe(true);
  });

  it("不同 batchId → 重新 batch_start（旧状态不混）", () => {
    const first = reduceAll(batchSnapshotToEvents(null, snap()));
    const events = batchSnapshotToEvents(first, snap({ batchId: "batch-other", rootRequest: "另一个任务" }));
    expect(events[0]).toMatchObject({ type: "batch_start", batchId: "batch-other" });
  });
});
