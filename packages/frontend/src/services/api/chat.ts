import type { SessionMeta, ChatSession, ChatGuidanceWord, GuidanceWord, NodeGuidanceGeneratedFor, NoteChatTarget, SelectionContext, CurrentContext } from "@knowledge-world/shared";
import type { LlmSelection } from "@knowledge-world/shared";
import type { Transport, StreamCallbacks } from "../transport.js";
import { defaultTransport } from "./transport.js";

// ---------------------------------------------------------------------------
// Chat sessions
// ---------------------------------------------------------------------------

export interface ChatHistoryResponse {
  messages: { role: string; content: string }[];
}

export interface SessionListResponse {
  sessions: SessionMeta[];
  active_session_id?: string;
}

export async function apiListSessions(
  userId: string,
  transport: Transport = defaultTransport(),
): Promise<SessionListResponse> {
  return transport.request("chat:listSessions", { _url: `/api/chat/${userId}/sessions`, userId }) as Promise<SessionListResponse>;
}

export async function apiGetSession(
  userId: string,
  sessionId: string,
  transport: Transport = defaultTransport(),
): Promise<{ session: ChatSession | null; effective_model?: EffectiveModel }> {
  return transport.request("chat:getSession", { _url: `/api/chat/${userId}/sessions/${sessionId}`, userId, sessionId }) as Promise<{ session: ChatSession | null; effective_model?: EffectiveModel }>;
}

export async function apiCompactSession(
  userId: string,
  sessionId: string,
  signal?: AbortSignal,
  transport: Transport = defaultTransport(),
): Promise<{ success: true; covered_through_message_id: string }> {
  return transport.request("chat:compactSession", {
    _url: `/api/chat/${userId}/sessions/${sessionId}/compact`,
    _method: "POST",
    _signal: signal,
    userId,
    sessionId,
  }) as Promise<{ success: true; covered_through_message_id: string }>;
}

/** 会话生效模型（后端已算好优先级，前端只做展示）。 */
export interface EffectiveModel {
  config_id?: string | null;
  selected_model?: boolean;
  context_window_tokens?: number | null;
  llm_name: string | null;
  model: string;
  protocol: string;
  thinking_effort: string | null;
  vision: boolean | null;
  from_session: boolean;
  stale_override: string | null;
}

export async function apiSetSessionModel(
  userId: string,
  sessionId: string,
  patch: { llm_name?: string | null; selection?: LlmSelection | null; thinking_effort?: string | null },
  transport: Transport = defaultTransport(),
): Promise<{ success: boolean; session: ChatSession; effective_model: EffectiveModel }> {
  return transport.request("chat:setSessionModel", {
    _url: `/api/chat/${userId}/sessions/${sessionId}/model`,
    _method: "POST",
    userId,
    ...patch,
  }) as Promise<{ success: boolean; session: ChatSession; effective_model: EffectiveModel }>;
}

export async function apiCreateSession(
  userId: string,
  opts?: { node_id?: string; title?: string },
  transport: Transport = defaultTransport(),
): Promise<{ session: ChatSession }> {
  const body: Record<string, unknown> = {};
  if (opts?.node_id) body.node_id = opts.node_id;
  if (opts?.title) body.title = opts.title;
  return transport.request("chat:createSession", {
    _url: `/api/chat/${userId}/sessions`,
    _method: "POST",
    userId,
    ...body,
  }) as Promise<{ session: ChatSession }>;
}

export async function apiActivateSession(
  userId: string,
  sessionId: string,
  transport: Transport = defaultTransport(),
): Promise<{ success: boolean; active_session_id?: string }> {
  return transport.request("chat:activateSession", {
    _url: `/api/chat/${userId}/sessions/${sessionId}/activate`,
    _method: "PUT",
    userId,
    sessionId,
  }) as Promise<{ success: boolean; active_session_id?: string }>;
}

export async function apiDeleteSession(
  userId: string,
  sessionId: string,
  transport: Transport = defaultTransport(),
): Promise<{ success: boolean }> {
  return transport.request("chat:deleteSession", {
    _url: `/api/chat/${userId}/sessions/${sessionId}`,
    _method: "DELETE",
    userId,
    sessionId,
  }) as Promise<{ success: boolean }>;
}

export async function apiArchiveSession(
  userId: string,
  sessionId: string,
  transport: Transport = defaultTransport(),
): Promise<{ success: boolean }> {
  return transport.request("chat:archiveSession", {
    _url: `/api/chat/${userId}/sessions/${sessionId}/archive`,
    _method: "POST",
    userId,
    sessionId,
  }) as Promise<{ success: boolean }>;
}

