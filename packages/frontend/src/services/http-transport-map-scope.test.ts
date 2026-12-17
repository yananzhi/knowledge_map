import { describe, it, expect, afterEach } from "vitest";
import { HttpTransport } from "./http-transport.js";
import { setCurrentMapId } from "./map-scope.js";

function recordingTransport(calls: string[]): HttpTransport {
  return new HttpTransport({
    fetchFn: (async (input: RequestInfo | URL) => {
      calls.push(typeof input === "string" ? input : input.toString());
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as typeof fetch,
  });
}

describe("HttpTransport × 当前地图", () => {
  afterEach(() => setCurrentMapId(null));

  it("地图级请求改写到显式地图地址", async () => {
    const calls: string[] = [];
    setCurrentMapId("map-a");
    await recordingTransport(calls).request("map:readFull", {
      _url: "/api/map/default",
      userId: "default",
    });
    expect(calls).toEqual(["/api/users/default/maps/map-a/map"]);
  });

  it("共享设置与清单请求不改写", async () => {
    const calls: string[] = [];
    setCurrentMapId("map-a");
    const transport = recordingTransport(calls);
    await transport.request("config:read", { _url: "/api/config/default" });
    await transport.request("maps:list", { _url: "/api/users/default/maps" });
    expect(calls).toEqual(["/api/config/default", "/api/users/default/maps"]);
  });

  it("没有当前地图时保持旧地址", async () => {
    const calls: string[] = [];
    await recordingTransport(calls).request("map:readFull", {
      _url: "/api/map/default",
      userId: "default",
    });
    expect(calls).toEqual(["/api/map/default"]);
  });
});
