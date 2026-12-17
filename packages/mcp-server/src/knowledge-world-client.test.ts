import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { KnowledgeWorldClient } from "./knowledge-world-client.js";
import { KnowledgeWorldApiError } from "./types.js";

function response(body: unknown, init: ResponseInit = {}): Response {
  return new Response(JSON.stringify(body), {
    headers: { "content-type": "application/json" },
    ...init,
  });
}

describe("KnowledgeWorldClient", () => {
  it("builds map and create-node requests with the bound user", async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const client = new KnowledgeWorldClient({
      baseUrl: "http://127.0.0.1:3001/",
      userId: "default",
      mcpToken: "secret",
      fetchFn: async (input, init) => {
        calls.push({ url: String(input), init: init ?? {} });
        return response(calls.length === 1 ? { revision: 4, nodes: {} } : { ok: true });
      },
    });

    await client.getMap();
    await client.createNode({ parentId: "math", nodeId: "math-fraction", label: "分数" });

    assert.equal(calls[0]?.url, "http://127.0.0.1:3001/api/map/default");
    assert.equal(calls[1]?.url, "http://127.0.0.1:3001/api/map/default/nodes");
    assert.equal((calls[1]?.init.headers as Record<string, string>)["X-KW-MCP-Token"], "secret");
    assert.deepEqual(JSON.parse(String(calls[1]?.init.body)), {
      parentId: "math",
      node: { id: "math-fraction", label: "分数" },
    });
  });

  it("maps HTTP errors to structured KnowledgeWorldApiError", async () => {
    const client = new KnowledgeWorldClient({
      baseUrl: "http://localhost:3001",
      userId: "default",
      fetchFn: async () => response({ error: "revision_conflict", code: "REVISION_CONFLICT" }, { status: 409 }),
    });

    await assert.rejects(
      () => client.getMap(),
      (error: unknown) => {
        assert.ok(error instanceof KnowledgeWorldApiError);
        assert.equal(error.payload.code, "REVISION_CONFLICT");
        assert.equal(error.payload.retryable, false);
        return true;
      },
    );
  });
});
