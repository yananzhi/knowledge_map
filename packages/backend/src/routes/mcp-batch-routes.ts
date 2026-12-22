import type { FastifyInstance, FastifyRequest } from "fastify";
import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import { config } from "../config.js";
import { readJsonIfExists, writeJsonAtomic } from "../services/concurrency/fs-atomic.js";
import { resolveInternalPaths } from "../services/concurrency/internal-paths.js";
import { isValidNodeId, isValidUserId } from "../agents/path-guard.js";
import { GitStateService } from "../services/git-state-service.js";
import type { MapService } from "../services/map-service.js";
import { PAGE_BASENAME_REGEX } from "../services/map/page-filename.js";
import { markMapScoped, requestMapService, scopedOr } from "./request-scope.js";

const MAX_ITEMS = 100;
const MAX_ITEM_BYTES = 20 * 1024 * 1024;
const MAX_TOTAL_BYTES = 50 * 1024 * 1024;
const PREVIEW_TTL_MS = 10 * 60 * 1000;
const STATUS_VALUES = new Set(["unvisited", "mastered", "need_review"]);

export interface McpBatchRoutesOptions {
  readonly token?: string;
}

interface BatchItem {
  readonly parent_id: string;
  readonly node_id: string;
  readonly label: string;
  readonly filename: string;
  readonly content: string;
  readonly status?: "unvisited" | "mastered" | "need_review";
}

interface BatchRequestParams {
  readonly userId: string;
}

interface PreviewRecord {
  readonly userId: string;
  readonly hash: string;
  readonly revision: number;
  readonly items: readonly BatchItem[];
  readonly expiresAt: number;
}

interface ApplyResult {
  readonly batch_id: string;
  readonly revision: number;
  readonly commit_hash: string | null;
  readonly items: readonly { node_id: string; filename: string; url: string }[];
}

interface StoredApplyReceipt {
  readonly version: 1;
  readonly userId: string;
  readonly idempotencyKey: string;
  readonly requestHash: string;
  readonly result: ApplyResult;
  readonly createdAt: string;
}

const previews = new Map<string, PreviewRecord>();
const idempotencyResults = new Map<string, { hash: string; result: ApplyResult }>();

function batchReceiptPath(mapService: MapService, userId: string, key: string): string {
  const paths = resolveInternalPaths(mapService.dataDir);
  const keyHash = createHash("sha256").update(`${userId}\u0000${key}`, "utf-8").digest("hex");
  return path.join(paths.receiptsRoot, "mcp-batch", `${keyHash}.json`);
}

async function readStoredReceipt(
  file: string,
  userId: string,
  idempotencyKey: string,
): Promise<StoredApplyReceipt | null> {
  const raw = await readJsonIfExists(file);
  if (raw === undefined) return null;
  if (typeof raw !== "object" || raw === null) return null;
  const record = raw as Partial<StoredApplyReceipt>;
  if (
    record.version !== 1 ||
    record.userId !== userId ||
    record.idempotencyKey !== idempotencyKey ||
    typeof record.requestHash !== "string" ||
    typeof record.result !== "object" ||
    record.result === null
  ) {
    return null;
  }
  return record as StoredApplyReceipt;
}

