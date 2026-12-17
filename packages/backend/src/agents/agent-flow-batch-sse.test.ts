/**
 * agent-flow-batch-sse.test.ts — tool_call_end 透传 batch_id（A 项 TDD 先行）。
 *
 * Skill 路径 turn 结束即关 SSE，后台 Job 比连接活得长；前端面板靠轮询
 * `GET /api/batches/:userId/:batchId` 拿真相，而轮询的触发器是 tool_call_end
 * 里 start_batch 的 data.batch_id。今天 endResult 不带 data，前端只能从
 * display 文本里猜——`extractBatchIdForSSE` 把它变成结构化透传。
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { extractBatchIdForSSE } from "./agent-flow.js";

describe("extractBatchIdForSSE (A)", () => {
  it("start_batch 成功 → 透传 {batch_id, trace_id}", () => {
    const out = extractBatchIdForSSE("start_batch", {
      success: true,
      result: "success",
      display: "后台批量任务已启动：batch-abc123",
      data: { batch_id: "batch-abc123", trace_id: "t_xyz" },
    });
    assert.deepEqual(out, { batch_id: "batch-abc123", trace_id: "t_xyz" });
  });

  it("非 start_batch 工具 → undefined（不污染 SSE 载荷）", () => {
    const out = extractBatchIdForSSE("create_node", {
      success: true,
      result: "success",
      display: "完成",
      data: { batch_id: "batch-abc123" },
    });
    assert.equal(out, undefined);
  });

  it("start_batch 无 data → undefined", () => {
    const out = extractBatchIdForSSE("start_batch", {
      success: false,
      result: "error",
      display: "start_batch 启动失败: boom",
    });
    assert.equal(out, undefined);
  });
});
