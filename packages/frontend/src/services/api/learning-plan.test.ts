import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  apiListLearningPlans,
  apiGetLearningPlan,
  apiAdvanceLearningPlan,
  apiExportLearningPlan,
  apiPreviewLearningPlanExport,
} from "./learning-plan.js";
import { HttpTransport } from "../http-transport.js";
import type { Transport } from "../transport.js";

function mockTransport(fn: typeof fetch): Transport {
  return new HttpTransport({ fetchFn: fn });
}

describe("learning-plan api", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it("apiListLearningPlans 无参数 → GET /api/learning-plans/:userId 且无 body", async () => {
    const mockFetch = vi.fn().mockResolvedValue(
      new Response(JSON.stringify([]), { status: 200, headers: { "Content-Type": "application/json" } }),
    );
    const result = await apiListLearningPlans("u1", {}, mockTransport(mockFetch));
    expect(result).toEqual([]);
    const [url, init] = mockFetch.mock.calls[0];
    expect(url).toBe("/api/learning-plans/u1");
    expect(init.method).toBe("GET");
    expect(init.body).toBeUndefined();
  });

  it("apiListLearningPlans 带 status 过滤 → query 拼接", async () => {
    const mockFetch = vi.fn().mockResolvedValue(
      new Response(JSON.stringify([]), { status: 200, headers: { "Content-Type": "application/json" } }),
    );
    await apiListLearningPlans("u1", { status: ["probing", "active"] }, mockTransport(mockFetch));
    const [url] = mockFetch.mock.calls[0];
    expect(url).toBe("/api/learning-plans/u1?status=probing,active");
  });

  it("apiGetLearningPlan → GET 详情 URL 含 planId", async () => {
    const plan = { id: "p1", goal: "g" };
    const mockFetch = vi.fn().mockResolvedValue(
      new Response(JSON.stringify(plan), { status: 200, headers: { "Content-Type": "application/json" } }),
    );
    const result = await apiGetLearningPlan("u1", "p1", mockTransport(mockFetch));
    expect(result.id).toBe("p1");
    const [url, init] = mockFetch.mock.calls[0];
    expect(url).toBe("/api/learning-plans/u1/p1");
    expect(init.method).toBe("GET");
  });

  it("apiAdvanceLearningPlan → POST body 含 action（非 GET 参数序列化为 JSON body）", async () => {
    const mockFetch = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ plan: { id: "p1" }, next: null }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );
    const action = { type: "task_done", concept_id: "c1" } as const;
    const result = await apiAdvanceLearningPlan("u1", "p1", action, mockTransport(mockFetch));
    expect(result.plan.id).toBe("p1");
    const [url, init] = mockFetch.mock.calls[0];
    expect(url).toBe("/api/learning-plans/u1/p1/advance");
    expect(init.method).toBe("POST");
    const body = JSON.parse(init.body);
    expect(body.action).toEqual({ type: "task_done", concept_id: "c1" });
    expect(body.planId).toBe("p1");
  });

  it("apiExportLearningPlan 复用 share:exportSubtree 通道，_url 编码 planId 且带 with_pages", async () => {
    const calls: Array<{ channel: string; params: Record<string, unknown> }> = [];
    const fake: Transport = {
      request: async () => ({}),
      stream: async () => {},
      requestBlob: async (channel, params) => {
        calls.push({ channel, params });
        return new Blob(["zip"]);
      },
    };
    const result = await apiExportLearningPlan("u1", "a/b c?d", true, fake);
    expect(result.blob).toBeInstanceOf(Blob);
    expect(result.note).toBeNull();
    expect(result.deadLinks).toBe(0);
    // C6：复用既有通道名（不新起通道），URL 由 _url 决定
    expect(calls[0]!.channel).toBe("share:exportSubtree");
    expect(calls[0]!.params._url).toBe("/api/share/u1/export-plan/a%2Fb%20c%3Fd?with_pages=1");
    // 单真相：布尔原值不再附带，后端唯一认 _url 的 with_pages（非法值直接 400）
    expect("withPages" in calls[0]!.params).toBe(false);
  });

  it("apiExportLearningPlan 有 requestBlobEx 时透传文件名/降级/死链", async () => {
    const fake: Transport = {
      request: async () => ({}),
      stream: async () => {},
      requestBlobEx: async () => ({
        blob: new Blob(["zip"]),
        filename: "p1-plan.zip",
        note: "downgraded-no-links",
        deadLinks: 2,
      }),
    };
    const result = await apiExportLearningPlan("u1", "p1", true, fake);
    expect(result.filename).toBe("p1-plan.zip");
    expect(result.note).toBe("downgraded-no-links");
    expect(result.deadLinks).toBe(2);
  });

  it("apiExportLearningPlan withPages=false → with_pages=0；传输层无 requestBlob 时抛固定错误", async () => {
    const fake: Transport = {
      request: async () => ({}),
      stream: async () => {},
      requestBlob: async (channel, params) => {
        expect(params._url).toBe("/api/share/u1/export-plan/p1?with_pages=0");
        return new Blob(["zip"]);
      },
    };
    await apiExportLearningPlan("u1", "p1", false, fake);

    const noBlob: Transport = { request: async () => ({}), stream: async () => {} };
    await expect(apiExportLearningPlan("u1", "p1", false, noBlob)).rejects.toThrow(/requestBlob/);
  });

  it("exposes plan export preview and passes expected_digest on download", async () => {
    const preview = {
      root_id: "plan:p1",
      link_mode: "keep" as const,
      package_digest: "c".repeat(64),
      node_count: 0,
      html_count: 0,
      note_count: 0,
      note_asset_count: 0,
      missing_note_assets: 0,
      external_note_images: 0,
      link_count: 0,
      materialized_count: 0,
      skeleton_count: 0,
      entry_count: 2,
      total_bytes: 100,
      plan_id: "p1",
      with_pages: false,
      page_count: 0,
      dead_links: 0,
      downgraded: false,
    };
    const request = vi.fn().mockResolvedValue(preview);
    const previewTransport: Transport = { request, stream: async () => {} };
    expect(await apiPreviewLearningPlanExport("u1", "p1", false, previewTransport)).toEqual(preview);
    expect(request).toHaveBeenCalledWith("share:exportPlanPreview", {
      _url: "/api/share/u1/export-plan-preview/p1?with_pages=0",
      userId: "u1",
      planId: "p1",
    });
    const fake: Transport = {
      request: async () => ({}),
      stream: async () => {},
      requestBlob: async (_channel, params) => {
        expect(params._url).toBe(
          `/api/share/u1/export-plan/p1?with_pages=0&expected_digest=${preview.package_digest}`,
        );
        return new Blob(["zip"]);
      },
    };
    await apiExportLearningPlan("u1", "p1", false, fake, preview.package_digest);
  });
});
