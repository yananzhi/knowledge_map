import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { KnowledgeWorldClient } from "./knowledge-world-client.js";
import { applyBatch, createNode, getMap, getNode, previewBatch, readPage, searchNodes, writePage, SearchNodesInputSchema } from "./tools.js";
import { ApplyBatchInput, CreateNodeInput, GetNodeInput, PreviewBatchInput, ReadPageInput, WritePageInput } from "./tools.js";

function requiredEnv(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} is required`);
  return value;
}

function jsonText(value: unknown): { content: [{ type: "text"; text: string }] } {
  return { content: [{ type: "text", text: JSON.stringify(value) }] };
}

const client = new KnowledgeWorldClient({
  baseUrl: process.env.KW_BASE_URL ?? "http://127.0.0.1:3001",
  userId: requiredEnv("KW_USER_ID"),
  ...(process.env.KW_SESSION_COOKIE ? { sessionCookie: process.env.KW_SESSION_COOKIE } : {}),
  ...(process.env.KW_MCP_TOKEN ? { mcpToken: process.env.KW_MCP_TOKEN } : {}),
});

const server = new McpServer({ name: "knowledge-world", version: "0.1.0" });

server.registerTool("get_map", {
  description: "Read the current Knowledge World map. Use before making a node change.",
  inputSchema: {},
}, async () => jsonText(await getMap(client)));

server.registerTool("search_nodes", {
  description: "Search Knowledge World nodes by id, label, tags, status, parent, or page presence.",
  inputSchema: {
    query: z.string().trim().min(1),
    status: z.string().trim().min(1).optional(),
    parent_id: z.string().trim().min(1).optional(),
    has_html: z.boolean().optional(),
    limit: z.number().int().min(1).max(100).default(20),
  },
}, async (args) => jsonText(await searchNodes(client, SearchNodesInputSchema.parse(args))));

server.registerTool("get_node", {
  description: "Read one Knowledge World node after locating its exact id.",
  inputSchema: { node_id: z.string().min(1) },
}, async (args) => jsonText(await getNode(client, GetNodeInput.parse(args))));

server.registerTool("create_node", {
  description: "Create one Knowledge World node under an existing parent. Use kebab-case node_id.",
  inputSchema: {
    parent_id: CreateNodeInput.shape.parent_id,
    node_id: CreateNodeInput.shape.node_id,
    label: CreateNodeInput.shape.label,
    status: CreateNodeInput.shape.status,
  },
}, async (args) => jsonText(await createNode(client, CreateNodeInput.parse(args))));

server.registerTool("read_page", {
  description: "Read one registered HTML page and return its content, SHA-256, and revision.",
  inputSchema: {
    node_id: ReadPageInput.shape.node_id,
    filename: ReadPageInput.shape.filename,
  },
}, async (args) => jsonText(await readPage(client, ReadPageInput.parse(args))));

server.registerTool("write_page", {
  description: "Write or replace one HTML page through Knowledge World safe page API. Overwrites require confirm=true.",
  inputSchema: {
    node_id: WritePageInput.shape.node_id,
    filename: WritePageInput.shape.filename,
    content: WritePageInput.shape.content,
    expected_revision: WritePageInput.shape.expected_revision,
    expected_sha256: WritePageInput.shape.expected_sha256,
    confirm: WritePageInput.shape.confirm,
  },
}, async (args) => jsonText(await writePage(client, WritePageInput.parse(args))));

server.registerTool("preview_batch", {
  description: "Preview a batch of new Knowledge World nodes and HTML pages without writing data.",
  inputSchema: {
    items: PreviewBatchInput.shape.items,
    expected_revision: PreviewBatchInput.shape.expected_revision,
  },
}, async (args) => jsonText(await previewBatch(client, PreviewBatchInput.parse(args))));

server.registerTool("apply_batch", {
  description: "Apply a confirmed previewed batch atomically with idempotency and revision checks.",
  inputSchema: {
    preview_token: ApplyBatchInput.shape.preview_token,
    idempotency_key: ApplyBatchInput.shape.idempotency_key,
    items: ApplyBatchInput.shape.items,
    confirm: ApplyBatchInput.shape.confirm,
  },
}, async (args) => jsonText(await applyBatch(client, ApplyBatchInput.parse(args))));

await server.connect(new StdioServerTransport());
