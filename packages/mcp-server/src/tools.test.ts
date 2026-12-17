import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { KnowledgeWorldClient } from "./knowledge-world-client.js";
import { createNode, getNode, searchNodes } from "./tools.js";

function fakeClient(map: Record<string, unknown>): KnowledgeWorldClient {
  return new KnowledgeWorldClient({
    baseUrl: "http://localhost:3001",
    userId: "default",
    fetchFn: async (_input, init) => {
      if (init?.method === "POST") return new Response(JSON.stringify({ ok: true }));
      return new Response(JSON.stringify({ revision: 9, nodes: map }), {
        headers: { "content-type": "application/json" },
      });
    },
  });
}

describe("MCP tool adapters", () => {
  it("filters nodes by query, parent, status, and page presence", async () => {
    const client = fakeClient({
      math: { id: "math", label: "数学", parent: undefined, children: [], tags: [], status: "unvisited", html_files: [], has_html: false },
      fraction: { id: "fraction", label: "分数", parent: "math", children: [], tags: ["数"], status: "need_review", html_files: ["fraction.html"], has_html: true },
      decimal: { id: "decimal", label: "小数", parent: "math", children: [], tags: [], status: "mastered", html_files: [], has_html: false },
    });

    const result = await searchNodes(client, { query: "数", parent_id: "math", status: "need_review", has_html: true });
    assert.deepEqual(result.map((node) => node.id), ["fraction"]);
  });

  it("rejects invalid node ids before making a request", async () => {
    const client = fakeClient({});
    await assert.rejects(() => createNode(client, { parent_id: "math", node_id: "Bad_ID", label: "坏" }));
  });

  it("returns a node by exact id", async () => {
    const client = fakeClient({
      math: { id: "math", label: "数学", children: [], tags: [], status: "unvisited", html_files: [] },
    });
    const node = await getNode(client, { node_id: "math" });
    assert.equal(node.label, "数学");
  });
});
