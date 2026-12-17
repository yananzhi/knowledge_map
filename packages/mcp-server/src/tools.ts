import { z } from "zod";
import type { KnowledgeWorldClient } from "./knowledge-world-client.js";
import type { KnowledgeMapNode, SearchNodesInput } from "./types.js";

export const GetMapInput = z.object({});
export const GetNodeInput = z.object({ node_id: z.string().min(1) });
export const SearchNodesInputSchema = z.object({
  query: z.string().trim().min(1),
  status: z.string().trim().min(1).optional(),
  parent_id: z.string().trim().min(1).optional(),
  has_html: z.boolean().optional(),
  limit: z.number().int().min(1).max(100).default(20),
});
export const CreateNodeInput = z.object({
  parent_id: z.string().trim().min(1),
  node_id: z.string().regex(/^[a-z]+(?:-[a-z]+)*$/, "node_id must be kebab-case"),
  label: z.string().trim().min(1),
  status: z.enum(["unvisited", "mastered", "need_review"]).optional(),
});
export const ReadPageInput = z.object({
  node_id: z.string().trim().min(1),
  filename: z.string().regex(/^[a-zA-Z0-9_-]+\.html$/, "filename must be a safe .html basename"),
});
export const WritePageInput = z.object({
  node_id: z.string().trim().min(1),
  filename: z.string().regex(/^[a-zA-Z0-9_-]+\.html$/, "filename must be a safe .html basename"),
  content: z.string().min(1).max(20 * 1024 * 1024),
  expected_revision: z.number().int().min(0).optional(),
  expected_sha256: z.string().regex(/^[a-f0-9]{64}$/i).optional(),
  confirm: z.boolean().optional(),
});
export const BatchItemInput = z.object({
  parent_id: z.string().trim().min(1),
  node_id: z.string().regex(/^[a-z]+(?:-[a-z]+)*$/, "node_id must be kebab-case"),
  label: z.string().trim().min(1),
  filename: z.string().regex(/^[a-zA-Z0-9_-]+\.html$/, "filename must be a safe .html basename"),
  content: z.string().min(1).max(20 * 1024 * 1024),
  status: z.enum(["unvisited", "mastered", "need_review"]).optional(),
});
export const PreviewBatchInput = z.object({
  items: z.array(BatchItemInput).min(1).max(100),
  expected_revision: z.number().int().min(0).optional(),
});
export const ApplyBatchInput = z.object({
  preview_token: z.string().trim().min(1),
  idempotency_key: z.string().trim().min(1).max(128),
  items: z.array(BatchItemInput).min(1).max(100),
  confirm: z.literal(true),
});

export async function getMap(client: KnowledgeWorldClient): Promise<unknown> {
  return client.getMap();
}

export async function getNode(client: KnowledgeWorldClient, raw: unknown): Promise<KnowledgeMapNode> {
  const input = GetNodeInput.parse(raw);
  return client.getNode(input.node_id);
}

export async function searchNodes(client: KnowledgeWorldClient, raw: unknown): Promise<readonly KnowledgeMapNode[]> {
  const input = SearchNodesInputSchema.parse(raw);
  const map = await client.getMap();
  const normalizedQuery = input.query.toLocaleLowerCase();
  const result = Object.values(map.nodes).filter((node) => matchesNode(node, normalizedQuery, input));
  return result.slice(0, input.limit);
}

export async function createNode(client: KnowledgeWorldClient, raw: unknown): Promise<unknown> {
  const input = CreateNodeInput.parse(raw);
  return client.createNode({
    parentId: input.parent_id,
    nodeId: input.node_id,
    label: input.label,
    ...(input.status ? { status: input.status } : {}),
  });
}

export async function readPage(client: KnowledgeWorldClient, raw: unknown): Promise<unknown> {
  const input = ReadPageInput.parse(raw);
  return client.readPage(input.node_id, input.filename);
}

export async function writePage(client: KnowledgeWorldClient, raw: unknown): Promise<unknown> {
  const input = WritePageInput.parse(raw);
  return client.writePage({
    nodeId: input.node_id,
    filename: input.filename,
    content: input.content,
    ...(input.expected_revision !== undefined ? { expectedRevision: input.expected_revision } : {}),
    ...(input.expected_sha256 !== undefined ? { expectedSha256: input.expected_sha256 } : {}),
    ...(input.confirm !== undefined ? { confirm: input.confirm } : {}),
  });
}

export async function previewBatch(client: KnowledgeWorldClient, raw: unknown): Promise<unknown> {
  const input = PreviewBatchInput.parse(raw);
  return client.previewBatch({
    items: input.items.map(toBatchPageItem),
    ...(input.expected_revision !== undefined ? { expectedRevision: input.expected_revision } : {}),
  });
}

export async function applyBatch(client: KnowledgeWorldClient, raw: unknown): Promise<unknown> {
  const input = ApplyBatchInput.parse(raw);
  return client.applyBatch({
    previewToken: input.preview_token,
    idempotencyKey: input.idempotency_key,
    items: input.items.map(toBatchPageItem),
    confirm: input.confirm,
  });
}

function toBatchPageItem(item: z.infer<typeof BatchItemInput>): {
  parentId: string;
  nodeId: string;
  label: string;
  filename: string;
  content: string;
  status?: "unvisited" | "mastered" | "need_review";
} {
  return {
    parentId: item.parent_id,
    nodeId: item.node_id,
    label: item.label,
    filename: item.filename,
    content: item.content,
    ...(item.status ? { status: item.status } : {}),
  };
}

function matchesNode(node: KnowledgeMapNode, query: string, input: SearchNodesInput): boolean {
  const text = [node.id, node.label, ...node.tags].join(" ").toLocaleLowerCase();
  if (!text.includes(query)) return false;
  if (input.status !== undefined && node.status !== input.status) return false;
  if (input.parentId !== undefined && node.parent !== input.parentId) return false;
  if (input.hasHtml !== undefined && Boolean(node.has_html) !== input.hasHtml) return false;
  return true;
}
