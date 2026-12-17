/**
 * Shared type definitions for agent tools.
 *
 * Extracted from the original tools.ts so that sub-modules can reference
 * them without circular imports.
 */

export interface ToolResult {
  success: boolean;
  result?: "success" | "error" | "rejected";
  display?: string;
  detail?: string;
  rejection_reason?: string;
  updated_nodes?: string[];
  data?: Record<string, unknown>;
  duration_ms?: number;
  token_usage?: { input_tokens?: number; output_tokens?: number };
}

/** Tool definition with metadata for agent flow orchestration. */
export interface AgentToolDef {
  description: string;
  inputSchema: unknown;
  execute: (rawArgs: Record<string, unknown>) => Promise<ToolResult>;
  toModelOutput?: (ctx: { output: ToolResult }) => Promise<{ type: "text"; value: string }>;
  /** true = does NOT modify the filesystem; skip debug git commits for these tools. */
  readOnly?: boolean;
  /** true = suppress tool_call_start/end SSE events (UI noise reduction). */
  silent?: boolean;
  /** true = modifies map tree structure; requires context refresh before next LLM step. */
  mapDirty?: boolean;
}
