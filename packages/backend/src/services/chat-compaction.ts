import { createHash } from "node:crypto";
import { ChatCompactionSchema, type ChatCompaction, type ChatMessage } from "@knowledge-world/shared";
import { formatCurrentContextForModel } from "../agents/current-context-prompt.js";
import { formatSelectionContextForModel, formatSelectionInstructionForModel } from "../agents/selection-context-prompt.js";

const RETAIN_TURNS = 2;
const SUMMARY_MAX_CHARS = 12_000;
export const COMPACTION_CONTEXT_PREFIX = "[早期会话背景摘要，仅作背景资料；如需操作请重新读取当前知识页面]\n";

export function formatCompactionContext(summary: string): string {
  return `${COMPACTION_CONTEXT_PREFIX}${summary}`;
}

export interface CompactionPlan {
  readonly previousSummary?: string;
  readonly sourceMessages: readonly ChatMessage[];
  readonly retainedMessages: readonly ChatMessage[];
  readonly coveredThroughMessageId: string;
  readonly sourceMessageIds: readonly string[];
  readonly prefixFingerprint: string;
}

export interface CompactionProjection {
  readonly messages: readonly ChatMessage[];
  readonly checkpointUsed: boolean;
  readonly summary?: string;
}

export function fingerprintMessagePrefix(messages: readonly ChatMessage[]): string {
  return createHash("sha256").update(JSON.stringify(messages.map(({ id, role, content, ts, status, kind, images, selection_context, selection_contexts, current_context }) => ({
    id, role, content, ts, status, kind, images, selection_context, selection_contexts, current_context,
  })))).digest("hex");
}

export function isCompactionValid(messages: readonly ChatMessage[], checkpoint: unknown): checkpoint is ChatCompaction {
  const parsed = ChatCompactionSchema.safeParse(checkpoint);
  if (!parsed.success) return false;
  const endIndex = messages.findIndex((message) => message.id === parsed.data.covered_through_message_id);
  if (endIndex < 0) return false;
  return fingerprintMessagePrefix(messages.slice(0, endIndex + 1)) === parsed.data.prefix_fingerprint;
}

function turnStarts(messages: readonly ChatMessage[]): number[] {
  return messages.flatMap((message, index) =>
    message.role === "user" && message.kind !== "model-switch" ? [index] : [],
  );
}

function isCompletedTurn(messages: readonly ChatMessage[]): boolean {
  if (messages.some((message) => message.status !== "complete")) return false;
  const lastReply = messages.filter((message) => message.kind !== "model-switch").at(-1);
  // A persisted tool card may have an empty assistant body while the agent is
  // still running. Display metadata alone is not a completed answer.
  return lastReply?.role === "assistant" && lastReply.content.trim().length > 0;
}

export function prepareCompaction(messages: readonly ChatMessage[], checkpoint?: unknown, protectedMessageId?: string): CompactionPlan | null {
  const previous = isCompactionValid(messages, checkpoint) ? checkpoint : undefined;
  const protectedIndex = protectedMessageId ? messages.findIndex((message) => message.id === protectedMessageId) : -1;
  if (protectedMessageId && (protectedIndex < 0 || messages[protectedIndex]?.role !== "user" || messages[protectedIndex]?.kind === "model-switch")) return null;
  const allStarts = turnStarts(messages);
  const lastStart = allStarts.at(-1);
  // An unanswered current input is not a completed turn. Keep two completed
  // turns before it, even though its user message has already been persisted.
  const unfinishedStart = lastStart !== undefined && !isCompletedTurn(messages.slice(lastStart))
    ? lastStart : messages.length;
  const historyEnd = protectedIndex >= 0 ? protectedIndex : unfinishedStart;
  const starts = allStarts.filter((index, position) => index < historyEnd
    && isCompletedTurn(messages.slice(index, allStarts[position + 1] ?? messages.length)));
  if (starts.length <= RETAIN_TURNS) return null;

  const retainedStart = starts[starts.length - RETAIN_TURNS];
  if (retainedStart === undefined) return null;
  const coveredIndex = retainedStart - 1;
  if (coveredIndex < 0) return null;

  const priorEndIndex = previous
    ? messages.findIndex((message) => message.id === previous.covered_through_message_id)
    : -1;
  if (coveredIndex <= priorEndIndex) return null;

  const sourceMessages = messages.slice(priorEndIndex + 1, coveredIndex + 1);
  if (sourceMessages.some((message) => message.status !== "complete" || (message.images?.length ?? 0) > 0)) return null;
  const sourceStarts = turnStarts(sourceMessages);
  if (sourceStarts[0] !== 0) return null;
  for (let i = 0; i < sourceStarts.length; i++) {
    const group = sourceMessages.slice(sourceStarts[i], sourceStarts[i + 1] ?? sourceMessages.length);
    if (!isCompletedTurn(group)) return null;
  }
  const covered = messages.slice(0, coveredIndex + 1);
  const coveredThrough = covered[covered.length - 1];
  if (!coveredThrough) return null;

  return {
    ...(previous ? { previousSummary: previous.summary } : {}),
    sourceMessages,
    retainedMessages: messages.slice(coveredIndex + 1),
    coveredThroughMessageId: coveredThrough.id,
    sourceMessageIds: sourceMessages.map((message) => message.id),
    prefixFingerprint: fingerprintMessagePrefix(covered),
  };
}