export async function mcpBatchRoutes(
  app: FastifyInstance,
  options: McpBatchRoutesOptions = {},
): Promise<void> {
  const baseMapService = (app as FastifyInstance & { mapService: MapService }).mapService;
  const token = (options.token ?? config.mcpToken).trim();
  markMapScoped(app);

  app.post("/api/mcp/v1/users/:userId/batch/preview", async (req, reply) => {
    const authFailure = requireMcpToken(req, token);
    if (authFailure) return reply.code(authFailure.status).send(authFailure.body);
    const userId = (req.params as BatchRequestParams).userId;
    const mapService = scopedOr(req, baseMapService, requestMapService);
    if (!userId || !isValidUserId(userId)) return reply.code(400).send({ code: "INVALID_USER_ID", error: "user_id is required" });

    try {
      const items = parseItems(req.body);
      const map = await mapService.readFullMap(userId);
      const revision = mapService.getRevision(userId);
      const expectedRevision = parseRevision(req.body, revision);
      if (expectedRevision !== revision) {
        return reply.code(409).send({ code: "REVISION_CONFLICT", error: "Map revision changed", current_revision: revision });
      }
      validateBatchItems(items, map.nodes);
      const tokenId = randomUUID();
      const hash = hashItems(items);
      previews.set(tokenId, { userId, hash, revision, items, expiresAt: Date.now() + PREVIEW_TTL_MS });
      return {
        preview_token: tokenId,
        expires_at: new Date(Date.now() + PREVIEW_TTL_MS).toISOString(),
        revision,
        item_count: items.length,
        items: items.map((item) => ({ node_id: item.node_id, parent_id: item.parent_id, filename: item.filename, bytes: Buffer.byteLength(item.content, "utf8") })),
      };
    } catch (error) {
      return sendBatchError(reply, error);
    }
  });

  app.post("/api/mcp/v1/users/:userId/batch/apply", async (req, reply) => {
    const authFailure = requireMcpToken(req, token);
    if (authFailure) return reply.code(authFailure.status).send(authFailure.body);
    const userId = (req.params as BatchRequestParams).userId;
    const mapService = scopedOr(req, baseMapService, requestMapService);
    if (!userId || !isValidUserId(userId)) return reply.code(400).send({ code: "INVALID_USER_ID", error: "user_id is required" });
    const body = asRecord(req.body);
    if (body.confirm !== true) return reply.code(409).send({ code: "CONFIRM_REQUIRED", error: "apply_batch requires confirm=true" });
    const previewToken = typeof body.preview_token === "string" ? body.preview_token : "";
    const idempotencyKey = typeof body.idempotency_key === "string" ? body.idempotency_key.trim() : "";
    if (!previewToken || !idempotencyKey || idempotencyKey.length > 128) {
      return reply.code(400).send({ code: "INVALID_BATCH_REQUEST", error: "preview_token and idempotency_key are required" });
    }
    let suppliedItems: readonly BatchItem[];
    try {
      suppliedItems = parseItems(req.body);
    } catch (error) {
      return sendBatchError(reply, error);
    }
    const suppliedHash = hashItems(suppliedItems);
    const idempotencySlot = `${userId}:${idempotencyKey}`;
    const receiptFile = batchReceiptPath(mapService, userId, idempotencyKey);
    const previous = idempotencyResults.get(idempotencySlot);
    if (previous) {
      if (previous.hash !== suppliedHash) return reply.code(409).send({ code: "IDEMPOTENCY_KEY_REUSED", error: "Idempotency key was used for another batch" });
      return previous.result;
    }
    try {
      const stored = await readStoredReceipt(receiptFile, userId, idempotencyKey);
      if (stored) {
        if (stored.requestHash !== suppliedHash) {
          return reply.code(409).send({ code: "IDEMPOTENCY_KEY_REUSED", error: "Idempotency key was used for another batch" });
        }
        idempotencyResults.set(idempotencySlot, { hash: stored.requestHash, result: stored.result });
        return stored.result;
      }
    } catch (error) {
      req.log.error({ userId, idempotencyKey, error }, "mcp-batch: failed to read idempotency receipt");
      return reply.code(500).send({ code: "BATCH_FAILED", error: "Batch receipt is unreadable" });
    }
    const preview = previews.get(previewToken);
    if (!preview || preview.userId !== userId || preview.expiresAt < Date.now()) {
      if (preview?.expiresAt !== undefined && preview.expiresAt < Date.now()) previews.delete(previewToken);
      return reply.code(409).send({ code: "PREVIEW_EXPIRED", error: "Preview token is missing or expired" });
    }

    try {
      if (suppliedHash !== preview.hash) {
        return reply.code(409).send({ code: "PREVIEW_MISMATCH", error: "Batch items differ from preview" });
      }
      const result = await mapService.withWriteLock(userId, async () => {
        const currentRevision = mapService.getRevision(userId);
        if (currentRevision !== preview.revision) {
          throw new BatchRouteError(409, "REVISION_CONFLICT", "Map revision changed", { current_revision: currentRevision });
        }
        const currentMap = await mapService.readFullMap(userId);
        validateBatchItems(suppliedItems, currentMap.nodes);

        const git = new GitStateService(mapService.dataDir);
        if (!(await git.isGitAvailable())) {
          throw new BatchRouteError(503, "MCP_BATCH_REQUIRES_GIT", "apply_batch requires Git for rollback safety");
        }
        const before = await git.autoCommitIfAvailable(userId, `pre-mcp-batch: ${idempotencyKey}`);
        if (!before) throw new BatchRouteError(503, "MCP_BATCH_REQUIRES_GIT", "Unable to create a rollback snapshot");
        let dataCommitted = false;
        try {
          const orderedItems = topologicalOrder(suppliedItems);
          const revision = currentRevision + 1;
          const committedItems = suppliedItems.map((item) => ({
            node_id: item.node_id,
            filename: item.filename,
            url: `/api/pages/${encodeURIComponent(userId)}/${encodeURIComponent(item.node_id)}/${encodeURIComponent(item.filename)}`,
          }));
          const provisionalResult: ApplyResult = {
            batch_id: idempotencyKey,
            revision,
            commit_hash: null,
            items: committedItems,
          };
          const provisionalReceipt = {
            version: 1,
            userId,
            idempotencyKey,
            requestHash: preview.hash,
            result: provisionalResult,
            createdAt: new Date().toISOString(),
          } satisfies StoredApplyReceipt;
          await mapService.addBatchNodesWithHtml(
            userId,
            orderedItems.map((item) => ({
              parentId: item.parent_id,
              nodeId: item.node_id,
              label: item.label,
              ...(item.status ? { status: item.status } : {}),
              filename: item.filename,
              content: item.content,
            })),
            {
              extraWrites: [
                {
                  path: receiptFile,
                  content: JSON.stringify(provisionalReceipt, null, 2),
                },
              ],
            },
          );
          dataCommitted = true;
          mapService.bumpRevision(userId);
          let commitHash: string | null = null;
          try {
            const commit = await git.autoCommitIfAvailable(userId, `mcp-batch: ${idempotencyKey}`);
            commitHash = commit?.hash ?? null;
          } catch (commitError) {
            // Data is already committed in the journal; do not undo it. The
            // response reports the committed revision with no snapshot hash.
            req.log.error(
              { userId, idempotencyKey, error: commitError },
              "mcp-batch: post-commit snapshot failed",
            );
          }
          const result: ApplyResult = {
            ...provisionalResult,
            commit_hash: commitHash,
          };
          try {
            await writeJsonAtomic(receiptFile, {
              ...provisionalReceipt,
              result,
            } satisfies StoredApplyReceipt);
          } catch (receiptError) {
            req.log.error(
              { userId, idempotencyKey, error: receiptError },
              "mcp-batch: failed to update receipt with committed snapshot hash",
            );
          }
          previews.delete(previewToken);
          return result;
        } catch (error) {
          if (!dataCommitted) {
            try {
              await git.restoreSnapshot(userId, before.fullHash);
              mapService.bumpMapIncarnation(userId);
            } catch (rollbackError) {
              req.log.error({ userId, idempotencyKey, error: rollbackError }, "mcp-batch: rollback failed");
            }
          }
          throw error;
        }
      });
      idempotencyResults.set(idempotencySlot, { hash: preview.hash, result });
      return result;
    } catch (error) {
      return sendBatchError(reply, error);
    }
  });
}

