import { describe, it, expect, vi, beforeEach } from "vitest";
import { apiHealth, apiGetMap, apiGetChatHistory, apiSendMessage, apiExportFullMap, apiListLlmModels } from "./api/index.js";
import { HttpTransport } from "./http-transport.js";
import type { Transport } from "./transport.js";

// Helper: create a Transport backed by a mock fetch
function mockTransport(fn: typeof fetch): Transport {
  return new HttpTransport({ fetchFn: fn });
}

describe("apiHealth", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it("should return health data on success", async () => {
    const mockFetch = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ status: "ok", timestamp: "2026-05-15T10:00:00Z" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      })
    );
    const transport = mockTransport(mockFetch);
    const result = await apiHealth(transport);
    expect(result.status).toBe("ok");
    expect(result.timestamp).toBe("2026-05-15T10:00:00Z");
  });

  it("should throw on failure", async () => {
    const mockFetch = vi.fn().mockResolvedValue(
      new Response(null, { status: 500 })
    );
    const transport = mockTransport(mockFetch);
    await expect(apiHealth(transport)).rejects.toThrow("Request failed: 500");
  });
});

describe("apiGetChatHistory", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it("should return chat history", async () => {
    const messages = [
      { role: "user", content: "你好" },
      { role: "assistant", content: "你好！" },
    ];
    const mockFetch = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ messages }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      })
    );
    const transport = mockTransport(mockFetch);
    const result = await apiGetChatHistory("default", transport);
    expect(result.messages).toHaveLength(2);
    expect(result.messages[0].content).toBe("你好");
  });
});

describe("apiSendMessage SSE parsing", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it("should call onChunk and onDone for text stream", async () => {
    const sseData = [
      'data: {"type":"text","content":"你好"}\n\n',
      'data: {"type":"done","trace_id":"t_123_abc"}\n\n',
    ].join("");

    const mockFetch = vi.fn().mockResolvedValue(
      new Response(sseData, {
        status: 200,
        headers: { "Content-Type": "text/event-stream" },
      })
    );
    const transport = mockTransport(mockFetch);

    const chunks: string[] = [];
    let doneData: Record<string, unknown> | undefined;

    await apiSendMessage("default", "你好", {
      onChunk: (text) => chunks.push(text),
      onDone: (data?) => { doneData = data; },
      onError: () => {},
    }, undefined, undefined, transport);

    expect(chunks).toEqual(["你好"]);
    expect((doneData as Record<string, unknown>)?.trace_id).toBe("t_123_abc");
  });

  it("should call onToolCallStart and onToolCallEnd", async () => {
    const sseData = [
      'data: {"type":"text","content":"好的"}\n\n',
      'data: {"type":"tool_call_start","tool_name":"update_map","args":{"action":"create_node"},"call_id":"call_1"}\n\n',
      'data: {"type":"tool_call_end","call_id":"call_1","result":{"tool_name":"update_map","result":"success","display":"已添加节点"}}\n\n',
      'data: {"type":"done","updated_nodes":["math-fraction"],"trace_id":"t_123"}\n\n',
    ].join("");

    const mockFetch = vi.fn().mockResolvedValue(
      new Response(sseData, {
        status: 200,
        headers: { "Content-Type": "text/event-stream" },
      })
    );
    const transport = mockTransport(mockFetch);

    const toolStarts: Record<string, unknown>[] = [];
    const toolEnds: Record<string, unknown>[] = [];
    let doneData: Record<string, unknown> | undefined;

    await apiSendMessage("default", "我想学分数", {
      onChunk: () => {},
      onDone: (data?) => { doneData = data; },
      onError: () => {},
      onToolCallStart: (data) => { toolStarts.push(data); },
      onToolCallEnd: (data) => { toolEnds.push(data); },
    }, undefined, undefined, transport);

    expect(toolStarts).toHaveLength(1);
    expect(toolStarts[0].tool_name).toBe("update_map");
    expect(toolStarts[0].call_id).toBe("call_1");

    expect(toolEnds).toHaveLength(1);
    expect(toolEnds[0].call_id).toBe("call_1");

    expect((doneData as Record<string, unknown>)?.updated_nodes).toEqual(["math-fraction"]);
  });

  it("should call onIntent for legacy intent events", async () => {
    const sseData = [
      'data: {"type":"intent","intent":{"type":"update_map","node_id":"math-fraction"},"updated_nodes":["math-fraction"]}\n\n',
      'data: {"type":"text","content":"好的"}\n\n',
      'data: {"type":"done"}\n\n',
    ].join("");

    const mockFetch = vi.fn().mockResolvedValue(
      new Response(sseData, {
        status: 200,
        headers: { "Content-Type": "text/event-stream" },
      })
    );
    const transport = mockTransport(mockFetch);

    let receivedIntent: Record<string, unknown> | undefined;

    await apiSendMessage("default", "我想学分数", {
      onChunk: () => {},
      onDone: () => {},
      onError: () => {},
      onIntent: (intent) => { receivedIntent = intent; },
    }, undefined, undefined, transport);

    expect(receivedIntent).toBeTruthy();
    expect(receivedIntent!.type).toBe("update_map");
  });

  it("should call onError on HTTP failure", async () => {
    const mockFetch = vi.fn().mockResolvedValue(
      new Response("bad request", { status: 400 })
    );
    const transport = mockTransport(mockFetch);

    let errorMsg = "";
    await apiSendMessage("default", "你好", {
      onChunk: () => {},
      onDone: () => {},
      onError: (e) => { errorMsg = e; },
    }, undefined, undefined, transport);

    expect(errorMsg).toContain("400");
  });

  it("should send selected_node_id in request body", async () => {
    const fetchSpy = vi.fn().mockResolvedValue(
      new Response('data: {"type":"done"}\n\n', {
        status: 200,
        headers: { "Content-Type": "text/event-stream" },
      })
    );
    const transport = mockTransport(fetchSpy);

    await apiSendMessage("default", "你好", {
      onChunk: () => {},
      onDone: () => {},
      onError: () => {},
    }, "math-fraction", undefined, transport);

    const callBody = JSON.parse((fetchSpy.mock.calls[0] as [string, RequestInit])[1].body as string);
    expect(callBody.selected_node_id).toBe("math-fraction");
  });
});

