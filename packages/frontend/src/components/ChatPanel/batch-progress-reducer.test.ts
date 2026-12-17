/**
 * batch-progress-reducer.test.ts — 批次进度 reducer 单测（S11b）。
 *
 * 验证纯函数 reducer 对 6 种 BatchProgressEvent 的累积逻辑：
 * - batch_start 初始化 state
 * - subtask_start 插入/更新 task 为 running
 * - subtask_end 更新 task 为 completed/failed + reportSummary
 * - batch_review 切 status=reviewing
 * - batch_done 切 status + summary
 * - 防御：subtask_start 早于 batch_start / subtask_end 早于 subtask_start
 * - null state 容错
 */
import { describe, it, expect } from "vitest";
import { batchProgressReducer, type BatchProgressState } from "./batch-progress-reducer.js";
import type { BatchProgressEvent } from "./batch-progress-types.js";

const T0 = 1000;

describe("batchProgressReducer (S11b)", () => {
  it("batch_start 初始化 state（rootRequest/taskCount/concurrency/status=running）", () => {
    const ev: BatchProgressEvent = {
      type: "batch_start", batchId: "b1", rootRequest: "生成 3 页",
      taskCount: 3, concurrency: 2,
    };
    const s = batchProgressReducer(null, ev, T0);
    expect(s).not.toBeNull();
    expect(s?.batchId).toBe("b1");
    expect(s?.rootRequest).toBe("生成 3 页");
    expect(s?.taskCount).toBe(3);
    expect(s?.concurrency).toBe(2);
    expect(s?.status).toBe("running");
    expect(s?.tasks).toEqual({});
    expect(s?.updatedAt).toBe(T0);
  });

  it("subtask_start 在已有 state 上插入 running task", () => {
    const start: BatchProgressEvent = {
      type: "batch_start", batchId: "b1", rootRequest: "r",
      taskCount: 2, concurrency: 1,
    };
    const s0 = batchProgressReducer(null, start, T0);
    const sub: BatchProgressEvent = {
      type: "subtask_start", taskId: "t1", taskType: "explore",
      parentId: "root", label: "探索 A",
    };
    const s1 = batchProgressReducer(s0, sub, T0 + 1);
    expect(s1?.tasks["t1"]).toBeDefined();
    expect(s1?.tasks["t1"].status).toBe("running");
    expect(s1?.tasks["t1"].taskType).toBe("explore");
    expect(s1?.tasks["t1"].label).toBe("探索 A");
    expect(s1?.tasks["t1"].parentId).toBe("root");
  });

  it("subtask_end 更新 task 为 completed + reportSummary", () => {
    const start: BatchProgressEvent = {
      type: "batch_start", batchId: "b1", rootRequest: "r",
      taskCount: 1, concurrency: 1,
    };
    const sub: BatchProgressEvent = {
      type: "subtask_start", taskId: "t1", taskType: "explore",
      parentId: "root", label: "探索 A",
    };
    const end: BatchProgressEvent = {
      type: "subtask_end", taskId: "t1", status: "completed",
      reportSummary: "找到目标 line 5-10",
    };
    let s = batchProgressReducer(null, start, T0);
    s = batchProgressReducer(s, sub, T0 + 1);
    s = batchProgressReducer(s, end, T0 + 2);
    expect(s?.tasks["t1"].status).toBe("completed");
    expect(s?.tasks["t1"].reportSummary).toBe("找到目标 line 5-10");
  });

  it("未启动即阻断的任务保留失败事件中的名称与类型", () => {
    const initial = batchProgressReducer(null, { type: "batch_start", batchId: "b", rootRequest: "r", taskCount: 1, concurrency: 1 });
    const event = { type: "subtask_end" as const, taskId: "main", status: "failed" as const,
      taskType: "main-agent", parentId: "root", label: "删除旧页", reportSummary: "前置失败，本任务未执行" };
    const state = batchProgressReducer(initial, event);
    expect(state?.tasks.main).toMatchObject({ status: "failed", taskType: "main-agent", parentId: "root", label: "删除旧页" });
  });

  it("subtask_end with failed status", () => {
    const start: BatchProgressEvent = {
      type: "batch_start", batchId: "b1", rootRequest: "r",
      taskCount: 1, concurrency: 1,
    };
    const sub: BatchProgressEvent = {
      type: "subtask_start", taskId: "t1", taskType: "explore",
      parentId: "root", label: "探索 A",
    };
    const end: BatchProgressEvent = {
      type: "subtask_end", taskId: "t1", status: "failed",
      reportSummary: "派发异常: timeout",
    };
    let s = batchProgressReducer(null, start, T0);
    s = batchProgressReducer(s, sub, T0 + 1);
    s = batchProgressReducer(s, end, T0 + 2);
    expect(s?.tasks["t1"].status).toBe("failed");
    expect(s?.tasks["t1"].reportSummary).toBe("派发异常: timeout");
  });

  it("batch_review 切 status=reviewing", () => {
    const start: BatchProgressEvent = {
      type: "batch_start", batchId: "b1", rootRequest: "r",
      taskCount: 1, concurrency: 1,
    };
    const review: BatchProgressEvent = {
      type: "batch_review", batchId: "b1", phase: "reviewing",
    };
    let s = batchProgressReducer(null, start, T0);
    s = batchProgressReducer(s, review, T0 + 1);
    expect(s?.status).toBe("reviewing");
  });

  it("batch_done (completed) 切 status + summary", () => {
    const start: BatchProgressEvent = {
      type: "batch_start", batchId: "b1", rootRequest: "r",
      taskCount: 1, concurrency: 1,
    };
    const done: BatchProgressEvent = {
      type: "batch_done", batchId: "b1", status: "completed",
      summary: "批次完成",
    };
    let s = batchProgressReducer(null, start, T0);
    s = batchProgressReducer(s, done, T0 + 1);
    expect(s?.status).toBe("completed");
    expect(s?.summary).toBe("批次完成");
  });

  it("batch_done (failed) 切 status=failed", () => {
    const start: BatchProgressEvent = {
      type: "batch_start", batchId: "b1", rootRequest: "r",
      taskCount: 1, concurrency: 1,
    };
    const done: BatchProgressEvent = {
      type: "batch_done", batchId: "b1", status: "failed",
      summary: "批次失败: LLM error",
    };
    let s = batchProgressReducer(null, start, T0);
    s = batchProgressReducer(s, done, T0 + 1);
    expect(s?.status).toBe("failed");
    expect(s?.summary).toBe("批次失败: LLM error");
  });

  it("完整事件序列：batch_start→subtask_start×2→subtask_end×2→batch_review→batch_done", () => {
    const events: BatchProgressEvent[] = [
      { type: "batch_start", batchId: "b1", rootRequest: "r", taskCount: 2, concurrency: 1 },
      { type: "subtask_start", taskId: "t1", taskType: "explore", parentId: "root", label: "A" },
      { type: "subtask_end", taskId: "t1", status: "completed", reportSummary: "ok1" },
      { type: "subtask_start", taskId: "t2", taskType: "explore", parentId: "root", label: "B" },
      { type: "subtask_end", taskId: "t2", status: "completed", reportSummary: "ok2" },
      { type: "batch_review", batchId: "b1", phase: "reviewing" },
      { type: "batch_done", batchId: "b1", status: "completed", summary: "done" },
    ];
    let s: BatchProgressState | null = null;
    for (let i = 0; i < events.length; i++) {
      s = batchProgressReducer(s, events[i], T0 + i);
    }
    expect(s?.status).toBe("completed");
    expect(s?.summary).toBe("done");
    expect(Object.keys(s?.tasks ?? {})).toEqual(["t1", "t2"]);
    expect(s?.tasks["t1"].status).toBe("completed");
    expect(s?.tasks["t2"].status).toBe("completed");
  });

  it("防御：subtask_start 早于 batch_start（建占位 state）", () => {
    const sub: BatchProgressEvent = {
      type: "subtask_start", taskId: "t1", taskType: "explore",
      parentId: "root", label: "A",
    };
    const s = batchProgressReducer(null, sub, T0);
    expect(s).not.toBeNull();
    expect(s?.tasks["t1"]).toBeDefined();
    expect(s?.tasks["t1"].status).toBe("running");
    // batchId 占位为空字符串
    expect(s?.batchId).toBe("");
  });

  it("防御：subtask_end 早于 subtask_start（在已有 state 上构造最小 task）", () => {
    const start: BatchProgressEvent = {
      type: "batch_start", batchId: "b1", rootRequest: "r",
      taskCount: 1, concurrency: 1,
    };
    const end: BatchProgressEvent = {
      type: "subtask_end", taskId: "tx", status: "completed",
      reportSummary: "ok",
    };
    let s = batchProgressReducer(null, start, T0);
    s = batchProgressReducer(s, end, T0 + 1);
    expect(s?.tasks["tx"]).toBeDefined();
    expect(s?.tasks["tx"].status).toBe("completed");
    expect(s?.tasks["tx"].reportSummary).toBe("ok");
  });

  it("防御：batch_done 在 null state 上构造最小 state", () => {
    const done: BatchProgressEvent = {
      type: "batch_done", batchId: "b1", status: "completed",
      summary: "done",
    };
    const s = batchProgressReducer(null, done, T0);
    expect(s?.batchId).toBe("b1");
    expect(s?.status).toBe("completed");
    expect(s?.summary).toBe("done");
  });

  it("subtask_status 更新 phase + step（S11b+ 预留，后端暂不发）", () => {
    const start: BatchProgressEvent = {
      type: "batch_start", batchId: "b1", rootRequest: "r",
      taskCount: 1, concurrency: 1,
    };
    const sub: BatchProgressEvent = {
      type: "subtask_start", taskId: "t1", taskType: "explore",
      parentId: "root", label: "A",
    };
    const st: BatchProgressEvent = {
      type: "subtask_status", taskId: "t1", phase: "searching", step: 3,
    };
    let s = batchProgressReducer(null, start, T0);
    s = batchProgressReducer(s, sub, T0 + 1);
    s = batchProgressReducer(s, st, T0 + 2);
    expect(s?.tasks["t1"].phase).toBe("searching");
    expect(s?.tasks["t1"].step).toBe(3);
  });

  it("不可变更新：返回新对象，原 state 不变", () => {
    const start: BatchProgressEvent = {
      type: "batch_start", batchId: "b1", rootRequest: "r",
      taskCount: 1, concurrency: 1,
    };
    const s0 = batchProgressReducer(null, start, T0);
    const sub: BatchProgressEvent = {
      type: "subtask_start", taskId: "t1", taskType: "explore",
      parentId: "root", label: "A",
    };
    const s1 = batchProgressReducer(s0, sub, T0 + 1);
    expect(s0?.tasks).toEqual({});
    expect(s1?.tasks["t1"]).toBeDefined();
    expect(s0).not.toBe(s1);
  });
});
