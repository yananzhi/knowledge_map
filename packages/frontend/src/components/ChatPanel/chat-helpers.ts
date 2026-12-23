import {
  ChatNoteProposalRefSchema,
  type ChatMessage as SharedChatMessage,
  type ChatNoteProposalRef,
} from "@knowledge-world/shared";
import type { ChatMessage } from "./ChatPanel.js";

/**
 * Pure helpers extracted from ChatPanel.tsx — no component state, no module-level
 * singletons, safe to call from anywhere.
 *
 * NOTE: `getDraftKey` / `RemountCache` / `_remountCache` remain in ChatPanel.tsx
 * because they depend on the module-level `USER_ID` constant and are tied to the
 * ChatPanel single-instance lifecycle. Moving them would either change call
 * signatures at 6+ sites or alter singleton semantics.
 */

/**
 * Map a shared ChatMessage (from backend/session API) to the local ChatMessage
 * shape used by the ChatPanel UI. Preserves id/status (multi-page consistency:
 * status drives interrupted/error rendering, id drives stable React keys) and
 * persisted tool_results (tool cards stay visible after reload / session
 * switch / multi-page align). Legacy messages without tool_results map to
 * undefined (no cards, no crash) — matching the pre-persistence behavior.
 */
export function toLocalMessage(m: SharedChatMessage): ChatMessage {
  return {
    role: m.role,
    content: m.content,
    ts: m.ts,
    id: m.id,
    status: m.status,
    // P0-3：切模型 notice 标记透传（分隔带渲染用）。
    ...(m.kind ? { kind: m.kind } : {}),
    // 划选引用上下文透传（消息气泡上方渲染引用卡片）。
    ...(m.selection_context ? { selection_context: m.selection_context } : {}),
    ...(m.selection_contexts && m.selection_contexts.length > 0 ? { selection_contexts: m.selection_contexts } : {}),
    // 2026-09-28 chat images：落盘图片元信息透传（历史气泡经附件路由回显）。
    ...(m.images && m.images.length > 0
      ? {
        images: m.images.map((img) => ({
          id: img.id,
          mediaType: img.mediaType,
          ...(img.name ? { name: img.name } : {}),
        })),
      }
      : {}),
    ...(m.tool_results && m.tool_results.length > 0
      ? {
        tool_results: m.tool_results.map((tr) => ({
          call_id: tr.call_id,
          tool_name: tr.tool_name,
          display: tr.display,
          detail: tr.detail,
          link: tr.link,
          status: tr.status,
          rejection_reason: tr.rejection_reason,
          duration_ms: tr.duration_ms,
          // B方案：batch_id 透传（start_batch 成功卡片落盘携带，会话重开即关联真相）
          ...(tr.batch_id ? { batch_id: tr.batch_id } : {}),
          ...(tr.noteProposal ? { noteProposal: tr.noteProposal } : {}),
        })),
      }
      : {}),
  };
}

/** Parse a note proposal reference from a live tool result. Other tools and
 * malformed/unrecognized values must not produce a note card. */
export function parseNoteProposalRef(
  toolName: string,
  data: Record<string, unknown> | undefined,
): ChatNoteProposalRef | undefined {
  if (toolName !== "propose_note_change" && toolName !== "propose_note_create") return undefined;
  const parsed = ChatNoteProposalRefSchema.safeParse(data?.noteProposal);
  return parsed.success ? parsed.data : undefined;
}

/**
 * B方案：一条 assistant 消息关联的后台 batch id 列表。
 *
 * 只认终态成功卡片（status success + tool_name start_batch + batch_id 非空）；
 * loading/失败卡片不关联（任务没真正起起来）。顺序 = tool_results 到达序。
 */
export function messageBatchIds(msg: Pick<ChatMessage, "tool_results">): string[] {
  if (!msg.tool_results) return [];
  const out: string[] = [];
  for (const tr of msg.tool_results) {
    if (tr.tool_name === "start_batch" && tr.status === "success" && tr.batch_id) {
      out.push(tr.batch_id);
    }
  }
  return out;
}

/**
 * Translate a backend errorType into a localized user-facing message. Falls back
 * to the raw `error` string when the type is unknown so the user always sees
 * *something* actionable.
 */
export function friendlyErrorMsg(
  t: (key: string, options?: any) => string,
  error: string,
  errorType?: string,
): string {
  switch (errorType) {
    case "auth_error": return t("chat.errors.authFailed");
    case "rate_limit": return t("chat.errors.rateLimited");
    case "timeout": return t("chat.errors.timeout");
    case "output_truncated": return t("chat.errors.outputTruncated");
    case "context_length_exceeded": return t("chat.errors.contextExceeded");
    case "provider_error": return t("chat.errors.providerError");
    case "lock_timeout": return t("chat.errors.lockTimeout");
    default: return error;
  }
}

/**
 * Format a session's created_at ISO string into a locale-aware placeholder title
 * (used when the session has no explicit title yet). Returns the i18n "new
 * session" string when no timestamp is available.
 */
export function formatPlaceholderTitle(
  t: (key: string, options?: any) => string,
  locale: string,
  isoStr?: string,
): string {
  if (!isoStr) return t("chat.newSession");
  const d = new Date(isoStr);
  return d.toLocaleString(locale, { year: "numeric", month: "long", day: "numeric", hour: "2-digit", minute: "2-digit" });
}
