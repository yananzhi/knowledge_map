import type {
  CreateNodeInput,
  KnowledgeMapResponse,
  KnowledgeMapNode,
  McpErrorPayload,
  ReadPageResponse,
  WritePageInput,
  WritePageResponse,
  ApplyBatchInput,
  PreviewBatchInput,
} from "./types.js";
import { KnowledgeWorldApiError } from "./types.js";

export interface KnowledgeWorldClientOptions {
  readonly baseUrl: string;
  readonly userId: string;
  readonly fetchFn?: typeof fetch;
  readonly sessionCookie?: string;
  readonly mcpToken?: string;
}

export class KnowledgeWorldClient {
  private readonly baseUrl: string;
  private readonly userId: string;
  private readonly fetchFn: typeof fetch;
  private readonly sessionCookie?: string;
  private readonly mcpToken?: string;

  constructor(options: KnowledgeWorldClientOptions) {
    if (!options.baseUrl.trim()) throw new Error("baseUrl is required");
    if (!options.userId.trim()) throw new Error("userId is required");
    this.baseUrl = options.baseUrl.replace(/\/$/, "");
    this.userId = options.userId;
    this.fetchFn = options.fetchFn ?? fetch.bind(globalThis);
    this.sessionCookie = options.sessionCookie;
    this.mcpToken = options.mcpToken;
  }

  async getMap(): Promise<KnowledgeMapResponse> {
    return this.request<KnowledgeMapResponse>(`/api/map/${encodeURIComponent(this.userId)}`);
  }

  async getNode(nodeId: string): Promise<KnowledgeMapNode> {
    const map = await this.getMap();
    const node = map.nodes[nodeId];
    if (!node) {
      throw new KnowledgeWorldApiError({
        code: "NODE_NOT_FOUND",
        message: `Node not found: ${nodeId}`,
        retryable: false,
        status: 404,
      });
    }
    return node;
  }

  async createNode(input: CreateNodeInput): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>(`/api/map/${encodeURIComponent(this.userId)}/nodes`, {
      method: "POST",
      body: {
        parentId: input.parentId,
        node: {
          id: input.nodeId,
          label: input.label,
          ...(input.status ? { status: input.status } : {}),
        },
      },
    });
  }

  async readPage(nodeId: string, filename: string): Promise<ReadPageResponse> {
    return this.request<ReadPageResponse>(
      `/api/mcp/v1/nodes/${encodeURIComponent(this.userId)}/${encodeURIComponent(nodeId)}/pages/${encodeURIComponent(filename)}`,
    );
  }

  async writePage(input: WritePageInput): Promise<WritePageResponse> {
    return this.request<WritePageResponse>(
      `/api/mcp/v1/nodes/${encodeURIComponent(this.userId)}/${encodeURIComponent(input.nodeId)}/pages/${encodeURIComponent(input.filename)}`,
      {
        method: "PUT",
        body: {
          content: input.content,
          ...(input.expectedRevision !== undefined ? { expected_revision: input.expectedRevision } : {}),
          ...(input.expectedSha256 !== undefined ? { expected_sha256: input.expectedSha256 } : {}),
          ...(input.confirm !== undefined ? { confirm: input.confirm } : {}),
        },
      },
    );
  }

  async previewBatch(input: PreviewBatchInput): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>(`/api/mcp/v1/users/${encodeURIComponent(this.userId)}/batch/preview`, {
      method: "POST",
      body: {
        items: input.items.map(toBatchItem),
        ...(input.expectedRevision !== undefined ? { expected_revision: input.expectedRevision } : {}),
      },
    });
  }

  async applyBatch(input: ApplyBatchInput): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>(`/api/mcp/v1/users/${encodeURIComponent(this.userId)}/batch/apply`, {
      method: "POST",
      body: {
        preview_token: input.previewToken,
        idempotency_key: input.idempotencyKey,
        items: input.items.map(toBatchItem),
        confirm: input.confirm,
      },
    });
  }

  private async request<T>(path: string, options: { method?: "GET" | "POST" | "PUT"; body?: unknown } = {}): Promise<T> {
    const headers: Record<string, string> = { Accept: "application/json" };
    if (options.body !== undefined) headers["Content-Type"] = "application/json";
    if (this.sessionCookie) headers.Cookie = this.sessionCookie;
    if (this.mcpToken) headers["X-KW-MCP-Token"] = this.mcpToken;

    let response: Response;
    try {
      response = await this.fetchFn(`${this.baseUrl}${path}`, {
        method: options.method ?? "GET",
        headers,
        ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
      });
    } catch (error) {
      throw new KnowledgeWorldApiError({
        code: "BACKEND_UNREACHABLE",
        message: error instanceof Error ? error.message : "Knowledge World backend is unreachable",
        retryable: true,
      });
    }

    if (!response.ok) {
      const payload = await readErrorPayload(response);
      throw new KnowledgeWorldApiError(payload);
    }
    return (await response.json()) as T;
  }
}

function toBatchItem(item: PreviewBatchInput["items"][number]): Record<string, unknown> {
  return {
    parent_id: item.parentId,
    node_id: item.nodeId,
    label: item.label,
    filename: item.filename,
    content: item.content,
    ...(item.status ? { status: item.status } : {}),
  };
}

async function readErrorPayload(response: Response): Promise<McpErrorPayload> {
  let detail: unknown;
  try {
    detail = await response.json();
  } catch {
    detail = undefined;
  }
  const message =
    typeof detail === "object" && detail !== null && "error" in detail && typeof detail.error === "string"
      ? detail.error
      : `Knowledge World request failed with HTTP ${response.status}`;
  const code =
    typeof detail === "object" && detail !== null && "code" in detail && typeof detail.code === "string"
      ? detail.code
      : `HTTP_${response.status}`;
  return {
    code,
    message,
    retryable: response.status >= 500 || response.status === 429,
    status: response.status,
  };
}