class BatchRouteError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details: Readonly<Record<string, unknown>> = {},
  ) {
    super(message);
  }
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null ? value as Record<string, unknown> : {};
}

function parseRevision(value: unknown, fallback: number): number {
  const raw = asRecord(value).expected_revision;
  if (raw === undefined) return fallback;
  const revision = typeof raw === "number" ? raw : Number(raw);
  if (!Number.isSafeInteger(revision) || revision < 0) throw new BatchRouteError(400, "INVALID_REVISION", "expected_revision must be a non-negative integer");
  return revision;
}

function parseItems(value: unknown): readonly BatchItem[] {
  const rawItems = asRecord(value).items;
  if (!Array.isArray(rawItems) || rawItems.length === 0 || rawItems.length > MAX_ITEMS) {
    throw new BatchRouteError(400, "INVALID_ITEMS", `items must contain 1-${MAX_ITEMS} entries`);
  }
  let totalBytes = 0;
  return rawItems.map((raw, index) => {
    const item = asRecord(raw);
    const parentId = typeof item.parent_id === "string" ? item.parent_id.trim() : "";
    const nodeId = typeof item.node_id === "string" ? item.node_id.trim() : "";
    const label = typeof item.label === "string" ? item.label.trim() : "";
    const filename = typeof item.filename === "string" ? item.filename.trim() : "";
    const content = typeof item.content === "string" ? item.content : "";
    const status = item.status === undefined ? undefined : typeof item.status === "string" && STATUS_VALUES.has(item.status) ? item.status as BatchItem["status"] : null;
    const bytes = Buffer.byteLength(content, "utf8");
    totalBytes += bytes;
    if (!parentId || !nodeId || !label || !filename || !content || status === null || bytes > MAX_ITEM_BYTES || totalBytes > MAX_TOTAL_BYTES) {
      throw new BatchRouteError(400, "INVALID_ITEM", `Invalid batch item at index ${index}`);
    }
    return { parent_id: parentId, node_id: nodeId, label, filename, content, ...(status ? { status } : {}) };
  });
}

