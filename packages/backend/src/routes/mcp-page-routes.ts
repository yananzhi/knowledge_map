import type { FastifyInstance, FastifyRequest } from "fastify";
import fse from "fs-extra";
import path from "node:path";
import { createHash } from "node:crypto";
import { config } from "../config.js";
import { isValidNodeId, isValidUserId, validateSafePath } from "../agents/path-guard.js";
import { GitStateService } from "../services/git-state-service.js";
import { BindingChangeError, type MapService } from "../services/map-service.js";
import { isLinkNode } from "@knowledge-world/shared";
import { PAGE_BASENAME_REGEX } from "../services/map/page-filename.js";
import { markMapScoped, requestMapService, scopedOr } from "./request-scope.js";

const MAX_PAGE_BYTES = 20 * 1024 * 1024;

export interface McpPageRoutesOptions {
  readonly token?: string;
}

interface PageRequestParams {
  readonly userId: string;
  readonly nodeId: string;
  readonly filename: string;
}

interface WritePageBody {
  readonly content?: unknown;
  readonly expected_revision?: unknown;
  readonly expected_sha256?: unknown;
  readonly confirm?: unknown;
}

export async function mcpPageRoutes(
  app: FastifyInstance,
  options: McpPageRoutesOptions = {},
): Promise<void> {
  const baseMapService = (app as FastifyInstance & { mapService: MapService }).mapService;
  const token = (options.token ?? config.mcpToken).trim();
  markMapScoped(app);

  app.get("/api/mcp/v1/nodes/:userId/:nodeId/pages/:filename", async (req, reply) => {
    const authFailure = requireMcpToken(req, token);
    if (authFailure) return reply.code(authFailure.status).send(authFailure.body);

    const params = req.params as PageRequestParams;
    const validation = validatePageParams(params);
    if (validation) return reply.code(validation.status).send(validation.body);

    const mapService = scopedOr(req, baseMapService, requestMapService);

    const node = await readNodeOr404(mapService, params.userId, params.nodeId, reply);
    if (!node) return;
    if (isLinkNode(node)) {
      return reply.code(409).send({ code: "LINK_NODE", error: "Soft-link nodes do not have independent pages" });
    }

    if (!node.html_files.includes(params.filename)) {
      return reply.code(404).send({ code: "PAGE_NOT_REGISTERED", error: "Page is not registered on this node" });
    }

    const filePath = pagePath(mapService, params.userId, params.nodeId, params.filename, "read");
    if (!filePath) return reply.code(400).send({ code: "INVALID_PAGE_PATH", error: "Invalid page path" });
    try {
      const content = await fse.readFile(filePath, "utf8");
      return {
        node_id: params.nodeId,
        filename: params.filename,
        content,
        sha256: hashContent(content),
        revision: mapService.getRevision(params.userId),
      };
    } catch (error) {
      req.log.error({ params, error }, "mcp-page: failed to read page");
      return reply.code(404).send({ code: "PAGE_NOT_FOUND", error: "Page not found" });
    }
  });

  app.put("/api/mcp/v1/nodes/:userId/:nodeId/pages/:filename", async (req, reply) => {
    const authFailure = requireMcpToken(req, token);
    if (authFailure) return reply.code(authFailure.status).send(authFailure.body);

    const params = req.params as PageRequestParams;
    const validation = validatePageParams(params);
    if (validation) return reply.code(validation.status).send(validation.body);

    const mapService = scopedOr(req, baseMapService, requestMapService);

    const body = (req.body ?? {}) as WritePageBody;
    if (typeof body.content !== "string" || body.content.length === 0) {
      return reply.code(400).send({ code: "INVALID_CONTENT", error: "content is required" });
    }
    const content = body.content;
    if (Buffer.byteLength(content, "utf8") > MAX_PAGE_BYTES) {
      return reply.code(413).send({ code: "CONTENT_TOO_LARGE", error: "content exceeds 20MB" });
    }
    const expectedRevision = parseOptionalRevision(body.expected_revision);
    if (body.expected_revision !== undefined && expectedRevision === null) {
      return reply.code(400).send({ code: "INVALID_REVISION", error: "expected_revision must be a finite number" });
    }
    if (body.expected_sha256 !== undefined && (typeof body.expected_sha256 !== "string" || !/^[a-f0-9]{64}$/i.test(body.expected_sha256))) {
      return reply.code(400).send({ code: "INVALID_SHA256", error: "expected_sha256 must be a SHA-256 hex string" });
    }

    const filePath = pagePath(mapService, params.userId, params.nodeId, params.filename, "write");
    if (!filePath) return reply.code(400).send({ code: "INVALID_PAGE_PATH", error: "Invalid page path" });

    try {
      const result = await mapService.withWriteLock(params.userId, async () => {
        const node = await mapService.readNode(params.userId, params.nodeId).catch(() => null);
        if (!node) throw new McpPageRouteError(404, "NODE_NOT_FOUND", "Node not found");
        if (isLinkNode(node)) throw new McpPageRouteError(409, "LINK_NODE", "Soft-link nodes do not have independent pages");

        const currentRevision = mapService.getRevision(params.userId);
        if (expectedRevision !== null && expectedRevision !== undefined && currentRevision !== expectedRevision) {
          throw new McpPageRouteError(409, "REVISION_CONFLICT", "Map revision changed", { current_revision: currentRevision });
        }

        const currentContent = await readExistingPage(filePath);
        const currentSha = currentContent === null ? null : hashContent(currentContent);
        if (body.expected_sha256 !== undefined && currentSha !== body.expected_sha256) {
          throw new McpPageRouteError(409, "PAGE_HASH_MISMATCH", "Page content changed", { current_sha256: currentSha });
        }
        if (currentContent !== null && body.confirm !== true) {
          throw new McpPageRouteError(409, "CONFIRM_REQUIRED", "Overwriting a page requires confirm=true");
        }

        try {
          await mapService.addHtmlFile(params.userId, params.nodeId, params.filename, content);
        } catch (error) {
          if (error instanceof BindingChangeError) {
            throw new McpPageRouteError(409, "PAGE_BINDING_CHANGE", error.message);
          }
          throw error;
        }
        mapService.bumpRevision(params.userId);

        let commitHash: string | null = null;
        try {
          const git = new GitStateService(mapService.dataDir);
          const commit = await git.autoCommitIfAvailable(params.userId, `mcp-write-page: ${params.nodeId}/${params.filename}`);
          commitHash = commit?.hash ?? null;
        } catch (error) {
          req.log.warn({ params, error }, "mcp-page: git snapshot failed after page write");
        }

        return {
          node_id: params.nodeId,
          filename: params.filename,
          url: `/api/pages/${encodeURIComponent(params.userId)}/${encodeURIComponent(params.nodeId)}/${encodeURIComponent(params.filename)}`,
          sha256: hashContent(content),
          revision: mapService.getRevision(params.userId),
          commit_hash: commitHash,
        };
      });
      return reply.code(200).send(result);
    } catch (error) {
      if (error instanceof McpPageRouteError) {
        return reply.code(error.status).send({ code: error.code, error: error.message, ...error.details });
      }
      req.log.error({ params, error }, "mcp-page: failed to write page");
      return reply.code(500).send({ code: "PAGE_WRITE_FAILED", error: "Failed to write page" });
    }
  });
}

