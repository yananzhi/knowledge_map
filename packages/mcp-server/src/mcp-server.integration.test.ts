import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import Fastify from "fastify";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { rm } from "node:fs/promises";
import { MapService } from "../../backend/src/services/map-service.js";
import { mapRoutes } from "../../backend/src/routes/map.js";
import { mcpPageRoutes } from "../../backend/src/routes/mcp-page-routes.js";
import { mcpBatchRoutes } from "../../backend/src/routes/mcp-batch-routes.js";

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const repositoryRoot = path.resolve(packageRoot, "..", "..");
const testDataDir = path.join(packageRoot, "data-test-mcp-integration");
const userId = "mcp-test-user";
const mcpToken = "mcp-integration-token";

describe("Knowledge World MCP server", () => {
  let app: Fastify.FastifyInstance;
  let transport: StdioClientTransport;
  let client: Client;

  before(async () => {
    await rm(testDataDir, { recursive: true, force: true });
    const mapService = new MapService(testDataDir);
    await mapService.initUser(userId, [{ id: "math", label: "数学" }]);

    app = Fastify();
    app.decorate("mapService", mapService);
    await app.register(mapRoutes);
    await app.register(mcpPageRoutes, { token: mcpToken });
    await app.register(mcpBatchRoutes, { token: mcpToken });
    await app.listen({ host: "127.0.0.1", port: 0 });
    const address = app.server.address();
    assert.ok(address && typeof address !== "string");

    transport = new StdioClientTransport({
      command: process.execPath,
      args: [path.join(packageRoot, "dist", "index.js")],
      cwd: repositoryRoot,
      env: {
        ...process.env,
        KW_BASE_URL: `http://127.0.0.1:${address.port}`,
        KW_USER_ID: userId,
        KW_MCP_TOKEN: mcpToken,
      },
    });
    client = new Client({ name: "mcp-integration-test", version: "1.0.0" });
    await client.connect(transport);
  });

  after(async () => {
    await client?.close();
    await app?.close();
    await rm(testDataDir, { recursive: true, force: true });
  });

  it("discovers tools and completes read-create-read flow", async () => {
    const tools = await client.listTools();
    assert.deepEqual(
      tools.tools.map((tool) => tool.name).sort(),
      ["apply_batch", "create_node", "get_map", "get_node", "preview_batch", "read_page", "search_nodes", "write_page"],
    );

    const initial = await client.callTool({ name: "get_map", arguments: {} });
    const initialMap = parseTextResult<{ nodes: Record<string, { label: string }> }>(initial);
    assert.equal(initialMap.nodes.math.label, "数学");

    const search = await client.callTool({
      name: "search_nodes",
      arguments: { query: "数学" },
    });
    assert.equal(parseTextResult<readonly { id: string }[]>(search)[0].id, "math");

    const created = await client.callTool({
      name: "create_node",
      arguments: { parent_id: "math", node_id: "math-fraction", label: "分数" },
    });
    assert.equal(parseTextResult<{ ok: boolean }>(created).ok, true);

    const node = await client.callTool({
      name: "get_node",
      arguments: { node_id: "math-fraction" },
    });
    assert.equal(parseTextResult<{ label: string }>(node).label, "分数");

    const written = await client.callTool({
      name: "write_page",
      arguments: {
        node_id: "math-fraction",
        filename: "math-fraction.html",
        content: "<html><body><h1>分数</h1><p>公式与例题</p></body></html>",
      },
    });
    const writeResult = parseTextResult<{ url: string; sha256: string; revision: number }>(written);
    assert.equal(writeResult.url, `/api/pages/${userId}/math-fraction/math-fraction.html`);
    assert.equal(writeResult.revision, 2);

    const page = await client.callTool({
      name: "read_page",
      arguments: { node_id: "math-fraction", filename: "math-fraction.html" },
    });
    const pageResult = parseTextResult<{ content: string; sha256: string }>(page);
    assert.match(pageResult.content, /公式与例题/);
    assert.equal(pageResult.sha256, writeResult.sha256);

    const batchItems = [{
      parent_id: "math",
      node_id: "math-fraction-practice",
      label: "分数练习",
      filename: "math-fraction-practice.html",
      content: "<html><body><h1>分数练习</h1></body></html>",
    }];
    const preview = await client.callTool({ name: "preview_batch", arguments: { items: batchItems } });
    const previewResult = parseTextResult<{ preview_token: string; item_count: number }>(preview);
    assert.equal(previewResult.item_count, 1);
    const applied = await client.callTool({
      name: "apply_batch",
      arguments: {
        preview_token: previewResult.preview_token,
        idempotency_key: "fraction-practice-v1",
        items: batchItems,
        confirm: true,
      },
    });
    assert.equal(parseTextResult<{ revision: number }>(applied).revision, 3);
  });
});

function parseTextResult<T>(result: Awaited<ReturnType<Client["callTool"]>>): T {
  const textContent = result.content.find((item) => item.type === "text");
  assert.ok(textContent && textContent.type === "text");
  return JSON.parse(textContent.text) as T;
}