export async function apiUpdateSessionTitle(
  userId: string,
  sessionId: string,
  title: string,
  source: "user" | "llm" = "user",
  transport: Transport = defaultTransport(),
): Promise<{ success: boolean }> {
  return transport.request("chat:updateTitle", {
    _url: `/api/chat/${userId}/sessions/${sessionId}/title`,
    _method: "PUT",
    userId,
    sessionId,
    title,
    source,
  }) as Promise<{ success: boolean }>;
}

export async function apiGetChatHistory(
  userId: string,
  transport: Transport = defaultTransport(),
): Promise<ChatHistoryResponse> {
  return transport.request("chat:getHistory", { _url: `/api/chat/${userId}/history`, userId }) as Promise<ChatHistoryResponse>;
}

// ---------------------------------------------------------------------------
// Chat revision + turn status (multi-page consistency polling)
// ---------------------------------------------------------------------------

export async function apiGetChatRevision(
  userId: string,
  transport: Transport = defaultTransport(),
): Promise<number> {
  const res = await transport.request("chat:getRevision", {
    _url: `/api/chat/${userId}/revision`,
    userId,
  }) as { revision?: number };
  return res?.revision ?? 0;
}

/** Turn status for a session: "idle" | "queued" | "running". */
export async function apiGetTurnStatus(
  userId: string,
  sessionId: string,
  transport: Transport = defaultTransport(),
): Promise<{ status: "idle" | "queued" | "running" }> {
  return transport.request("chat:getTurnStatus", {
    _url: `/api/chat/${userId}/sessions/${sessionId}/turn`,
    userId,
    sessionId,
  }) as Promise<{ status: "idle" | "queued" | "running" }>;
}

// ---------------------------------------------------------------------------
// Chat send (streaming)
// ---------------------------------------------------------------------------

export interface ActivePagePayload {
  tabId: string;
  title: string;
  type?: string;
  url?: string;
  nodeId?: string;
  htmlFile?: string;
}

function isTransportArg(v: unknown): v is Transport {
  if (!v || typeof v !== "object") return false;
  const r = (v as Record<string, unknown>).request;
  const s = (v as Record<string, unknown>).stream;
  return typeof r === "function" || typeof s === "function";
}

/**
 * Send a chat message (streaming). `activePage` is the single active tab snapshot
 * (from Layout.activeTab). Kept as the 6th positional arg for backward-compat;
 * existing callers that passed `transport` as 6th arg are detected via duck-typing
 * and continue to work (activePage treated as null).
 *
 * `images` (8th arg, 2026-09-28 chat images): optional attached images
 * ({mediaType, data: base64, name?}), at most 8, sent as params.images.
 * `noteTarget` (10th arg, Markdown notes): temporary target for this one
 * chat turn; it is not persisted in the session.
 */
export interface ChatImageUpload {
  mediaType: "image/png" | "image/jpeg" | "image/webp" | "image/gif";
  data: string;
  name?: string;
}

export async function apiSendMessage(
  userId: string,
  message: string,
  callbacks: StreamCallbacks,
  selectedNodeId?: string | null,
  sessionId?: string | null,
  activePageOrTransport?: ActivePagePayload | Transport | null,
  transportOrSignal?: Transport | AbortSignal | null,
  signalMaybe?: AbortSignal,
  images?: ChatImageUpload[],
  noteTarget?: NoteChatTarget,
  selectionContext?: SelectionContext,
  selectionContexts?: SelectionContext[],
  currentContext?: CurrentContext,
): Promise<void> {
  let activePage: ActivePagePayload | null | undefined;
  let transport: Transport;
  let signal: AbortSignal | undefined;

  if (isTransportArg(activePageOrTransport)) {
    // Old signature: 6th arg was transport
    activePage = null;
    transport = activePageOrTransport as Transport;
    if (transportOrSignal instanceof AbortSignal) {
      signal = transportOrSignal as AbortSignal;
    } else if (isTransportArg(transportOrSignal)) {
      // shouldn't happen, but defend
      transport = transportOrSignal as Transport;
      signal = signalMaybe;
    } else {
      signal = (transportOrSignal as AbortSignal | null) ?? signalMaybe;
    }
  } else {
    activePage = (activePageOrTransport as ActivePagePayload | null) ?? null;
    if (isTransportArg(transportOrSignal)) {
      transport = transportOrSignal as Transport;
      signal = signalMaybe;
    } else if (transportOrSignal instanceof AbortSignal) {
      transport = defaultTransport();
      signal = transportOrSignal as AbortSignal;
    } else if (transportOrSignal === null || transportOrSignal === undefined) {
      transport = defaultTransport();
      signal = signalMaybe;
    } else {
      transport = defaultTransport();
      signal = signalMaybe;
    }
  }

  const params: Record<string, unknown> = {
    _url: `/api/chat/${userId}`,
    _method: "POST",
    userId,
    message,
  };
  if (selectedNodeId) {
    params.selected_node_id = selectedNodeId;
  }
  if (sessionId) {
    params.session_id = sessionId;
  }
  if (activePage) {
    params.active_page = activePage;
  }
  if (images && images.length > 0) {
    params.images = images;
  }
  if (noteTarget) {
    params.noteTarget = noteTarget;
  }
  if (selectionContext) {
    params.selectionContext = selectionContext;
  }
  if (selectionContexts && selectionContexts.length > 0) {
    params.selectionContexts = selectionContexts;
  }
  if (currentContext) {
    params.current_context = currentContext;
  }
  return transport.stream("chat:send", params, callbacks, signal);
}