class McpPageRouteError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details: Readonly<Record<string, unknown>> = {},
  ) {
    super(message);
  }
}

function requireMcpToken(
  req: FastifyRequest,
  configuredToken: string,
): { status: number; body: { code: string; error: string } } | null {
  const provided = req.headers["x-kw-mcp-token"];
  if (!configuredToken) return { status: 503, body: { code: "MCP_NOT_CONFIGURED", error: "MCP API token is not configured" } };
  if (typeof provided !== "string" || provided !== configuredToken) {
    return { status: 401, body: { code: "MCP_UNAUTHORIZED", error: "Invalid MCP API token" } };
  }
  return null;
}

function validatePageParams(params: PageRequestParams): { status: number; body: { code: string; error: string } } | null {
  if (!isValidUserId(params.userId)) return { status: 400, body: { code: "INVALID_USER_ID", error: "Invalid userId" } };
  if (!isValidNodeId(params.nodeId)) return { status: 400, body: { code: "INVALID_NODE_ID", error: "Invalid nodeId" } };
  if (!PAGE_BASENAME_REGEX.test(params.filename) || !params.filename.toLocaleLowerCase().endsWith(".html")) {
    return { status: 400, body: { code: "INVALID_PAGE_FILENAME", error: "filename must be a single safe .html basename" } };
  }
  return null;
}

function parseOptionalRevision(value: unknown): number | null | undefined {
  if (value === undefined || value === null) return undefined;
  const numberValue = typeof value === "number" ? value : Number(value);
  return Number.isSafeInteger(numberValue) && numberValue >= 0 ? numberValue : null;
}

function pagePath(mapService: MapService, userId: string, nodeId: string, filename: string, mode: "read" | "write"): string | null {
  const relativePath = path.join("nodes", nodeId, filename);
  const guard = validateSafePath(mapService.dataDir, userId, relativePath, mode);
  return guard.safe ? path.join(mapService.dataDir, userId, relativePath) : null;
}

async function readExistingPage(filePath: string): Promise<string | null> {
  try {
    return await fse.readFile(filePath, "utf8");
  } catch (error) {
    if (isMissingFileError(error)) return null;
    throw error;
  }
}

function isMissingFileError(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}

function hashContent(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

async function readNodeOr404(
  mapService: MapService,
  userId: string,
  nodeId: string,
  reply: { code: (status: number) => { send: (body: unknown) => unknown } },
): Promise<Awaited<ReturnType<MapService["readNode"]>> | null> {
  try {
    return await mapService.readNode(userId, nodeId);
  } catch (error) {
    return (reply.code(404).send({ code: "NODE_NOT_FOUND", error: "Node not found" }), null);
  }
}
