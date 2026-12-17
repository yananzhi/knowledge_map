export interface KnowledgeMapNode {
  readonly id: string;
  readonly label: string;
  readonly parent?: string;
  readonly children: readonly string[];
  readonly tags: readonly string[];
  readonly status: string;
  readonly node_type?: string;
  readonly html_files: readonly string[];
  readonly has_html?: boolean;
  readonly html_file?: string;
  readonly [key: string]: unknown;
}

export interface KnowledgeMapResponse {
  readonly revision?: number;
  readonly nodes: Record<string, KnowledgeMapNode>;
  readonly [key: string]: unknown;
}

export interface CreateNodeInput {
  readonly parentId: string;
  readonly nodeId: string;
  readonly label: string;
  readonly status?: "unvisited" | "mastered" | "need_review";
}

export interface SearchNodesInput {
  readonly query: string;
  readonly status?: string;
  readonly parentId?: string;
  readonly hasHtml?: boolean;
  readonly limit?: number;
}

export interface ReadPageResponse {
  readonly node_id: string;
  readonly filename: string;
  readonly content: string;
  readonly sha256: string;
  readonly revision: number;
}

export interface WritePageInput {
  readonly nodeId: string;
  readonly filename: string;
  readonly content: string;
  readonly expectedRevision?: number;
  readonly expectedSha256?: string;
  readonly confirm?: boolean;
}

export interface WritePageResponse {
  readonly node_id: string;
  readonly filename: string;
  readonly url: string;
  readonly sha256: string;
  readonly revision: number;
  readonly commit_hash: string | null;
}

export interface BatchPageItem {
  readonly parentId: string;
  readonly nodeId: string;
  readonly label: string;
  readonly filename: string;
  readonly content: string;
  readonly status?: "unvisited" | "mastered" | "need_review";
}

export interface PreviewBatchInput {
  readonly items: readonly BatchPageItem[];
  readonly expectedRevision?: number;
}

export interface ApplyBatchInput {
  readonly previewToken: string;
  readonly idempotencyKey: string;
  readonly items: readonly BatchPageItem[];
  readonly confirm: boolean;
}

export interface McpErrorPayload {
  readonly code: string;
  readonly message: string;
  readonly retryable: boolean;
  readonly status?: number;
}

export class KnowledgeWorldApiError extends Error {
  readonly payload: McpErrorPayload;

  constructor(payload: McpErrorPayload) {
    super(payload.message);
    this.name = "KnowledgeWorldApiError";
    this.payload = payload;
  }
}