function validateBatchItems(
  items: readonly BatchItem[],
  existingNodes: Readonly<Record<string, { id: string }>>,
): void {
  const ids = new Set<string>();
  for (const item of items) {
    if (!isValidNodeId(item.node_id)) throw new BatchRouteError(400, "INVALID_NODE_ID", `Invalid node_id: ${item.node_id}`);
    if (item.parent_id !== "root" && !isValidNodeId(item.parent_id)) throw new BatchRouteError(400, "INVALID_PARENT_ID", `Invalid parent_id: ${item.parent_id}`);
    if (!PAGE_BASENAME_REGEX.test(item.filename) || !item.filename.toLocaleLowerCase().endsWith(".html")) throw new BatchRouteError(400, "INVALID_PAGE_FILENAME", `Invalid page filename: ${item.filename}`);
    if (ids.has(item.node_id) || existingNodes[item.node_id]) throw new BatchRouteError(409, "NODE_ALREADY_EXISTS", `Node already exists: ${item.node_id}`);
    ids.add(item.node_id);
  }
  for (const item of items) {
    if (item.parent_id !== "root" && !existingNodes[item.parent_id] && !ids.has(item.parent_id)) {
      throw new BatchRouteError(404, "PARENT_NOT_FOUND", `Parent node not found: ${item.parent_id}`);
    }
  }
  topologicalOrder(items);
}

function topologicalOrder(items: readonly BatchItem[]): readonly BatchItem[] {
  const byId = new Map(items.map((item) => [item.node_id, item]));
  const visiting = new Set<string>();
  const visited = new Set<string>();
  const ordered: BatchItem[] = [];
  const visit = (item: BatchItem): void => {
    if (visited.has(item.node_id)) return;
    if (visiting.has(item.node_id)) throw new BatchRouteError(409, "BATCH_CYCLE", "Batch parent relationships contain a cycle");
    visiting.add(item.node_id);
    const parent = byId.get(item.parent_id);
    if (parent) visit(parent);
    visiting.delete(item.node_id);
    visited.add(item.node_id);
    ordered.push(item);
  };
  for (const item of items) visit(item);
  return ordered;
}

function hashItems(items: readonly BatchItem[]): string {
  return createHash("sha256").update(JSON.stringify(items), "utf8").digest("hex");
}

function requireMcpToken(req: FastifyRequest, configuredToken: string): { status: number; body: { code: string; error: string } } | null {
  const provided = req.headers["x-kw-mcp-token"];
  if (!configuredToken) return { status: 503, body: { code: "MCP_NOT_CONFIGURED", error: "MCP API token is not configured" } };
  if (typeof provided !== "string" || provided !== configuredToken) return { status: 401, body: { code: "MCP_UNAUTHORIZED", error: "Invalid MCP API token" } };
  return null;
}

function sendBatchError(reply: { code: (status: number) => { send: (body: unknown) => unknown } }, error: unknown): unknown {
  if (error instanceof BatchRouteError) return reply.code(error.status).send({ code: error.code, error: error.message, ...error.details });
  return reply.code(500).send({ code: "BATCH_FAILED", error: "Batch operation failed" });
}
