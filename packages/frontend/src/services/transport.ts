/**
 * Transport abstraction layer — decouples API functions from the underlying
 * communication mechanism (HTTP fetch vs Electron IPC).
 *
 * Two implementations exist:
 * - HttpTransport: browser / server mode, uses fetch + SSE
 * - ElectronTransport: desktop mode, uses ipcRenderer.invoke / ipcRenderer.on
 *
 * All api.ts functions accept a Transport instance instead of raw fetch.
 */

import type { ToolCallResult, ChatGuidanceWord } from "@knowledge-world/shared";
import type { BatchProgressEvent } from "../components/ChatPanel/batch-progress-types.js";

export interface ValidationWarning {
  node_id?: string;
  filename?: string;
  source?: "html" | "visual";
  status?: "passed" | "fixed" | "remaining" | "skipped";
  errors: string[];
}

// ---------------------------------------------------------------------------
// Stream callbacks — shared between HTTP SSE parsing and IPC event dispatch
// ---------------------------------------------------------------------------

export interface StreamCallbacks {
  onChunk: (text: string) => void;
  onDone: (data?: { updated_nodes?: string[]; trace_id?: string; error?: boolean }) => void;
  onError: (error: string, errorType?: string) => void;
  onIntent?: (intent: Record<string, unknown>, updatedNodes?: string[]) => void;
  onToolCallStart?: (data: { tool_name: string; args: Record<string, unknown>; call_id: string }) => void;
  onToolCallEnd?: (data: { call_id: string; result: ToolCallResult }) => void;
  onSessionTitle?: (sessionId: string, title: string) => void;
  onContextWarning?: (data: { message_count: number; suggestion: string }) => void;
  /** 页面校验 / 视觉审核警告（后端 `html_validation_warning` 事件）。
   *  后端在 HTML 结构校验或截图视觉审核产出可报告的结论时发出
   *  （视觉审核 degraded/skipped 也会走这里，因为报告文本非空）。
   *  没有这个分发，用户在 UI 上完全看不到审核结论（真机事故复现）。 */
  onValidationWarning?: (data: ValidationWarning) => void;
  onChatGuidance?: (words: ChatGuidanceWord[]) => void;
  /** Fired when the server queues this chat request behind another operation
   *  holding the per-user write lock (scheme B). Lets the UI show "排队中…". */
  onQueued?: (data: { holder_session_id?: string | null; message?: string }) => void;
  /** 批次进度事件（6 种 batch_* SSE 事件，Phase6：旧 batchMode 直连分支已删，现由 Skill 路发出）。
   *  dispatchSSEEvent 在此分发到 onBatchProgress，ChatPanel reducer 成 BatchProgressState。 */
  onBatchProgress?: (event: BatchProgressEvent) => void;
}

// ---------------------------------------------------------------------------
// SSE event shape — mirrors backend's SSEEvent type
// ---------------------------------------------------------------------------

export interface SSEEventData {
  type: string;
  [key: string]: unknown;
}

// ---------------------------------------------------------------------------
// Transport interface
// ---------------------------------------------------------------------------

export interface Transport {
  /**
   * Send a request-response call.
   * @param channel  Logical channel name (e.g. "map:readFull", "config:read")
   * @param params   Request payload
   */
  request(channel: string, params: Record<string, unknown>): Promise<unknown>;

  /**
   * Send a streaming request. The transport delivers events via `callbacks`
   * until the stream completes or is aborted.
   * @param channel   Logical channel name (e.g. "chat:send")
   * @param params    Request payload
   * @param callbacks Event callbacks
   * @param signal    Optional abort signal
   */
  stream(
    channel: string,
    params: Record<string, unknown>,
    callbacks: StreamCallbacks,
    signal?: AbortSignal,
  ): Promise<void>;

  /**
   * Send a request expecting a binary (Blob) response — used for ZIP export.
   * Optional: transports that only deal in JSON may omit this.
   */
  requestBlob?(channel: string, params: Record<string, unknown>): Promise<Blob>;

  /**
   * Send a request expecting a binary response **plus response headers**
   * (filename / export-note / dead-links) — used for plan export.
   * Optional: absent时调用方回退到 `requestBlob`（文件名按请求参数拼，无降级提示）。
   */
  requestBlobEx?(
    channel: string,
    params: Record<string, unknown>,
  ): Promise<{ blob: Blob; filename?: string; note?: string | null; deadLinks?: number }>;

  /**
   * Send a binary (Blob) body and receive a JSON response — used for ZIP import.
   * Optional: transports that only deal in JSON may omit this.
   */
  sendBlob?(channel: string, params: Record<string, unknown>, blob: Blob): Promise<unknown>;
}

// ---------------------------------------------------------------------------
// Helper: dispatch a parsed SSE event to the correct callback
// ---------------------------------------------------------------------------

export function dispatchSSEEvent(event: SSEEventData, callbacks: StreamCallbacks): void {
  switch (event.type) {
    case "text":
      callbacks.onChunk(event.content as string);
      break;
    case "intent":
      callbacks.onIntent?.(event.intent as Record<string, unknown>, event.updated_nodes as string[] | undefined);
      break;
    case "tool_call_start":
      callbacks.onToolCallStart?.({
        tool_name: event.tool_name as string,
        args: event.args as Record<string, unknown>,
        call_id: event.call_id as string,
      });
      break;
    case "tool_call_end":
      callbacks.onToolCallEnd?.({
        call_id: event.call_id as string,
        result: event.result as ToolCallResult,
      });
      break;
    case "done":
      callbacks.onDone({
        updated_nodes: event.updated_nodes as string[] | undefined,
        trace_id: event.trace_id as string | undefined,
        error: event.error as boolean | undefined,
      });
      break;
    case "error":
      callbacks.onError(event.content as string, event.errorType as string | undefined);
      break;
    case "session_title":
      callbacks.onSessionTitle?.(event.session_id as string, event.title as string);
      break;
    case "context_warning":
      callbacks.onContextWarning?.({
        message_count: event.message_count as number,
        suggestion: event.suggestion as string,
      });
      break;
    case "html_validation_warning":
      callbacks.onValidationWarning?.({
        node_id: event.node_id as string | undefined,
        errors: Array.isArray(event.errors) ? (event.errors as string[]) : [],
        ...(typeof event.filename === "string" ? { filename: event.filename } : {}),
        ...(event.source === "html" || event.source === "visual" ? { source: event.source } : {}),
        ...(["passed", "fixed", "remaining", "skipped"].includes(String(event.status)) ? { status: event.status as ValidationWarning["status"] } : {}),
      });
      break;
    case "chat_guidance":
      callbacks.onChatGuidance?.(event.words as ChatGuidanceWord[]);
      break;
    case "queued":
      callbacks.onQueued?.({
        holder_session_id: event.holder_session_id as string | null | undefined,
        message: event.message as string | undefined,
      });
      break;
    // S11：6 种批次进度事件分发到 onBatchProgress。事件 payload 透传（后端
    // wrapProgressAsSSEEvent 已把 BatchProgressEvent 全字段展开进 SSEEvent）。
    case "batch_start":
    case "subtask_start":
    case "subtask_status":
    case "subtask_end":
    case "batch_review":
    case "batch_done":
      callbacks.onBatchProgress?.(event as unknown as BatchProgressEvent);
      break;
    // step_progress, step_timing, html_validation_warning — ignored by api consumers
  }
}
