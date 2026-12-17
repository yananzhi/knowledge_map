import { describe, it, expect, vi, beforeEach } from "vitest";
import { apiGetBatchProgress, apiListSessionBatches } from "./batch.js";
import { HttpTransport } from "../http-transport.js";
import type { Transport } from "../transport.js";

function mockTransport(fn: typeof fetch): Transport {
  return new HttpTransport({ fetchFn: fn });
}

describe("batch api (A)", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it("apiGetBatchProgress → GET /api/batches/:userId/:batchId", async () => {
    const snapshot = {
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
    };
    const mockFetch = vi.fn().mockResolvedValue(
      new Response(JSON.stringify(snapshot), { status: 200, headers: { "Content-Type": "application/json" } }),
    );
    const result = await apiGetBatchProgress("u1", "batch-abc", mockTransport(mockFetch));
    expect(result.batchId).toBe("batch-abc");
    expect(result.tasks).toHaveLength(2);
    const [url, init] = mockFetch.mock.calls[0];
    expect(url).toBe("/api/batches/u1/batch-abc");
    expect(init.method).toBe("GET");
    expect(init.body).toBeUndefined();
  });

  it("apiListSessionBatches → GET /api/batches/:userId?sessionId=", async () => {
    const body = {
      batches: [
        {
          batch_id: "batch-abc", status: "running", root_request: "生成 3 页",
          total: 2, pending: 1, running: 1, completed: 0, failed: 0,
          updated_at: "2026-09-12T00:00:00.000Z", parent_session_id: "s1",
        },
      ],
    };
    const mockFetch = vi.fn().mockResolvedValue(
      new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } }),
    );
    const result = await apiListSessionBatches("u1", "s1", mockTransport(mockFetch));
    expect(result).toHaveLength(1);
    expect(result[0].batch_id).toBe("batch-abc");
    const [url, init] = mockFetch.mock.calls[0];
    expect(url).toBe("/api/batches/u1?sessionId=s1");
    expect(init.method).toBe("GET");
  });

  it("apiListSessionBatches 无 sessionId → 不带查询串", async () => {
    const mockFetch = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ batches: [] }), { status: 200, headers: { "Content-Type": "application/json" } }),
    );
    const result = await apiListSessionBatches("u1", undefined, mockTransport(mockFetch));
    expect(result).toEqual([]);
    const [url] = mockFetch.mock.calls[0];
    expect(url).toBe("/api/batches/u1");
  });
});
