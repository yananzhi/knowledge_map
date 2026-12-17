import { describe, it, expect, vi } from "vitest";
import { apiGetPageVersions } from "./pages.js";
import { HttpTransport } from "../http-transport.js";

function mockTransport(fn: typeof fetch) {
  return new HttpTransport({ fetchFn: fn });
}

describe("apiGetPageVersions", () => {
  it("posts files batch to /api/pages/:userId/versions and returns versions", async () => {
    const mockFetch = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ versions: { "node-a/node-a.html": "1-2" } }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );
    const result = await apiGetPageVersions(
      "u1",
      [{ nodeId: "node-a", file: "node-a.html" }],
      mockTransport(mockFetch),
    );
    expect(result["node-a/node-a.html"]).toBe("1-2");
    const [, init] = mockFetch.mock.calls[0] as [string, RequestInit];
    expect(mockFetch.mock.calls[0][0] as string).toContain("/api/pages/u1/versions");
    expect((init.method ?? "").toUpperCase()).toBe("POST");
  });

  it("empty files short-circuits with no request", async () => {
    const mockFetch = vi.fn();
    const result = await apiGetPageVersions("u1", [], mockTransport(mockFetch));
    expect(result).toEqual({});
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("fills gaps skipped by the server as null (treat as changed)", async () => {
    const mockFetch = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ versions: {} }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );
    const result = await apiGetPageVersions(
      "u1",
      [{ nodeId: "node-a", file: "node-a.html" }],
      mockTransport(mockFetch),
    );
    expect(result["node-a/node-a.html"]).toBeNull();
  });
});
