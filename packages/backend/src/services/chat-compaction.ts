import { createHash } from "node:crypto";
import { ChatCompactionSchema, type ChatCompaction, type ChatMessage } from "@knowledge-world/shared";

const RETAIN_TURNS = 2;
const SUMMARY_MAX_CHARS = 12_000;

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

export function prepareCompaction(messages: readonly ChatMessage[], checkpoint?: unknown): CompactionPlan | null {
  const previous = isCompactionValid(messages, checkpoint) ? checkpoint : undefined;
  const starts = turnStarts(messages);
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

export function buildCompactionPrompt(plan: CompactionPlan): string {
  const lines: string[] = [];
  if (plan.previousSummary) lines.push(`现有会话摘要（仅作背景，允许纠正过期信息）：\n${plan.previousSummary}`);
  lines.push("本次覆盖的早期聊天记录：");
  for (const message of plan.sourceMessages) {
    const role = message.role === "user" ? "用户" : "助手";
    const content = message.content.trim();
    if (content) lines.push(`${role}：${content}`);
  }
  return lines.join("\n\n");
}

export function validateCompactionSummary(summary: string, plan: CompactionPlan): string {
  const cleaned = summary.trim();
  if (!cleaned) throw new Error("摘要模型没有返回文本");
  if (cleaned.length > SUMMARY_MAX_CHARS) throw new Error("摘要超过长度限制");
  const inputChars = plan.sourceMessages.reduce((total, message) => total + message.content.length, 0)
    + (plan.previousSummary?.length ?? 0);
  if (cleaned.length >= inputChars) throw new Error("摘要没有缩短旧会话内容");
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
