import { describe, it, expect, vi } from "vitest";
import { apiCreateLink, apiDeleteNode, apiBatchDeleteNodes, parseHasReferrersError } from "./map.js";
import { HttpTransport } from "../http-transport.js";
import type { Transport } from "../transport.js";

function mockTransport(fn: typeof fetch): Transport {
  return new HttpTransport({ fetchFn: fn });
}

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

describe("apiCreateLink", () => {
  it("POST 到父节点 link 端点并带 target/label", async () => {
    const mockFetch = vi.fn().mockResolvedValue(jsonResponse({ ok: true, link_id: "density-link", commit_hash: null }));
    await apiCreateLink("u1", "pressure", { targetId: "density", label: "前置：密度" }, mockTransport(mockFetch));
    expect(mockFetch).toHaveBeenCalledOnce();
    const [url, init] = mockFetch.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("/api/map/u1/nodes/pressure/link");
    expect(init.method).toBe("POST");
    const body = JSON.parse(init.body as string) as Record<string, unknown>;
    expect(body.target_id).toBe("density");
    expect(body.label).toBe("前置：密度");
  });
});

describe("apiDeleteNode", () => {
  it("默认 DELETE 无 force 参数", async () => {
    const mockFetch = vi.fn().mockResolvedValue(jsonResponse({ ok: true, trashed: ["x"], commit_hash: null }));
    await apiDeleteNode("u1", "x", mockTransport(mockFetch));
    const [url, init] = mockFetch.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("/api/map/u1/nodes/x");
    expect(init.method).toBe("DELETE");
  });

  it("force:true 拼 ?force=true", async () => {
    const mockFetch = vi.fn().mockResolvedValue(jsonResponse({ ok: true, trashed: ["x"], commit_hash: null }));
    await apiDeleteNode("u1", "x", mockTransport(mockFetch), { force: true });
    const [url] = mockFetch.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("/api/map/u1/nodes/x?force=true");
  });
});

describe("apiBatchDeleteNodes force 透传", () => {
  it("force:true 进 body", async () => {
    const mockFetch = vi.fn().mockResolvedValue(
      jsonResponse({ ok: true, deleted_count: 1, explicit_count: 1, cascade_count: 0, commit_hash: null }),
    );
    await apiBatchDeleteNodes("u1", ["x"], mockTransport(mockFetch), undefined, true);
    const [, init] = mockFetch.mock.calls[0] as [string, RequestInit];
    expect((JSON.parse(init.body as string) as Record<string, unknown>).force).toBe(true);
  });
});

describe("parseHasReferrersError", () => {
  it("409 + HAS_REFERRERS body → 还原 referrers + revision", () => {
    const referrers = [{ linkId: "l1", parentId: "p", parentLabel: "压强", linkLabel: "前置：密度" }];
    const err = new Error(`Request failed: 409 ${JSON.stringify({ error: "HAS_REFERRERS", code: "HAS_REFERRERS", referrers, revision: 42 })}`);
    expect(parseHasReferrersError(err)).toEqual({ referrers, revision: 42 });
  });

  it("409 无 revision → revision 缺省", () => {
    const referrers = [{ linkId: "l1", parentId: "p", parentLabel: "压强", linkLabel: "前置：密度" }];
    const err = new Error(`Request failed: 409 ${JSON.stringify({ error: "HAS_REFERRERS", code: "HAS_REFERRERS", referrers })}`);
    expect(parseHasReferrersError(err)).toEqual({ referrers, revision: undefined });
  });

  it("非 409 → null", () => {
    expect(parseHasReferrersError(new Error("Request failed: 500 boom"))).toBeNull();
  });

  it("409 但 body 非法 → null", () => {
    expect(parseHasReferrersError(new Error("Request failed: 409 not-json"))).toBeNull();
  });
});
