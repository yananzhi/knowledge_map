import { describe, expect, it, vi } from "vitest";
import { apiUpdateAutoCompaction } from "./config.js";
import { HttpTransport } from "../http-transport.js";
import { ElectronTransport } from "../ipc-transport.js";

describe("automatic compaction transport", () => {
  it.each(["", "http://localhost:3001"])("sends a boolean PATCH with HTTP base %s", async baseUrl => {
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify({ ok: true })));
    await apiUpdateAutoCompaction("alice", true, new HttpTransport({ baseUrl, fetchFn }));
    expect(fetchFn).toHaveBeenCalledTimes(1);
    const [url, init] = fetchFn.mock.calls[0];
    expect(url).toBe(`${baseUrl}/api/config/alice/auto-compaction`);
    expect(init?.method).toBe("PATCH");
    expect(JSON.parse(String(init?.body))).toEqual({ enabled: true });
  });

  it("keeps the logical channel available to injected transports", async () => {
    const invoke = vi.fn().mockResolvedValue({ ok: true });
    const oldApi = window.electronAPI;
    Object.defineProperty(window, "electronAPI", { configurable: true, value: { invoke } });
    try {
      await apiUpdateAutoCompaction("default", false, new ElectronTransport());
      expect(invoke).toHaveBeenCalledWith("config:updateAutoCompaction", {
        _url: "/api/config/default/auto-compaction", _method: "PATCH", userId: "default", enabled: false,
      });
    } finally {
      Object.defineProperty(window, "electronAPI", { configurable: true, value: oldApi });
    }
  });
});