describe("apiExportFullMap", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it("should call correct endpoint and return a Blob", async () => {
    const zipBytes = new Uint8Array([0x50, 0x4b, 0x03, 0x04]);
    const mockFetch = vi.fn().mockResolvedValue(
      new Response(zipBytes, {
        status: 200,
        headers: { "Content-Type": "application/zip" },
      })
    );
    const transport = mockTransport(mockFetch);

    const result = await apiExportFullMap("user1", transport);

    expect(mockFetch).toHaveBeenCalledWith("/api/share/user1/export-full", expect.anything());
    // Node v20 + jsdom: Response.blob() returns undici Blob, not jsdom Blob —
    // instanceof is unreliable. Duck-type the Blob contract instead.
    expect(typeof result.size).toBe("number");
    expect(result.size).toBe(zipBytes.length);
  });

  it("should throw on non-ok response", async () => {
    const mockFetch = vi.fn().mockResolvedValue(
      new Response(null, { status: 500 })
    );
    const transport = mockTransport(mockFetch);

    await expect(apiExportFullMap("user1", transport)).rejects.toThrow(
      "Request failed: 500"
    );
  });
});

describe("apiListLlmModels", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it("POSTs llm config and returns model ids on success", async () => {
    const mockFetch = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ ok: true, models: ["m1", "m2"] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      })
    );
    const transport = mockTransport(mockFetch);
    const result = await apiListLlmModels("user1", {
      protocol: "openai",
      provider: "deepseek",
      model: "x",
      api_key: "sk-key",
      base_url: "https://api.deepseek.com",
    }, undefined, transport);

    expect(result.ok).toBe(true);
    expect(result.models).toEqual(["m1", "m2"]);
    const [url, init] = mockFetch.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("/api/config/list-models/user1");
    expect(init.method).toBe("POST");
    const body = JSON.parse(init.body as string);
    expect(body.protocol).toBe("openai");
    expect(body.api_key).toBe("sk-key");
  });

  it("sends use_config_name when configName provided", async () => {
    const mockFetch = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ ok: true, models: [] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      })
    );
    const transport = mockTransport(mockFetch);
    await apiListLlmModels("user1", { protocol: "openai", base_url: "https://x" }, "saved-cfg", transport);
    const [, init] = mockFetch.mock.calls[0] as [string, RequestInit];
    const body = JSON.parse(init.body as string);
    expect(body.use_config_name).toBe("saved-cfg");
  });

  it("returns empty models + error on failure response", async () => {
    const mockFetch = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ ok: false, error: "boom" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      })
    );
    const transport = mockTransport(mockFetch);
    const result = await apiListLlmModels("user1", { protocol: "openai", base_url: "https://x" }, undefined, transport);
    expect(result.ok).toBe(false);
    expect(result.models).toEqual([]);
    expect(result.error).toBe("boom");
  });

  it("tolerates missing models field in response", async () => {
    const mockFetch = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      })
    );
    const transport = mockTransport(mockFetch);
    const result = await apiListLlmModels("user1", { protocol: "openai", base_url: "https://x" }, undefined, transport);
    expect(result.ok).toBe(true);
    expect(result.models).toEqual([]);
  });
});