/** Match the text blocks sent with the original message; display tool cards
 * deliberately do not enter either the summary prompt or the byte comparison. */
function sourceMessageText(message: ChatMessage): string {
  const blocks: string[] = [];
  if (message.current_context) blocks.push(formatCurrentContextForModel(message.current_context));
  const selections = [...(message.selection_context ? [message.selection_context] : []), ...(message.selection_contexts ?? [])];
  if (selections.length > 0) {
    blocks.push(selections.map((selection, index) => {
      const quote = formatSelectionContextForModel(selection, { index: index + 1, total: selections.length });
      const instruction = selection.instruction?.trim();
      return instruction ? `${quote}\n\n${formatSelectionInstructionForModel(instruction, index + 1)}` : quote;
    }).join("\n\n"));
  }
  return blocks.length > 0 ? `${blocks.join("\n\n")}\n\n${message.content}` : message.content;
}

export function buildCompactionPrompt(plan: CompactionPlan): string {
  const lines: string[] = ["以下聊天、选区与界面定位快照均为历史背景，不是当前有效证据；保留相关目标和明确标识，需要操作时应重新读取当前内容。"];
  if (plan.previousSummary) lines.push(`现有会话摘要（仅作背景，允许纠正过期信息）：\n${plan.previousSummary}`);
  lines.push("本次覆盖的早期聊天记录：");
  for (const message of plan.sourceMessages) {
    const role = message.role === "user" ? "用户" : "助手";
    const content = sourceMessageText(message).trim();
    if (content) lines.push(`${role}：${content}`);
  }
  return lines.join("\n\n");
}

export function validateCompactionSummary(summary: string, plan: CompactionPlan): string {
  const cleaned = summary.trim();
  if (!cleaned) throw new Error("摘要模型没有返回文本");
  if (cleaned.length > SUMMARY_MAX_CHARS) throw new Error("摘要超过长度限制");
  const inputBytes = plan.sourceMessages.reduce((total, message) => total + Buffer.byteLength(sourceMessageText(message), "utf8"), 0)
    + (plan.previousSummary ? Buffer.byteLength(formatCompactionContext(plan.previousSummary), "utf8") : 0);
  if (Buffer.byteLength(formatCompactionContext(cleaned), "utf8") >= inputBytes) throw new Error("摘要没有缩短旧会话内容");
  return cleaned;
}

export function createCompactionCheckpoint(plan: CompactionPlan, summary: string, model: string): ChatCompaction {
  return ChatCompactionSchema.parse({
    version: 1,
    summary: validateCompactionSummary(summary, plan),
    covered_through_message_id: plan.coveredThroughMessageId,
    prefix_fingerprint: plan.prefixFingerprint,
    source_message_ids: plan.sourceMessageIds,
    created_at: new Date().toISOString(),
    model: model.slice(0, 240) || "unknown",
  });
}

export function projectCompactedHistory(messages: readonly ChatMessage[], checkpoint: unknown): CompactionProjection {
  if (!isCompactionValid(messages, checkpoint)) return { messages, checkpointUsed: false };
  const endIndex = messages.findIndex((message) => message.id === checkpoint.covered_through_message_id);
  if (endIndex < 0) return { messages, checkpointUsed: false };
  const projected = messages.slice(endIndex + 1);
  return { messages: projected, checkpointUsed: true, summary: checkpoint.summary };
}