export interface AskUserPayload {
  ask_id: string;
  call_id: string;
  question: string;
  options: string[];
  allow_free_text: boolean;
  option_mode: "single" | "multiple";
  placeholder?: string;
  required: boolean;
  /** 超时档：short=2分钟兜底（默认）；none=永不超时。老事件无此字段，前端回落 short。 */
  timeout_mode?: "short" | "none";
}

export interface AskUserSubmitBody {
  ask_id: string;
  selected_options?: string[];
  free_text?: string;
  skipped?: boolean;
}

export async function apiSubmitAskResponse(
  userId: string,
  sessionId: string,
  body: AskUserSubmitBody,
  transport: Transport = defaultTransport(),
): Promise<{ ok: boolean }> {
  return transport.request("chat:askResponse", {
    _url: `/api/chat/${userId}/sessions/${sessionId}/ask-response`,
    _method: "POST",
    userId,
    sessionId,
    ...body,
  }) as Promise<{ ok: boolean }>;
}

export async function apiGetPendingAsk(
  userId: string,
  sessionId: string,
  transport: Transport = defaultTransport(),
): Promise<{ ask: AskUserPayload | null }> {
  return transport.request("chat:getPendingAsk", {
    _url: `/api/chat/${userId}/sessions/${sessionId}/pending-ask`,
    userId,
    sessionId,
  }) as Promise<{ ask: AskUserPayload | null }>;
}

// ---------------------------------------------------------------------------
// Chat abort (application-layer stop channel)
// ---------------------------------------------------------------------------

/**
 * 应用层显式中止：通知后端停止指定 session 正在执行（或排队中）的 turn。
 * 与 handleStop 的 controller.abort()（拆 TCP 连接）互为双保险——本请求
 * 独立于连接存活，代理/HTTP2/关页面场景下后端仍能收到并停止任务。
 * fire-and-forget 调用（调用方 .catch 吞错），不阻塞 UI。
 */
export async function apiAbortChat(
  userId: string,
  sessionId: string,
  transport: Transport = defaultTransport(),
): Promise<{ aborted: boolean }> {
  const res = await transport.request("chat:abort", {
    _url: `/api/chat/${userId}/abort`,
    _method: "POST",
    userId,
    session_id: sessionId,
  }) as { aborted?: boolean };
  const aborted = res?.aborted === true;
  console.warn(`[abort-debug] apiAbortChat ${aborted ? "HIT" : "MISS"}`, { userId, sessionId, aborted });
  return { aborted };
}

// ---------------------------------------------------------------------------
// Chat guidance (blank session)
// ---------------------------------------------------------------------------

export async function apiGetGuidance(
  userId: string,
  selectedNodeId?: string | null,
  signal?: AbortSignal,
  transport: Transport = defaultTransport(),
): Promise<{ words: ChatGuidanceWord[]; is_fallback: boolean }> {
  const url = `/api/chat/${userId}/guidance${selectedNodeId ? `?selected_node_id=${encodeURIComponent(selectedNodeId)}` : ""}`;
  return transport.request("chat:guidance", {
    _url: url,
    userId,
    selected_node_id: selectedNodeId,
    _signal: signal,
  }) as Promise<{ words: ChatGuidanceWord[]; is_fallback: boolean }>;
}

// ---------------------------------------------------------------------------
// Node guidance (💡 icon on map nodes)
// ---------------------------------------------------------------------------

export async function apiGetNodeGuidance(
  userId: string,
  nodeId: string,
  signal?: AbortSignal,
  transport: Transport = defaultTransport(),
): Promise<{ words: GuidanceWord[]; is_fallback: boolean; node_label: string; generated_at: string; generated_for: NodeGuidanceGeneratedFor; needs_regeneration: boolean }> {
  return transport.request("node:getGuidance", {
    _url: `/api/nodes/${userId}/${nodeId}/guidance`,
    userId,
    nodeId,
    _signal: signal,
  }) as Promise<{ words: GuidanceWord[]; is_fallback: boolean; node_label: string; generated_at: string; generated_for: NodeGuidanceGeneratedFor; needs_regeneration: boolean }>;
}
