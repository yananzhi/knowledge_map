import { describe, it, expect, vi } from "vitest";
import { apiGetPageVersions } from "./pages.js";
import { HttpTransport } from "../http-transport.js";

function mockTransport(fn: typeof fetch) {
  return new HttpTransport({ fetchFn: fn });
}

describe("apiGetPageVersions — reviewer suspicion points", () => {
  it("S2-exception: response without versions field yields gap-filled nulls", async () => {
    const mockFetch = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({}), {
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

  it("S2-exception: HTTP 400 propagates (poller swallows, baseline untouched)", async () => {
    const mockFetch = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ error: "files must be an array" }), {
        status: 400,
        headers: { "Content-Type": "application/json" },
      }),
    );
    await expect(
      apiGetPageVersions("u1", [{ nodeId: "node-a", file: "node-a.html" }], mockTransport(mockFetch)),
    ).rejects.toThrow(/400/);
  });
});
